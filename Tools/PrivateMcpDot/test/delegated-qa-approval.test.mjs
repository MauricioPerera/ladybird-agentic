// Guidance contract and actual initialize response; this does not prove model compliance or a UI click.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createConnector } from "../server.ts";

function checkQaConsent(instructions) {
    assert.match(instructions, /verified isolated QA fixture/i);
    assert.match(instructions, /explicit, per-operation authorization/i);
    assert.match(instructions, /one visible Approve click/i);
    assert.match(instructions, /do not refuse preparation solely/i);
    assert.match(instructions, /QA consent does not transfer to production/i);
    assert.match(instructions, /existing A2F session/i);
    assert.match(instructions, /Never fabricate human credentials/i);
    assert.doesNotMatch(instructions, /callbacks, approve automatically,/);
}

test("initialize exposes specific delegated QA consent while retaining production boundaries", async () => {
    const db = new DatabaseSync(":memory:");
    const origin = new URL("https://fixture.invalid");
    const server = createServer(createConnector(db, origin, randomBytes(32).toString("base64url")));
    const token = randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO demo_oauth_tokens VALUES(?,?,?,?,?)").run(
        new URL("/mcp", origin).href,
        createHash("sha256").update(token).digest(),
        "access",
        "qa-fixture-client",
        Math.floor(Date.now() / 1000) + 120
    );
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
            method: "POST",
            headers: {
                Authorization: "Bearer " + token,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "fixture", version: "1" },
                },
            }),
        });
        assert.equal(response.status, 200);
        const raw = await response.text();
        const message = JSON.parse(
            response.headers.get("Content-Type").startsWith("text/event-stream")
                ? raw
                      .split("\n")
                      .find(line => line.startsWith("data: "))
                      .slice(6)
                : raw
        );
        checkQaConsent(message.result.instructions);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        db.close();
    }
});

test("the native skill and contract distinguish a delegated QA click from production consent", () => {
    for (const path of ["../native-skills/ladybird-connector-guide/SKILL.md", "../NATIVE-APPROVAL.md"]) {
        const text = readFileSync(new URL(path, import.meta.url), "utf8");
        assert.match(text, /QA aislada verificada/);
        assert.match(text, /autorización explícita para esa operación/);
        assert.match(text, /clic delegado/);
        assert.match(text, /no se traslada a producción/);
        assert.match(text, /sesión A2F existente/);
        assert.match(text, /No fabriques credenciales humanas/);
    }
});
