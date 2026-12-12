import assert from "node:assert/strict";
import test from "node:test";
import { fitEventEnvelope } from "../event-envelope.mjs";

test("the real nested UTF-8 body fits the protocol without changing scope or falsely claiming complete text", () => {
    for (const text of ["é🙂".repeat(20000), '\n\\"'.repeat(20000), "x".repeat(5000)]) {
        const scope = {
            source: "whatsapp",
            tipo: "subscribed_message",
            containerId: "work",
            chat_id: "chat_" + "a".repeat(36),
        };
        const event = {
            eventId: "fixture",
            timestamp: new Date(0).toISOString(),
            name: "demo.message.created",
            cursor: null,
            data: { topic: "fixture", text: JSON.stringify({ ...scope, texto: text, truncated: false }) },
        };
        const bounded = fitEventEnvelope(event);
        assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 262144);
        const payload = JSON.parse(bounded.data.text);
        for (const [key, value] of Object.entries(scope)) assert.equal(payload[key], value);
        assert.equal(bounded.eventId, event.eventId);
        assert.ok(text.startsWith(payload.texto));
        if (payload.texto !== text) assert.equal(payload.truncated, true);
        assert.equal(/[\uD800-\uDBFF]$/u.test(payload.texto), false);
        if (Buffer.byteLength(JSON.stringify(event)) <= 262144) assert.equal(bounded, event);
    }
    assert.equal(fitEventEnvelope({ data: { text: "x".repeat(300000) } }), null);
});
