import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createConnector } from "../../server.ts";

// Separate process, like the deployed service: SQLite handles owned by the
// authenticator are released when this disposable fixture process exits.
delete process.env.LADYBIRD_PERMISSIONS_FILE;
const db = new DatabaseSync(process.env.TEST_EVENTS_DB);
const app = createConnector(db, new URL("https://ladybird.example.test"), randomBytes(32).toString("base64url"));
const server = app.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));
process.once("SIGTERM", () => server.close(() => process.exit(0)));
