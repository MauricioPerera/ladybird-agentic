import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { createConnector } from "../../server.ts";

// Separate process, like the deployed service: SQLite handles owned by the
// authenticator are released when this disposable fixture process exits.
delete process.env.LADYBIRD_PERMISSIONS_FILE;
// Clock control exists only in this loopback-only disposable test process.
// No production route, environment flag or verifier accepts synthetic OTPs.
if (process.env.TEST_CLOCK_MS !== undefined) {
    const initial = Number(process.env.TEST_CLOCK_MS);
    if (!Number.isSafeInteger(initial) || initial <= 0 || !process.send) throw new Error("Invalid test clock");
    mock.timers.enable({ apis: ["Date"], now: initial });
    process.on("message", message => {
        if (message?.type !== "set-test-clock" || !Number.isSafeInteger(message.now) || message.now < Date.now())
            throw new Error("Invalid test clock transition");
        mock.timers.setTime(message.now);
        process.send({ now: Date.now() });
    });
}
const db = new DatabaseSync(process.env.TEST_EVENTS_DB);
const app = createConnector(db, new URL("https://ladybird.example.test"), randomBytes(32).toString("base64url"));
const server = app.listen(0, "127.0.0.1", () => process.send({ port: server.address().port, now: Date.now() }));
process.once("SIGTERM", () => server.close(() => process.exit(0)));
