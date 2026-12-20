import { createHash, randomBytes } from "node:crypto";
import {
    readFileSync,
    openSync,
    writeFileSync,
    fsyncSync,
    fchmodSync,
    closeSync,
    renameSync,
    unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const permissionModes = ["read_only", "approval", "full", "blocked"];
const profilePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const digest = value => createHash("sha256").update(value).digest("hex");
const failure = (message, status = 400) => Object.assign(new Error(message), { status });

export function permissionScope(containerId, url, path = "/") {
    if (typeof containerId !== "string" || !profilePattern.test(containerId)) throw failure("Perfil no válido.");
    const address = new URL(url);
    if (!["https:", "http:"].includes(address.protocol) || address.username || address.password)
        throw failure("Indica una página HTTP o HTTPS sin credenciales.");
    if (
        typeof path !== "string" ||
        !path.startsWith("/") ||
        path.includes("?") ||
        path.includes("#") ||
        path.length > 2048 ||
        new URL(path, address.origin).origin !== address.origin ||
        new URL(path, address.origin).pathname !== path
    )
        throw failure("Ámbito de página no válido.");
    return { container_id: containerId, origin: address.origin, path };
}

export function readPermissions(path) {
    const bytes = readFileSync(path);
    if (bytes.length > 1024 * 1024) throw failure("El archivo de permisos supera el límite.", 503);
    const policy = JSON.parse(bytes.toString("utf8"));
    if (
        policy.version !== 1 ||
        !Number.isSafeInteger(policy.revision) ||
        policy.revision < 0 ||
        typeof policy.administration !== "boolean" ||
        !Array.isArray(policy.rules) ||
        policy.rules.length > 512
    )
        throw failure("El archivo de permisos no es válido.", 503);
    const scopes = new Set();
    for (const rule of policy.rules) {
        const scope = permissionScope(rule.container_id, rule.origin, rule.path);
        if (
            scope.origin !== rule.origin ||
            !permissionModes.includes(rule.mode) ||
            typeof rule.documents !== "boolean" ||
            typeof rule.events !== "boolean"
        )
            throw failure("Regla de permisos no válida.", 503);
        if (rule.events_since !== undefined && (!Number.isSafeInteger(rule.events_since) || rule.events_since < 0))
            throw failure("Fecha de autorización de eventos no válida.", 503);
        const key = JSON.stringify(scope);
        if (scopes.has(key)) throw failure("Ámbito de permisos duplicado.", 503);
        scopes.add(key);
    }
    return policy;
}

export function effectivePermission(policy, containerId, url) {
    const address = new URL(url);
    const matches = policy.rules.filter(
        rule =>
            rule.container_id === containerId &&
            rule.origin === address.origin &&
            (address.pathname === rule.path ||
                address.pathname.startsWith(rule.path.endsWith("/") ? rule.path : rule.path + "/"))
    );
    matches.sort((a, b) => b.path.length - a.path.length);
    return (
        matches[0] ?? {
            container_id: containerId,
            origin: address.origin,
            path: "/",
            mode: "read_only",
            documents: false,
            events: false,
        }
    );
}

export function writePermissions(path, policy) {
    const temporary = join(dirname(path), ".permissions-" + randomBytes(16).toString("hex"));
    let descriptor;
    try {
        descriptor = openSync(temporary, "wx", 0o640);
        fchmodSync(descriptor, 0o640);
        writeFileSync(descriptor, JSON.stringify(policy, null, 2) + "\n");
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = undefined;
        renameSync(temporary, path);
        if (process.platform !== "win32") {
            const directory = openSync(dirname(path), "r");
            try {
                fsyncSync(directory);
            } finally {
                closeSync(directory);
            }
        }
        // The JSON is the authority, including after a restart between publication
        // and the ancillary SQLite audit transaction. Requests bind its revision.
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
        try {
            unlinkSync(temporary);
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
}

function continuationFor(value, profile) {
    if (
        !value ||
        value.containerId !== profile ||
        ![
            "read_whatsapp_shared_pdf",
            "archive_whatsapp_attachment",
            "read_archived_attachment",
            "set_whatsapp_chat_subscription",
        ].includes(value.tool)
    )
        return undefined;
    if (value.tool === "set_whatsapp_chat_subscription") {
        if (
            value.action !== "subscribe" ||
            typeof value.chatId !== "string" ||
            !/^chat_[0-9a-f]{36}$/.test(value.chatId)
        )
            return undefined;
        return { tool: value.tool, containerId: profile, action: "subscribe", chatId: value.chatId };
    }
    const result = { tool: value.tool, containerId: profile };
    for (const key of ["chatId", "filename", "archiveId", "kind", "mode"]) {
        if (typeof value[key] === "string" && value[key].length <= 300) result[key] = value[key];
    }
    if (Number.isInteger(value.position) && value.position >= 1 && value.position <= 10)
        result.position = value.position;
    return Buffer.byteLength(JSON.stringify(result)) <= 4096 ? result : undefined;
}

export function permissionChangeEvent(policy) {
    const change = policy.change;
    const base = {
        source: "ladybird",
        tipo: "browser_permissions_changed",
        containerId: change.containerId,
        origin: change.origin,
        path: change.path.slice(0, 160),
        mode: change.mode,
        revision: policy.revision,
    };
    const target = continuationFor(change.continuation, change.containerId);
    if (!target) return base;
    const { tool, ...args } = target;
    const resume = { source: "ladybird", revision: policy.revision, authorization: "standing_permission" };
    if (tool === "set_whatsapp_chat_subscription")
        return {
            ...resume,
            tipo: "whatsapp_subscription_authorized",
            containerId: change.containerId,
            tool,
            tool_args: args,
        };
    return tool === "read_whatsapp_shared_pdf"
        ? { ...resume, tipo: "whatsapp_pdf_approved", ...args }
        : { ...resume, tipo: "whatsapp_archive_approved", containerId: change.containerId, tool, tool_args: args };
}

export function createBrowserPermissions(db, { path, origin, owner, now = () => Date.now() }) {
    const publicOrigin = new URL(origin).origin;
    if (!publicOrigin.startsWith("https://")) throw failure("Los permisos requieren HTTPS.");
    db.exec(`CREATE TABLE IF NOT EXISTS ladybird_permission_requests (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, revision INTEGER NOT NULL, expires INTEGER NOT NULL
    ); CREATE TABLE IF NOT EXISTS ladybird_permission_audit (
        revision INTEGER PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, policy TEXT NOT NULL, changed_at INTEGER NOT NULL
    );`);
    const initial = readPermissions(path);
    if (initial.control_origin !== publicOrigin) writePermissions(path, { ...initial, control_origin: publicOrigin });
    const prune = db.prepare("DELETE FROM ladybird_permission_requests WHERE expires <= ?");
    const insert = db.prepare("INSERT INTO ladybird_permission_requests VALUES (?,?,?,?,?)");
    const find = db.prepare("SELECT * FROM ladybird_permission_requests WHERE id=? AND owner=? AND expires>?");
    const consume = db.prepare("DELETE FROM ladybird_permission_requests WHERE id=?");
    const audit = db.prepare("INSERT INTO ladybird_permission_audit VALUES (?,?,?,?,?)");
    function lookup(id) {
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(id)) return undefined;
        const row = find.get(digest(id), owner, now());
        if (!row) return undefined;
        const policy = readPermissions(path);
        if (row.revision !== policy.revision) throw failure("Los permisos cambiaron. Pide un enlace nuevo.", 409);
        const scope = JSON.parse(row.scope);
        return {
            ...scope,
            revision: policy.revision,
            administration: policy.administration,
            ...effectivePermission(policy, scope.container_id, scope.origin + scope.path),
            // A more general inherited rule must never change the frozen target.
            ...scope,
        };
    }
    return {
        current(containerId, url) {
            const policy = readPermissions(path);
            return {
                revision: policy.revision,
                administration: policy.administration,
                ...effectivePermission(policy, containerId, url),
            };
        },
        request(containerId, url, page = "/", requested = {}) {
            const scope = permissionScope(containerId, url, page);
            const policy = readPermissions(path);
            const id = randomBytes(32).toString("base64url");
            prune.run(now());
            insert.run(
                digest(id),
                owner,
                JSON.stringify({
                    ...scope,
                    requested_documents: requested.documents === true,
                    requested_events: requested.events === true,
                    continuation: continuationFor(requested.continuation, containerId),
                }),
                policy.revision,
                now() + 600_000
            );
            return {
                ...this.current(containerId, scope.origin + scope.path),
                ...scope,
                settings_url: publicOrigin + "/ladybird/permissions/" + id,
                expires_in_seconds: 600,
            };
        },
        lookup,
        save(id, choices, verification) {
            // Only the server-side TOTP verifier can produce this result; no MCP
            // tool or form field is wired to this argument.
            if (verification !== "accepted") throw failure("Se requiere A2F para cambiar permisos.", 403);
            if (
                !permissionModes.includes(choices.mode) ||
                ["documents", "events", "administration"].some(key => typeof choices[key] !== "boolean")
            )
                throw failure("Selecciona permisos válidos.");
            db.exec("BEGIN IMMEDIATE");
            try {
                const scope = lookup(id);
                if (!scope) throw failure("El enlace venció o ya fue utilizado.", 410);
                const policy = readPermissions(path);
                if (choices.mode === "full" && scope.path !== "/")
                    throw failure(
                        "El acceso completo, incluido JavaScript, se concede al sitio completo. Pide un enlace con ámbito /."
                    );
                const siblingRules = policy.rules.filter(
                    item =>
                        item.container_id === scope.container_id &&
                        item.origin === scope.origin &&
                        item.path !== scope.path
                );
                if (
                    (choices.mode === "full" && siblingRules.length) ||
                    (scope.path !== "/" && siblingRules.some(item => item.mode === "full"))
                )
                    throw failure(
                        "El acceso completo del sitio y las restricciones de rutas no se pueden combinar. Ajusta primero el permiso del sitio.",
                        409
                    );
                const rule = {
                    container_id: scope.container_id,
                    origin: scope.origin,
                    path: scope.path,
                    mode: choices.mode,
                    documents: choices.mode === "full" || choices.documents,
                    events: choices.events,
                    events_since:
                        choices.events && scope.mode !== "blocked" && scope.events === true
                            ? (scope.events_since ?? 0)
                            : Math.floor(now() / 1000),
                };
                const rules = policy.rules.filter(
                    item =>
                        !(
                            item.container_id === rule.container_id &&
                            item.origin === rule.origin &&
                            item.path === rule.path
                        )
                );
                if (rules.length >= 512) throw failure("Se alcanzó el límite de ámbitos de permisos.");
                rules.push(rule);
                const next = {
                    version: 1,
                    revision: policy.revision + 1,
                    administration: choices.administration,
                    control_origin: publicOrigin,
                    rules,
                    change: {
                        containerId: rule.container_id,
                        origin: rule.origin,
                        path: rule.path,
                        mode: rule.mode,
                        changedAt: now(),
                        ...(rule.mode !== "blocked" &&
                        scope.continuation &&
                        (scope.continuation.tool === "set_whatsapp_chat_subscription"
                            ? rule.events
                            : rule.documents || rule.mode === "full")
                            ? { continuation: scope.continuation }
                            : {}),
                    },
                };
                writePermissions(path, next);
                consume.run(digest(id));
                audit.run(next.revision, owner, JSON.stringify(rule), JSON.stringify(choices), now());
                db.exec("COMMIT");
                return { ...rule, revision: next.revision, administration: next.administration, saved: true };
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
        },
    };
}
