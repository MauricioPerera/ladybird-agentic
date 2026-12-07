import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const chatKind = id => (/@g\.us$/.test(id) ? "group" : /@(?:c\.us|s\.whatsapp\.net|lid)$/.test(id) ? "direct" : null);
const cleanName = (name, kind) =>
    (typeof name === "string"
        ? name
              .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
              .trim()
              .slice(0, 140)
        : "") || (kind === "group" ? "Grupo sin nombre" : "Chat sin nombre");

export function createChatDirectory(db, key, owner, findSharedFiles, readSharedPdf, archive, readMessages) {
    db.exec(
        "CREATE TABLE IF NOT EXISTS chat_subscriptions (id TEXT PRIMARY KEY, remote TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, since INTEGER NOT NULL)"
    );
    db.exec("CREATE TABLE IF NOT EXISTS new_directory_chats (remote TEXT PRIMARY KEY, discovered INTEGER NOT NULL)");
    const all = db.prepare("SELECT id, remote, name, kind, since FROM chat_subscriptions ORDER BY since, id");
    const find = db.prepare("SELECT id, remote, name, kind, since FROM chat_subscriptions WHERE id=?");
    const save = db.prepare(
        "INSERT OR IGNORE INTO chat_subscriptions(id, remote, name, kind, since) VALUES (?, ?, ?, ?, ?)"
    );
    const remove = db.prepare("DELETE FROM chat_subscriptions WHERE id=?");
    const purgePending = db.prepare("UPDATE events SET payload=NULL WHERE watch_id=? AND payload IS NOT NULL");
    const newChat = db.prepare("INSERT OR IGNORE INTO new_directory_chats(remote, discovered) VALUES (?, ?)");
    const foundNew = db.prepare("SELECT discovered FROM new_directory_chats WHERE remote=?");
    const selectionKey = createHmac("sha256", key).update("ladybird-whatsapp-directory-v1").digest();
    const idFor = id => "chat_" + createHmac("sha256", selectionKey).update(id).digest("hex").slice(0, 36);
    let snapshot = null;
    let version = 0;
    let appliedVersion = -1;
    function publicEntry(chat, subscribed) {
        const discovered =
            foundNew.get(chat.remote)?.discovered ?? (chat.alias ? foundNew.get(chat.alias)?.discovered : null);
        return {
            id: chat.id,
            name: chat.name,
            type: chat.kind,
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
                kind,
                name: cleanName(row.name, kind),
                alias:
                    kind === "direct" &&
                    typeof row.alias === "string" &&
                    row.alias.length <= 160 &&
                    chatKind(row.alias) === kind
                        ? row.alias
                        : null,
            });
        }
        if (JSON.stringify([...fresh]) !== JSON.stringify([...(snapshot ?? [])])) version += 1;
        snapshot = fresh;
    }

    function manage(request) {
        if (request.owner !== owner) return { error: "No autorizado para este perfil." };
        if (request.action === "unsubscribe") {
            if (!find.get(request.chatId)) return { subscribed: false };
            db.exec("BEGIN IMMEDIATE");
            try {
                remove.run(request.chatId);
                purgePending.run(request.chatId);
                db.exec("COMMIT");
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
            version += 1;
            return { id: request.chatId, subscribed: false };
        }
        if (request.action === "archive_list" || request.action === "archive_read") return archive(request);
        if (!snapshot)
            return { error: "La sesión de WhatsApp de Ladybird está cargando sus chats. Reintenta en unos segundos." };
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
                return readSharedPdf(chat, filename, request.approvalId);
            }
            if (typeof request.query !== "string" || !request.query.trim() || request.query.length > 240) {
                return { error: "Indica el nombre completo o parcial de un archivo." };
            }
            return findSharedFiles(chat, request.query.trim());
        }
        if (request.action === "subscribe") {
            const chat = snapshot.get(request.chatId);
            if (!chat) return { error: "Ese chat ya no está disponible en el listado actual." };
            if (save.run(chat.id, chat.remote, chat.name, chat.kind, Date.now()).changes) version += 1;
            return { subscription: publicEntry(chat, true), delivery: "new_activity_without_content" };
        }
        if (request.action !== "list") return { error: "Operación desconocida." };
        const selected = new Set(all.all().map(row => row.id));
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
            chats: rows.slice(offset, offset + limit),
            total: rows.length,
            nextOffset: offset + limit < rows.length ? offset + limit : null,
        };
    }

    const server = createServer(socket => {
        let request = "";
        socket.setEncoding("utf8");
        socket.setTimeout(8000);
        socket.on("error", () => {});
        socket.on("timeout", () => socket.destroy());
        socket.on("data", async part => {
            request += part;
            if (Buffer.byteLength(request) > 8192) return socket.destroy();
            const end = request.indexOf("\n");
            if (end < 0) return;
            socket.pause();
            let response;
            try {
                const input = JSON.parse(request.slice(0, end));
                if (input.action === "files") socket.setTimeout(46_000);
                if (input.action === "read_messages") socket.setTimeout(42_000);
                if (input.action === "read_pdf") socket.setTimeout(175_000);
                if (input.action === "archive_save") socket.setTimeout(405_000);
                if (input.action === "archive_read") socket.setTimeout(310_000);
                response = await manage(input);
                if (input.action === "subscribe" && response.subscription) {
                    const target = version;
                    const expires = Date.now() + 5000;
                    while (target > appliedVersion && Date.now() < expires) await sleep(100);
                    response.listening = target <= appliedVersion;
                }
            } catch {
                response = { error: "No se pudo completar la consulta local." };
            }
            socket.end(JSON.stringify(response) + "\n");
        });
    });

    return {
        update,
        get ready() {
            return snapshot !== null;
        },
        get version() {
            return version;
        },
        applied: version => {
            appliedVersion = version;
        },
        markNew(remote, timestamp) {
            if (typeof remote === "string" && chatKind(remote) && Number.isSafeInteger(timestamp))
                newChat.run(remote, timestamp);
        },
        active: id => find.get(id),
        watches: () =>
            all.all().map(row => ({
                id: row.id,
                remote: row.remote,
                alias: snapshot?.get(row.id)?.alias ?? null,
                since: row.since,
            })),
        start: () =>
            new Promise((resolve, reject) => {
                server.once("error", reject);
                server.listen({ fd: 3 }, resolve);
            }),
        close: () => new Promise(resolve => server.close(resolve)),
    };
}
