import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { createResourceWorkQueue } from "./native-resource-events.mjs";

export function resourceWire(owner, request, path = "/run/ladybird-whatsapp-tools.sock") {
    return async (updated, ended, signal) => {
        signal?.throwIfAborted();
        const ready = Promise.withResolvers();
        const socket = createConnection(path);
        const abort = () => socket.destroy();
        signal?.addEventListener("abort", abort, { once: true });
        let channel;
        let generation;
        let buffer = "";
        socket.setEncoding("utf8");
        socket.setTimeout(10_000, () => socket.destroy());
        socket.once("connect", () => socket.write(JSON.stringify({ owner, action: "native_resources_open" }) + "\n"));
        socket.on("data", part => {
            buffer += part;
            if (Buffer.byteLength(buffer) > 64 * 1024) return socket.destroy();
            for (;;) {
                const end = buffer.indexOf("\n");
                if (end < 0) break;
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                try {
                    const value = JSON.parse(line);
                    if (!channel) {
                        if (!/^[A-Za-z0-9_-]{43}$/.test(value.channel)) throw new Error();
                        if (typeof value.nativeSession !== "string" || !/^[0-9a-f-]{36}$/i.test(value.nativeSession))
                            throw new Error();
                        channel = value.channel;
                        generation = value.nativeSession;
                        socket.setTimeout(0);
                        ready.resolve();
                    } else {
                        if (typeof value.uri !== "string" || value.uri.length > 512) throw new Error();
                        updated(value.uri);
                    }
                } catch {
                    socket.destroy();
                }
            }
        });
        socket.on("error", () => {});
        socket.once("close", () => {
            signal?.removeEventListener("abort", abort);
            ready.reject(new Error("Native resource connection closed"));
            ended();
        });
        await ready.promise;
        return {
            generation,
            async change(method, uri) {
                const result = await request({ owner, action: "native_resources_change", channel, method, uri });
                if (result.accepted !== true) throw new Error("Native resource subscription rejected");
            },
            close() {
                socket.destroy();
            },
        };
    };
}

// One instance belongs to one authenticated MCP session. An EOF preserves its
// desired interests for one reconciliation on the next client GET, never a scan.
class ResourceScopeUnavailable extends Error {}

export function resourceDigest(value) {
    return createHash("sha256")
        .update(JSON.stringify(value.scope === undefined ? value : value.value))
        .digest("hex");
}

