import { personalInboxId } from "./personal-inbox-id.mjs";
import { readPublishedAttachmentManifest } from "./published-attachment-access.mjs";
import { initializeQueueSuspension } from "./event-queue-suspension.mjs";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";

const chatKind = id => (/@g\.us$/.test(id) ? "group" : /@(?:c\.us|s\.whatsapp\.net|lid)$/.test(id) ? "direct" : null);
const cleanName = (name, kind) =>
    (typeof name === "string"
        ? name
              .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
              .trim()
              .slice(0, 140)
        : "") || (kind === "group" ? "Grupo sin nombre" : "Chat sin nombre");

export function createChatDirectory(
    db,
    key,
    owner,
    findSharedFiles,
    readSharedPdf,
    archive,
    readMessages,
    containerId = "personal",
    onChanged = () => {}
) {
    db.exec(
        "CREATE TABLE IF NOT EXISTS chat_subscriptions (id TEXT PRIMARY KEY, remote TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, since INTEGER NOT NULL, profile TEXT NOT NULL DEFAULT 'personal')"
    );
    db.exec("CREATE TABLE IF NOT EXISTS new_directory_chats (remote TEXT PRIMARY KEY, discovered INTEGER NOT NULL)");
    if (
        !db
            .prepare("PRAGMA table_info(chat_subscriptions)")
            .all()
            .some(column => column.name === "profile")
    ) {
        db.exec("ALTER TABLE chat_subscriptions ADD COLUMN profile TEXT NOT NULL DEFAULT 'personal'");
    }
    const all = db.prepare(
        "SELECT id, remote, name, kind, since FROM chat_subscriptions WHERE profile=? ORDER BY since, id"
    );
    const find = db.prepare("SELECT id, remote, name, kind, since FROM chat_subscriptions WHERE profile=? AND id=?");
    const save = db.prepare(
        "INSERT OR IGNORE INTO chat_subscriptions(id, remote, name, kind, since, profile) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const remove = db.prepare("DELETE FROM chat_subscriptions WHERE profile=? AND id=?");
    const changeStart = db.prepare("UPDATE chat_subscriptions SET since=? WHERE profile=? AND id=? AND since<>?");
    initializeQueueSuspension(db);
    const purgePending = db.prepare(
        "UPDATE events SET payload=NULL WHERE watch_id=? AND payload IS NOT NULL AND suspended_reason IS NULL AND scope_hold=0"
    );
    const newChat = db.prepare("INSERT OR IGNORE INTO new_directory_chats(remote, discovered) VALUES (?, ?)");
    const foundNew = db.prepare("SELECT discovered FROM new_directory_chats WHERE remote=?");
    // Keep the old Personal IDs so that existing subscriptions carry over.
    const legacyKey = createHmac("sha256", key).update("ladybird-whatsapp-directory-v1").digest();
    const selectionKey =
        containerId === "personal" ? legacyKey : createHmac("sha256", legacyKey).update(containerId).digest();
    const idFor = id => "chat_" + createHmac("sha256", selectionKey).update(id).digest("hex").slice(0, 36);
    const directoryKey = remote => (containerId === "personal" ? remote : idFor(remote));
    const inboxId=personalInboxId;
    let inbox;
    let snapshot = null;
    let version = 0;
    let appliedVersion = -1;
    const applicationWaiters = new Set();
    function changed() {
        version += 1;
        onChanged();
    }
    function publicEntry(chat, subscribed) {
        const discovered =
            foundNew.get(directoryKey(chat.remote))?.discovered ??
            (chat.alias ? foundNew.get(directoryKey(chat.alias))?.discovered : null);
        return {
            id: chat.id,
            containerId,
            name: chat.name,
            type: chat.kind,
            isSelf: chat.isSelf === true,
            subscribed,
            state: discovered ? "new" : "existing",
            ...(discovered ? { first_seen_at: new Date(discovered * 1000).toISOString() } : {}),
        };
    }

    function update(records) {
        const fresh = new Map();
        for (const row of records) {
            if (typeof row?.remote !== "string" || row.remote.length > 160) continue;
            const kind = chatKind(row.remote);
            if (!kind) continue;
            const id = idFor(row.remote);
            fresh.set(id, {
                id,
                remote: row.remote,
                containerId,
                kind,
                name: cleanName(row.name, kind),
                isSelf: row.isSelf === true && kind === "direct",
                alias:
                    kind === "direct" &&
                    typeof row.alias === "string" &&
                    row.alias.length <= 160 &&
                    chatKind(row.alias) === kind
                        ? row.alias
                        : null,
            });
        }
        if (JSON.stringify([...fresh]) !== JSON.stringify([...(snapshot ?? [])])) changed();
        snapshot = fresh;
    }

    function manage(request) {
        if (request.owner !== owner || (request.containerId ?? "personal") !== containerId)
            return { error: "No autorizado para este perfil." };
        if (request.action === "unsubscribe") {
            if (!find.get(containerId, request.chatId)) return { subscribed: false };
            db.exec("BEGIN IMMEDIATE");
            try {
                remove.run(containerId, request.chatId);
                purgePending.run(request.chatId);
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
            changed();
            return { id: request.chatId, subscribed: false };
        }
        if (request.action === "archive_list" || request.action === "archive_read") return archive(request);
        if (!snapshot)
            return {
                code: "directory_loading",
                error: "La sesión de WhatsApp de Ladybird está cargando sus chats. Reintenta en unos segundos.",
            };
        if (request.action === "resolve_chat") {
            if(containerId==='personal' && !request.self && (request.chatId===inboxId || (!request.chatId && request.query==='Personal: todos los chats y grupos'))){
                const subscription={id:inboxId,containerId,name:'Personal: todos los chats y grupos excepto el chat propio',type:'inbox',isSelf:false,subscribed:!!inbox};
                return {subscription,chats:[subscription],total:1,nextOffset:null};
            }
            const query = typeof request.query === "string" ? request.query.trim().toLocaleLowerCase() : null;
            const entries = [...snapshot.values()].filter(item => request.self !== true || item.isSelf);
            const matches = request.chatId
                ? entries.filter(item => item.id === request.chatId)
                : request.remoteId
                  ? entries.filter(item => item.remote === request.remoteId || item.alias === request.remoteId)
                  : query
                    ? entries.filter(item => item.name.toLocaleLowerCase().includes(query))
                    : entries;
            const exact = query ? matches.filter(item => item.name.toLocaleLowerCase() === query) : [];
            const candidates = exact.length ? exact : matches;
            const offset = Number.isSafeInteger(request.offset) ? Math.max(0, request.offset) : 0;
            const limit = Number.isSafeInteger(request.limit) ? Math.max(1, Math.min(request.limit, 100)) : 100;
            const rows = candidates
                .slice(offset, offset + limit)
                .map(chat => publicEntry(chat, Boolean(find.get(containerId, chat.id))));
            return {
                containerId,
                ...(candidates.length === 1 ? { subscription: rows[0] } : {}),
                chats: rows,
                total: candidates.length,
                nextOffset: offset + limit < candidates.length ? offset + limit : null,
                ...(candidates.length > 1
                    ? { message: "Selecciona el chatId correcto; no se modificó ninguna suscripción." }
                    : {}),
                ...(candidates.length === 0
                    ? { error: "El chat no figura en el catálogo del perfil seleccionado." }
                    : {}),
            };
        }
        if (["files", "read_pdf", "archive_save", "read_messages"].includes(request.action)) {
            const chat = snapshot.get(request.chatId);
            if (!chat) return { error: "Ese chat ya no está disponible en el listado actual." };
            if (
                [...snapshot.values()].some(
                    other => other.id !== chat.id && other.name.toLocaleLowerCase() === chat.name.toLocaleLowerCase()
                )
            ) {
                return { error: "Hay más de una conversación con el mismo nombre visible." };
            }
            if (request.action === "archive_save") return archive(request, chat);
            if (request.action === "read_messages") {
                const limit = request.limit === undefined ? 5 : request.limit;
                if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
                    return { error: "Indica un límite de 1 a 10 mensajes." };
                }
                return readMessages(chat, limit);
            }
            if (request.action === "read_pdf") {
                const filename = request.filename;
                if (
                    typeof filename !== "string" ||
                    filename.length < 5 ||
                    filename.length > 240 ||
                    filename !== filename.trim() ||
                    !/^[^/\\\u0000-\u001f\u007f-\u009f]+\.pdf$/iu.test(filename)
                ) {
                    return { error: "Indica el nombre exacto del PDF, incluida la extensión." };
                }
                if (
                    request.approvalId !== undefined &&
                    (typeof request.approvalId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(request.approvalId))
                ) {
                    return { error: "El identificador de aprobación no es válido." };
                }
                if (request.mode !== undefined && !["text", "visual"].includes(request.mode)) {
                    return { error: "Modo de lectura no válido." };
                }
                return readSharedPdf(chat, filename, request.approvalId, request.mode);
            }
            if (typeof request.query !== "string" || !request.query.trim() || request.query.length > 240) {
                return { error: "Indica el nombre completo o parcial de un archivo." };
            }
            return findSharedFiles(chat, request.query.trim());
        }
        if (request.action === "subscribe") {
            const chat = snapshot.get(request.chatId);
            if (!chat) return { error: "Ese chat ya no está disponible en el listado actual." };
            const since = Number.isSafeInteger(request.since) && request.since > 0 ? request.since : Date.now();
            if (save.run(chat.id, chat.remote, chat.name, chat.kind, since, containerId).changes) changed();
            return { subscription: publicEntry(chat, true), delivery: "new_messages_with_content" };
        }
        if (request.action !== "list") return { error: "Operación desconocida." };
        const selected = new Set(all.all(containerId).map(row => row.id));
        const search = typeof request.search === "string" ? request.search.trim().toLocaleLowerCase() : "";
        const kind = ["direct", "group"].includes(request.kind) ? request.kind : null;
        const offset = Number.isSafeInteger(request.offset) ? Math.max(0, request.offset) : 0;
        const limit = Number.isSafeInteger(request.limit) ? Math.max(1, Math.min(request.limit, 100)) : 50;
        const rows = [...snapshot.values()]
            .filter(
                chat =>
                    (!kind || chat.kind === kind) &&
                    (!request.subscribedOnly || selected.has(chat.id)) &&
                    (!search || chat.name.toLocaleLowerCase().includes(search))
            )
            .map(chat => publicEntry(chat, selected.has(chat.id)))
            .filter(chat => !request.state || chat.state === request.state)
            .sort((a, b) => a.name.localeCompare(b.name, "es") || a.id.localeCompare(b.id));
        return {
            containerId,
            chats: rows.slice(offset, offset + limit),
            total: rows.length,
            nextOffset: offset + limit < rows.length ? offset + limit : null,
        };
    }

    return {
        update,
        reconcile(selections, preserveExisting = false) {
            if (!snapshot) return false;
            const grant=containerId==='personal' && selections.find(s=>s.chatId===inboxId && !s.self);
            const next=grant?{id:inboxId,remote:'@personal-inbox',kind:'inbox',name:'Personal',since:grant.startedAt}:undefined;
            if(inbox?.since!==next?.since){inbox=next;changed()}
            const wanted = new Set(selections.map(selection => selection.chatId));
            for (const row of all.all(containerId))
                if (!snapshot.has(row.id) || (!preserveExisting && !wanted.has(row.id)))
                    manage({ owner, containerId, action: "unsubscribe", chatId: row.id });
            for (const selection of selections) {
                // A removed conversation must not stop unrelated listeners.
                // The requesting host gets a scope-specific readiness error.
                if (!snapshot.has(selection.chatId)) continue;
                const current = find.get(containerId, selection.chatId);
                const since =
                    preserveExisting && current ? Math.min(current.since, selection.startedAt) : selection.startedAt;
                if (current && changeStart.run(since, containerId, selection.chatId, since).changes) changed();
                const result = manage({
                    owner,
                    containerId,
                    action: "subscribe",
                    chatId: selection.chatId,
                    since,
                });
                if (result.error) return false;
            }
            return true;
        },
        get listening() {
            return snapshot !== null && appliedVersion >= version;
        },
        selfChat() {
            return snapshot ? [...snapshot.values()].find(chat => chat.isSelf) : undefined;
        },
        invalidate() {
            snapshot = null;
        },
        async request(input) {
            const response = await manage(input);
            if (input.action === "subscribe" && response.subscription) {
                const target = version;
                if (target > appliedVersion) {
                    await new Promise(resolve => {
                        const waiter = {
                            target,
                            finish: () => {
                                clearTimeout(timer);
                                applicationWaiters.delete(waiter);
                                resolve();
                            },
                        };
                        const timer = setTimeout(waiter.finish, 5000);
                        applicationWaiters.add(waiter);
                        // Cover an application performed synchronously during
                        // registration, without repeatedly querying its state.
                        if (target <= appliedVersion) waiter.finish();
                    });
                }
                response.listening = target <= appliedVersion;
            }
            return response;
        },
        get ready() {
            return snapshot !== null;
        },
        get version() {
            return version;
        },
        applied: version => {
            appliedVersion = version;
            for (const waiter of applicationWaiters) if (waiter.target <= version) waiter.finish();
        },
        markNew(remote, timestamp) {
            if (typeof remote === "string" && chatKind(remote) && Number.isSafeInteger(timestamp))
                newChat.run(directoryKey(remote), timestamp);
        },
        active: id => id===inboxId ? (snapshot?inbox:undefined) : find.get(containerId, id),
        inbox:()=>snapshot?inbox:undefined,
        personalChatId:idFor,
        watches: () =>
            all.all(containerId).map(row => ({
                id: row.id,
                remote: row.remote,
                alias: snapshot?.get(row.id)?.alias ?? null,
                isSelf: snapshot?.get(row.id)?.isSelf === true,
                since: row.since,
            })),
    };
}

export function createChatDirectoryServer(
    profiles,
    owner,
    callBrowser,
    callNative,
    deliveryStatus = () => null,
    refreshDelivery = () => {},
    sourceChanged = () => {},
    beforeRequest = async () => {},
    resourceRelay
) {
    const server = createServer(socket => {
        let request = "";
        socket.setEncoding("utf8");
        socket.setTimeout(8000);
        socket.on("error", () => {});
        socket.on("timeout", () => socket.destroy());
        socket.on("data", async part => {
            request += part;
            if (Buffer.byteLength(request) > 4 * 1024 * 1024) return socket.destroy();
            const end = request.indexOf("\n");
            if (end < 0) return;
            socket.pause();
            let response;
            try {
                const input = JSON.parse(request.slice(0, end));
                if (input.action === "refresh_delivery") socket.setTimeout(32_000);
                if (input.action === "files") socket.setTimeout(46_000);
                if (input.action === "read_messages") socket.setTimeout(42_000);
                if (input.action === "read_pdf") socket.setTimeout(175_000);
                if (input.action === "archive_save") socket.setTimeout(405_000);
                if (input.action === "archive_read") socket.setTimeout(310_000);
                if (input.owner === owner) await beforeRequest(input);
                if (input.owner !== owner) {
                    response = { error: "No autorizado para este perfil." };
                } else if (input.action === "native_resources_info" && resourceRelay) {
                    response = { available: await resourceRelay.available() };
                } else if (input.action === "native_resources_open" && resourceRelay) {
                    await resourceRelay.open(socket);
                    return;
                } else if (input.action === "native_resources_change" && resourceRelay) {
                    response = await resourceRelay.change(input.channel, input.method, input.uri);
                } else if (input.action === "delivery_info") {
                    const transport = deliveryStatus();
                    response = { event: transport?.event };
                } else if (input.action === "refresh_delivery") {
                    await refreshDelivery(input);
                    response = { refreshed: true };
                } else if (input.action === "source_changed") {
                    sourceChanged();
                    response = { accepted: true };
                } else if (input.action === "attachment_manifest") {
                    response = {
                        manifest: await readPublishedAttachmentManifest(owner, input.artifactId, input.filename),
                    };
                } else if (
                    ["native_review_bind", "native_review_publish", "native_permissions_changed"].includes(input.action)
                ) {
                    response = await callBrowser(input.action, input);
                } else if (input.action === "native_mcp") {
                    socket.setTimeout(132_000);
                    if (
                        ![
                            "tools/list",
                            "tools/call",
                            "server/discover",
                            "skills/list",
                            "skills/get",
                            "resources/list",
                            "resources/templates/list",
                            "resources/read",
                            "resources/directory/read",
                        ].includes(input.method) ||
                        !input.params ||
                        typeof input.params !== "object" ||
                        Array.isArray(input.params)
                    ) {
                        response = { error: { code: -32602, message: "Solicitud nativa inválida." } };
                    } else {
                        response = await callNative(input.method, input.params, input.clientKey);
                    }
                } else if (input.action === "list_containers") {
                    const result = await callBrowser("list_containers", {});
                    response = result.error
                        ? result
                        : {
                              containers: result.containers.filter(profile => profiles.has(profile.id)),
                          };
                } else if (input.action === "profiles") {
                    response = {
                        profiles: [...profiles].map(([containerId, directory]) => ({
                            containerId,
                            ready: directory.ready,
                        })),
                    };
                } else {
                    const containerId =
                        input.containerId ?? (profiles.size === 1 && profiles.has("personal") ? "personal" : null);
                    const directory = profiles.get(containerId);
                    if (!directory) {
                        response = { error: "Selecciona un perfil autorizado con list_containers." };
                    } else if (input.action === "list_tabs" || input.action === "open_tab") {
                        const args = { container_id: containerId };
                        if (input.action === "open_tab") {
                            args.url = input.url;
                            args.activate = input.activate;
                        }
                        response = await callBrowser(input.action, args);
                    } else {
                        response = await directory.request({ ...input, containerId });
                        if (input.action === "subscribe" && response.subscription) {
                            const transport = deliveryStatus();
                            if (transport) {
                                response.listening = response.listening && transport.ready;
                                response.status = response.listening ? "producer_ready" : "producer_starting";
                                response.event = transport.event;
                                response.connectionId = transport.connectionId;
                                response.message =
                                    "Estado del productor local únicamente; no identifica al cliente receptor. El cliente completa su alta mediante events/subscribe.";
                            }
                        }
                    }
                }
            } catch {
                response = { error: "No se pudo completar la consulta local." };
            }
            socket.end(JSON.stringify(response) + "\n");
        });
    });

    return {
        start: (options = { fd: 3 }) =>
            new Promise((resolve, reject) => {
                server.once("error", reject);
                server.listen(options, resolve);
            }),
        close: () => {
            resourceRelay?.close();
            return new Promise(resolve => server.close(resolve));
        },
    };
}
