import { randomUUID } from "node:crypto";
import { ResourceSession } from "./native-resource-client.mjs";
import {
    ResourceEventFailure,
    resourceEventEnvelope,
    resourceEventFilter,
    resourceEventName,
    resourceEventTopic,
} from "./resource-event-contract.mjs";

export function resourceClientActive(db, resource, clientId) {
    // The original OAuth provider stores Unix seconds. Subscription deadlines
    // elsewhere in this adapter are milliseconds; do not mix the two clocks.
    return !!db
        .prepare(
            "SELECT 1 FROM demo_oauth_tokens WHERE resource=? AND client_id=? AND kind='access' AND expires_at>? LIMIT 1"
        )
        .get(resource, clientId, Math.floor(Date.now() / 1000));
}

// This is an adapter of the ORIGINAL native resource stream to the EXISTING
// verified MCP Events transport. It never acquires state on a scan timer.
export function createResourceEventSource({ db, owner, backend, delivery, profileExists, clientActive, permissions }) {
    const leases = new Map();
    let closed = false;
    let reconciling = Promise.resolve();
    const prior = db.prepare("SELECT * FROM mcp_resource_event_state WHERE id=? AND grant_generation=?");
    const received = db.prepare(
        "SELECT 1 FROM mcp_event_delivery_receipts WHERE subscription_id=? AND generation=? AND event_id=?"
    );
    const checkpoint = db.prepare("INSERT OR REPLACE INTO mcp_resource_event_state VALUES(?,?,?,?,?,?,?)");
    function save(entry, state) {
        checkpoint.run(
            entry.row.id,
            entry.row.generation,
            state.native_epoch,
            state.scope,
            state.digest,
            state.event_id,
            state.timestamp
        );
        entry.checkpoint = state;
    }
    const rows = db.prepare(`SELECT sub.id,sub.expires_at,grant.generation,scope.client_id,
        scope.container_id,resource.uri AS resource_uri FROM demo_subscriptions sub
        JOIN demo_subscription_grants grant ON grant.id=sub.id
        JOIN mcp_subscription_scopes scope ON scope.id=sub.id
        JOIN mcp_subscription_resources resource ON resource.id=sub.id
        JOIN mcp_verified_event_registrations proof ON proof.id=sub.id AND proof.owner=sub.owner
            AND proof.client_id=scope.client_id AND proof.topic=sub.topic
        WHERE sub.owner=? AND sub.topic=? AND sub.expires_at>?`);

    function current(entry) {
        return (
            !closed &&
            !entry.closed &&
            leases.get(entry.row.id) === entry &&
            rows
                .all(owner, resourceEventTopic, Date.now())
                .some(
                    row =>
                        row.id === entry.row.id &&
                        row.generation === entry.row.generation &&
                        row.client_id === entry.row.client_id &&
                        row.resource_uri === entry.row.resource_uri &&
                        row.container_id === entry.row.container_id
                ) &&
            clientActive(entry.row.client_id)
        );
    }
    async function snapshot(entry) {
        const { container_id: profile, resource_uri: uri } = entry.row;
        if (!(await profileExists(profile)) || !current(entry)) return null;
        const tabs = await backend.snapshot("ladybird://tabs");
        if (!tabs || !current(entry)) return null;
        const all = JSON.parse(tabs.value.contents[0].text).tabs;
        if (!Array.isArray(all)) throw new Error("Invalid native tab resource");
        // Native registry iteration order can change when another profile adds
        // a view. Ordering alone must not invalidate this profile's catalogue.
        const selected = all.filter(tab => tab.container_id === profile).sort((a, b) => a.id - b.id);
        let value;
        if (uri === "ladybird://tabs") {
            value = {
                scope: JSON.stringify([uri, profile]),
                value: selected,
                recheck: () =>
                    !permissions
                        ? !tabs.recheck || tabs.recheck()
                        : selected.every(tab => permissions.current(profile, tab.url).mode !== "blocked"),
            };
        } else {
            const tab = /^ladybird:\/\/(?:console|notifications)\/tab\/(0|[1-9][0-9]*)$/.exec(uri);
            if (tab && !selected.some(row => String(row.id) === tab[1])) return null;
            value = await backend.snapshot(uri);
        }
        if (!current(entry) || !value || (value.recheck && !value.recheck())) return null;
        if (
            /^ladybird:\/\/(?:console|notifications)\/tab\//.test(uri) &&
            entry.checkpoint &&
            (entry.checkpoint.native_epoch !== entry.session.wire?.generation || entry.checkpoint.scope !== value.scope)
        ) {
            entry.failure = "resource_scope_changed";
            return null;
        } // Never inherit a reused ID.
        entry.snapshot = value;
        return value;
    }
    async function authorize(event) {
        let value;
        try {
            value = JSON.parse(event.data.text);
        } catch {
            return false;
        }
        const entry = leases.get(value?.recipient_subscription_id);
        if (
            !(
                event.name === resourceEventName &&
                !!entry &&
                current(entry) &&
                entry.pending === event.eventId &&
                entry.session.active &&
                !!entry.session.wire &&
                resourceEventEnvelope(entry.row, value) &&
                !!entry.snapshot &&
                (!entry.snapshot.recheck || entry.snapshot.recheck())
            )
        )
            return false;
        // Revalidate native pause/access as well as policy after DNS/other
        // asynchronous work, immediately before the existing sender signs.
        try {
            if (!(await snapshot(entry))) return false;
        } catch {
            return false;
        }
        return current(entry) && entry.pending === event.eventId && entry.session.active && !!entry.session.wire;
    }
    delivery.authorizeResources(authorize);

    async function send(entry, version) {
        if (!current(entry)) return false;
        let state = entry.checkpoint;
        if (
            state?.digest === version.digest &&
            state.scope === version.scope &&
            (!state.event_id || received.get(entry.row.id, entry.row.generation, state.event_id))
        )
            return true;
        if (!state || state.digest !== version.digest || state.scope !== version.scope || !state.event_id) {
            state = {
                digest: version.digest,
                scope: version.scope,
                native_epoch: entry.session.wire.generation,
                event_id: "resource_" + randomUUID(),
                timestamp: new Date().toISOString(),
            };
            save(entry, state); // Same pending ID survives reconnect/process restart.
        }
        const event = {
            eventId: state.event_id,
            name: resourceEventName,
            timestamp: state.timestamp,
            cursor: null,
            data: {
                topic: resourceEventTopic,
                text: JSON.stringify({
                    source: "ladybird",
                    tipo: "native_resource_updated",
                    resourceUri: entry.row.resource_uri,
                    containerId: entry.row.container_id,
                    recipient_subscription_id: entry.row.id,
                    recipient_generation: entry.row.generation,
                }),
            },
        };
        entry.pending = event.eventId;
        try {
            // Retries concern the SAME delivery, never acquisition of a page.
            // The existing broker durably reserves attempts and checks scope,
            // current authorization and dedup again immediately before signing.
            for (let attempt = 0; attempt < 5 && current(entry); attempt++) {
                let status;
                try {
                    status = await delivery.deliver({
                        owner,
                        subscriptionId: entry.row.id,
                        generation: entry.row.generation,
                        event,
                    });
                } catch {
                    status = 503;
                }
                if (status >= 200 && status < 300) {
                    if (!received.get(entry.row.id, entry.row.generation, event.eventId)) return false;
                    entry.reconnects = 0;
                    return true;
                }
                if (!current(entry) || [401, 403, 404, 410].includes(status)) return false;
                if (attempt < 4)
                    await new Promise(resolve => {
                        entry.wake = resolve;
                        entry.retry = setTimeout(resolve, [100, 500, 1500, 3000][attempt]);
                        entry.retry.unref?.();
                    });
            }
            return false;
        } finally {
            entry.pending = undefined;
            clearTimeout(entry.retry);
            entry.wake = undefined;
        }
    }
    async function stop(entry) {
        if (entry.closed) return;
        entry.closed = true;
        delivery.cancelPending(entry.row.id);
        if (leases.get(entry.row.id) === entry) leases.delete(entry.row.id);
        clearTimeout(entry.expiry);
        clearTimeout(entry.retry);
        clearTimeout(entry.reconnect);
        entry.wake?.();
        await entry.session.close();
    }
    function expiry(entry) {
        clearTimeout(entry.expiry);
        entry.expiry = setTimeout(
            () => {
                void stop(entry);
            },
            Math.max(1, entry.row.expires_at - Date.now())
        );
        entry.expiry.unref?.();
    }
    async function start(row) {
        const entry = { row, initializing: true, reconnects: 0, checkpoint: prior.get(row.id, row.generation) };
        entry.session = new ResourceSession({
            initialState: () =>
                entry.checkpoint && {
                    scope: entry.checkpoint.scope,
                    digest: entry.checkpoint.digest,
                    force:
                        !!entry.checkpoint.event_id && !received.get(row.id, row.generation, entry.checkpoint.event_id),
                },
            open: backend.open,
            snapshot: () => snapshot(entry),
            authorized: async () => current(entry),
            send: (_uri, version) => send(entry, version),
            reset() {
                // ResourceSession clears its interests on a new native epoch.
                // Retire that empty session before any registration can succeed.
                void stop(entry)
                    .then(() => reconcile())
                    .catch(() => {});
            },
            scopeLost() {
                void stop(entry);
            },
            disconnected() {
                if (entry.initializing || entry.closed) return;
                // An actual EOF triggers bounded connection recovery, never a
                // periodic resources/read. Persistent failure needs a refresh.
                if (!current(entry) || entry.reconnects >= 3) {
                    void stop(entry);
                    return;
                }
                entry.reconnect = setTimeout(async () => {
                    if (!current(entry)) return void stop(entry);
                    entry.reconnects++;
                    try {
                        await entry.session.start();
                    } catch {
                        await stop(entry);
                    }
                }, [100, 500, 1500][entry.reconnects]);
                entry.reconnect.unref?.();
            },
        });
        leases.set(row.id, entry);
        expiry(entry);
        try {
            await entry.session.start();
            await entry.session.subscribe(row.resource_uri);
            if (!current(entry) || !entry.session.wire) throw new Error("Resource subscription unavailable");
            const item = entry.session.resources.get(row.resource_uri);
            if (!item) throw new Error("Resource interest was removed");
            const version = { digest: item.digest, scope: item.scope };
            if (!entry.checkpoint)
                save(entry, {
                    ...version,
                    native_epoch: entry.session.wire.generation,
                    event_id: null,
                    timestamp: null,
                });
            entry.initializing = false;
        } catch {
            await stop(entry);
            throw new ResourceEventFailure(entry.failure || "resource_source_unavailable");
        }
    }
    delivery.onRevoke(id => {
        const entry = leases.get(id);
        if (entry) void stop(entry);
    });
    function reconcile(target) {
        const work = reconciling
            .catch(() => {})
            .then(async () => {
                if (closed) return;
                const wanted = new Map(rows.all(owner, resourceEventTopic, Date.now()).map(row => [row.id, row]));
                for (const [id, entry] of leases) {
                    const row = wanted.get(id);
                    if (
                        !row ||
                        !current(entry) ||
                        row.generation !== entry.row.generation ||
                        !entry.session.active ||
                        (!entry.initializing && (!entry.session.wire || !entry.session.resources.has(row.resource_uri)))
                    )
                        await stop(entry);
                    else {
                        entry.row = row;
                        expiry(entry);
                    }
                }
                const failures = new Map();
                for (const row of wanted.values())
                    if (!leases.has(row.id)) {
                        try {
                            if (!clientActive(row.client_id)) throw new ResourceEventFailure("resource_client_expired");
                            if (leases.size >= 4) throw new ResourceEventFailure("resource_listener_limit");
                            await start(row);
                        } catch (error) {
                            failures.set(row.id, error);
                        }
                    }
                if (target && !leases.has(target))
                    throw failures.get(target) ?? new ResourceEventFailure("resource_source_unavailable");
            });
        reconciling = work;
        return work;
    }
    return {
        available: backend.available,
        async validate(_owner, filter) {
            if (
                _owner !== owner ||
                !resourceEventFilter(filter) ||
                !(await backend.available()) ||
                !(await profileExists(filter.containerId))
            )
                throw new Error("Resource event scope unavailable");
        },
        reconcile,
        async close() {
            closed = true;
            await Promise.all([...leases.values()].map(stop));
        },
    };
}