export class ResourceSession {
    constructor({
        open,
        snapshot,
        authorized,
        send,
        disconnected,
        reset = disconnected,
        scopeLost = () => {},
        initialState = () => undefined,
    }) {
        Object.assign(this, { open, snapshot, authorized, send, disconnected, reset, scopeLost, initialState });
        this.resources = new Map();
        this.changes = new Map();
        this.generation = 0;
        this.work = createResourceWorkQueue(
            async uris => {
                for (const uri of uris) {
                    const item = this.resources.get(uri);
                    if (!item) continue;
                    await item.ready.promise;
                    try {
                        await this.reconcile(uri, item);
                    } catch (error) {
                        if (!(error instanceof ResourceScopeUnavailable)) throw error;
                        if (this.resources.get(uri) === item) {
                            await this.unsubscribe(uri);
                            this.scopeLost(uri);
                        }
                    }
                }
            },
            () => this.disconnect()
        );
    }
    async reconcile(uri, item) {
        const pending = (item.reading ?? Promise.resolve()).catch(() => {}).then(() => this.inspect(uri, item));
        item.reading = pending;
        return pending;
    }
    current(uri, item, wire, generation) {
        return (
            this.active &&
            !!wire &&
            this.wire === wire &&
            generation === this.generation &&
            this.resources.get(uri) === item
        );
    }
    async inspect(uri, item) {
        const generation = this.generation;
        const wire = this.wire;
        if (!this.current(uri, item, wire, generation)) return;
        try {
            await this.inspectCurrent(uri, item, wire, generation);
        } catch (error) {
            if (this.current(uri, item, wire, generation)) throw error;
        }
    }
    async inspectCurrent(uri, item, wire, generation) {
        if (!(await this.authorized())) throw new Error("Resource authorization expired");
        if (!this.current(uri, item, wire, generation)) return;
        const value = await this.snapshot(uri);
        if (value === null) throw new ResourceScopeUnavailable("Resource scope unavailable");
        if (item.scope !== undefined && value.scope !== item.scope)
            throw new ResourceScopeUnavailable("Resource scope changed");
        const digest = resourceDigest(value);
        if (!this.current(uri, item, wire, generation)) return;
        if (!(await this.authorized())) throw new Error("Resource authorization expired");
        if (!this.current(uri, item, wire, generation)) return;
        if (value.recheck && !value.recheck())
            throw new ResourceScopeUnavailable("Resource permission changed before delivery");
        const changed = item.digest !== undefined && (item.force || item.digest !== digest);
        if (changed && (await this.send(uri, { digest, scope: value.scope })) === false) return;
        if (!this.current(uri, item, wire, generation)) return;
        item.scope = value.scope;
        item.digest = digest;
        item.force = false;
    }
    async start() {
        if (this.active) throw new Error("Resource stream already open");
        this.active = true;
        if (this.resources.size) await this.connect();
    }
    async physical(uri, method, wire = this.wire) {
        const generation = this.generation;
        const change = (this.changes.get(uri) ?? Promise.resolve())
            .catch(() => {})
            .then(async () => {
                if (!wire || wire !== this.wire || generation !== this.generation)
                    throw new Error("Native resource connection changed");
                await wire.change(method, uri);
            });
        this.changes.set(uri, change);
        try {
            await change;
        } finally {
            if (this.changes.get(uri) === change) this.changes.delete(uri);
        }
    }
    async connect() {
        const generation = ++this.generation;
        this.wireStop = new AbortController();
        this.opening = this.open(
            uri => {
                this.work.invalidate(uri);
            },
            () => {
                if (generation === this.generation) this.disconnect();
            },
            this.wireStop.signal
        );
        try {
            const wire = await this.opening;
            if (generation !== this.generation) {
                wire.close();
                return;
            }
            this.wire = wire;
            if (this.backendGeneration && wire.generation !== this.backendGeneration) {
                for (const item of this.resources.values()) item.ready.resolve();
                this.resources.clear();
                this.disconnect();
                this.reset();
                return;
            }
            this.backendGeneration = wire.generation;
            for (const [uri, item] of this.resources) {
                if (!item.initialized) continue;
                item.force = true; // Delivery just before EOF may be uncertain.
                await this.physical(uri, "resources/subscribe", wire);
                try {
                    await this.reconcile(uri, item);
                } catch (error) {
                    if (!(error instanceof ResourceScopeUnavailable)) throw error;
                    if (this.resources.get(uri) === item) await this.unsubscribe(uri);
                }
            }
        } catch {
            if (generation === this.generation) this.disconnect();
        } finally {
            if (generation === this.generation) this.opening = undefined;
        }
    }
    async subscribe(uri) {
        if (typeof uri !== "string" || uri.length > 512 || !this.active)
            throw new Error("Connect the resource SSE stream before subscribing");
        const existing = this.resources.get(uri);
        if (existing) {
            await existing.ready.promise;
            if (this.resources.get(uri) !== existing || existing.failed)
                throw new Error("Initial resource subscription failed or was cancelled");
            const wire = this.wire;
            const generation = this.generation;
            if (!this.current(uri, existing, wire, generation)) throw new Error("Resource stream disconnected");
            try {
                await this.reconcile(uri, existing);
                if (!this.current(uri, existing, wire, generation)) throw new Error("Resource stream changed");
            } catch (error) {
                if (error instanceof ResourceScopeUnavailable && this.resources.get(uri) === existing)
                    await this.unsubscribe(uri);
                throw error;
            }
            return {};
        }
        if (this.resources.size >= 128) throw new Error("Resource subscription limit exceeded");
        const restored = this.initialState(uri);
        const item = {
            ready: Promise.withResolvers(),
            ...(restored && { scope: restored.scope, digest: restored.digest, force: restored.force }),
        };
        this.resources.set(uri, item);
        let wire;
        try {
            if (this.opening) await this.opening;
            else if (!this.wire) await this.connect();
            wire = this.wire;
            const generation = this.generation;
            if (!this.current(uri, item, wire, generation)) throw new Error("Resource subscription cancelled");
            if (!(await this.authorized()) || !this.current(uri, item, wire, generation))
                throw new Error("Resource subscription cancelled or unauthorized");
            await this.physical(uri, "resources/subscribe", wire);
            // Native subscribe is acknowledged before this initial read. An
            // invalidation during it waits on ready then performs another read.
            await this.reconcile(uri, item);
            if (!this.current(uri, item, wire, generation)) throw new Error("Resource subscription cancelled");
            item.initialized = true;
            item.ready.resolve();
            return {};
        } catch (error) {
            item.failed = true;
            if (this.resources.get(uri) === item) this.resources.delete(uri);
            item.ready.resolve();
            try {
                if (wire && wire === this.wire && !this.resources.has(uri))
                    await this.physical(uri, "resources/unsubscribe", wire);
            } catch {
                if (wire === this.wire) this.disconnect();
            }
            if (!this.resources.size) this.releaseWire();
            throw error;
        }
    }
    async unsubscribe(uri) {
        const item = this.resources.get(uri);
        if (!item) return {};
        this.resources.delete(uri);
        item.ready.resolve();
        const wire = this.wire;
        try {
            if (wire) await this.physical(uri, "resources/unsubscribe", wire);
        } catch {
            if (wire === this.wire) this.disconnect();
        }
        if (!this.resources.size) this.releaseWire();
        return {};
    }
    releaseWire() {
        ++this.generation;
        const wire = this.wire;
        this.wire = undefined;
        this.opening = undefined;
        this.wireStop?.abort();
        this.wireStop = undefined;
        this.changes.clear();
        wire?.close();
        if (!this.resources.size) this.backendGeneration = undefined;
    }
    disconnect() {
        this.active = false;
        this.releaseWire();
        this.disconnected();
    }
    async close() {
        this.disconnect();
        for (const item of this.resources.values()) item.ready.resolve();
        this.resources.clear();
        await this.work.close();
    }
}

