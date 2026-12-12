import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDemoAuth } from "../dot-demo-auth.ts";
import { resourceClientActive } from "../resource-event-source.mjs";

test("resource event authorization agrees with the original OAuth provider's Unix-second lifetime, resource and revocation", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const resource = new URL("https://own-fixture.example/mcp");
    const token = randomBytes(32).toString("base64url");
    const { provider } = createDemoAuth(db, resource, randomBytes(32).toString("base64url"), "own-operator");
    // A token fixture in the ORIGINAL schema, never an auth route or production
    // credential bypass. Both verifiers must interpret its lifetime identically.
    db.prepare("INSERT INTO demo_oauth_tokens VALUES(?,?,?,?,?)").run(
        resource.href,
        createHash("sha256").update(token).digest(),
        "access",
        "own-client",
        1800000030
    );
    assert.equal((await provider.verifyAccessToken(token)).expiresAt, 1800000030);
    assert.equal(resourceClientActive(db, resource.href, "own-client"), true);
    assert.equal(resourceClientActive(db, "https://foreign.example/mcp", "own-client"), false);
    assert.equal(resourceClientActive(db, resource.href, "other-client"), false);
    t.mock.timers.tick(31000);
    await assert.rejects(provider.verifyAccessToken(token));
    assert.equal(resourceClientActive(db, resource.href, "own-client"), false);
    t.mock.timers.setTime(1800000000000);
    db.prepare("DELETE FROM demo_oauth_tokens").run();
    assert.equal(resourceClientActive(db, resource.href, "own-client"), false);
});
