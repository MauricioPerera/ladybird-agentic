import { createHash, randomBytes } from "node:crypto";
import { Router, json } from "express";

export const humanSessionCookie = "__Host-ladybird-human";
const lifetime = 12 * 60 * 60 * 1000;
const digest = token => createHash("sha256").update(token).digest();

// This is the human browser session for the native approval viewer. OAuth
// tokens, an MCP tool argument or a review ticket never create this authority.
// It reuses the installation's enrolled Authenticator and its anti-replay/rate
// controls. No new authenticator seed or MCP tool is introduced.
export function createHumanSessions(db, origin, owner, verify, clock = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS ladybird_human_sessions (
        token_hash BLOB PRIMARY KEY, origin TEXT NOT NULL, owner TEXT NOT NULL,
        actor TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
    )`);
    const lookup = db.prepare(
        "SELECT actor,expires_at FROM ladybird_human_sessions WHERE token_hash=? AND origin=? AND owner=? AND expires_at>?"
    );
    const insert = db.prepare("INSERT INTO ladybird_human_sessions VALUES(?,?,?,?,?)");
    const remove = db.prepare("DELETE FROM ladybird_human_sessions WHERE token_hash=? AND origin=? AND owner=?");
    const router = Router();
    const watchers = new Map();
    const options = { secure: true, httpOnly: true, sameSite: "strict", path: "/" };

    function cookie(request) {
        const header = request.headers.cookie;
        if (typeof header !== "string" || header.length > 8192) return undefined;
        const matches = header
            .split(";")
            .map(part => part.trim())
            .filter(part => part.startsWith(humanSessionCookie + "="));
        if (matches.length !== 1) return undefined;
        const token = matches[0].slice(humanSessionCookie.length + 1);
        return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
    }
    function current(request) {
        const token = cookie(request);
        return token ? lookup.get(digest(token), origin, owner, clock()) : undefined;
    }
    function issue(response) {
        const token = randomBytes(32).toString("base64url");
        const expires = clock() + lifetime;
        db.prepare("DELETE FROM ladybird_human_sessions WHERE expires_at<=?").run(clock());
        insert.run(digest(token), origin, owner, "human_" + randomBytes(24).toString("base64url"), expires);
        response.cookie(humanSessionCookie, token, { ...options, maxAge: lifetime });
    }
    router.use(
        ["/ladybird/human-session", "/internal/ladybird-human-session", "/internal/ladybird-human-session/events"],
        (_req, res, next) => {
            res.set({
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            });
            next();
        }
    );
    router.get("/ladybird/human-session", (req, res) => {
        const session = current(req);
        res.status(session ? 200 : 401).json({ authenticated: Boolean(session) });
    });
    router.post("/ladybird/human-session", json({ limit: "1kb" }), (req, res) => {
        if (req.get("Origin") !== origin) return res.sendStatus(403);
        if (
            !req.is("application/json") ||
            !req.body ||
            Array.isArray(req.body) ||
            Object.keys(req.body).length !== 1 ||
            typeof req.body.otp !== "string"
        )
            return res.sendStatus(400);
        const result = verify(req.body.otp);
        if (result !== "accepted") return res.sendStatus(result === "locked" ? 429 : 403);
        issue(res);
        return res.sendStatus(204);
    });
    router.delete("/ladybird/human-session", (req, res) => {
        if (req.get("Origin") !== origin) return res.sendStatus(403);
        const token = cookie(req);
        const session = current(req);
        if (token) remove.run(digest(token), origin, owner);
        if (session) for (const end of [...(watchers.get(session.actor) ?? [])]) end("revoked");
        res.clearCookie(humanSessionCookie, options);
        return res.sendStatus(204);
    });
    // Nginx MUST mark this exact path internal. The existing viewer/relay uses
    // this server-side check; it must recheck before input, not treat a ticket,
    // an SSE connection or a cached actor as perpetual human authorization.
    router.get("/internal/ladybird-human-session", (req, res) => {
        const session = current(req);
        if (!session) return res.sendStatus(401);
        res.set({ "X-Ladybird-Human-Actor": session.actor, "X-Ladybird-Human-Expires": String(session.expires_at) });
        return res.sendStatus(204);
    });
    router.get("/internal/ladybird-human-session/events", (req, res) => {
        if (req.get("Last-Event-ID")) return res.sendStatus(409);
        const session = current(req);
        if (!session) return res.sendStatus(401);
        const listeners = watchers.get(session.actor) ?? new Set();
        if (listeners.size >= 8) return res.sendStatus(429);
        watchers.set(session.actor, listeners);
        let timer,
            ended = false,
            sequence = 0;
        const send = state =>
            res.write(
                "event: human-session\ndata: " +
                    JSON.stringify({
                        state,
                        seq: ++sequence,
                        actor: session.actor,
                        expires_at_ms: session.expires_at,
                    }) +
                    "\n\n"
            );
        const cleanup = () => {
            clearTimeout(timer);
            listeners.delete(end);
            if (!listeners.size) watchers.delete(session.actor);
        };
        const end = state => {
            if (ended) return;
            ended = true;
            send(state);
            res.end();
            cleanup();
        };
        res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
        listeners.add(end);
        res.once("close", () => {
            ended = true;
            cleanup();
        });
        send("authenticated");
        // This is a known session deadline, not a scan of sessions or dialogs.
        timer = setTimeout(() => end("expired"), Math.max(0, session.expires_at - clock()));
        timer.unref();
    });
    return { router, issue, current };
}