export function resourceSnapshot(request, permissions) {
    function payload(reply) {
        if (
            !Array.isArray(reply?.contents) ||
            reply.contents.length !== 1 ||
            typeof reply.contents[0].text !== "string"
        )
            throw new Error("Invalid native resource");
        return JSON.parse(reply.contents[0].text);
    }
    async function scope(uri) {
        if (!permissions || typeof uri !== "string" || uri.length > 512) return null;
        const rows = payload(await request("resources/read", { uri: "ladybird://tabs" })).tabs;
        if (!Array.isArray(rows)) return null;
        let selected;
        const tab = /^ladybird:\/\/(?:console|notifications)\/tab\/(0|[1-9][0-9]*)$/.exec(uri);
        const container = /^ladybird:\/\/downloads\/container\/([a-z0-9][a-z0-9_-]{0,63})$/.exec(uri);
        const origin = /^ladybird:\/\/notifications\/origin\/(https?:\/\/[^/]+)$/.exec(uri);
        if (tab) selected = rows.filter(row => String(row.id) === tab[1]);
        else if (container) selected = rows.filter(row => row.container_id === container[1]);
        else if (origin) selected = rows.filter(row => new URL(row.url).origin === origin[1]);
        else if (["ladybird://tabs", "ladybird://downloads", "ladybird://notifications"].includes(uri)) selected = rows;
        else return null;
        if (
            !selected.length ||
            !selected.every(row => {
                const rule = permissions.current(row.container_id, row.url);
                return rule.mode !== "blocked" && rule.events === true;
            })
        )
            return null;
        return {
            selected,
            stamp: JSON.stringify(selected),
            binding: tab
                ? JSON.stringify([selected[0].id, selected[0].container_id, new URL(selected[0].url).origin])
                : uri,
        };
    }
    return async uri => {
        if (uri === "ladybird://tabs") {
            // Browser navigation metadata follows native read authorization,
            // just like list_tabs. A new URL must not require an events grant
            // merely to discover or navigate its tab.
            const result = await request("resources/read", { uri });
            const rows = payload(result).tabs;
            if (!Array.isArray(rows)) return null;
            return {
                value: result,
                scope: uri,
                recheck: () =>
                    !permissions ||
                    rows.every(row => permissions.current(row.container_id, row.url).mode !== "blocked"),
            };
        }
        const before = await scope(uri);
        if (before === null) return null;
        const result = await request("resources/read", { uri });
        const after = await scope(uri);
        if (!after || after.stamp !== before.stamp) return null;
        return {
            value: result,
            scope: before.binding,
            recheck: () =>
                before.selected.every(row => {
                    const rule = permissions.current(row.container_id, row.url);
                    return rule.mode !== "blocked" && rule.events === true;
                }),
        };
    };
}
