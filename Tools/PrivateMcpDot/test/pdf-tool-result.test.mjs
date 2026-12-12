import assert from "node:assert/strict";
import { test } from "node:test";
import { pdfToolResult } from "../pdf-tool-result.mjs";

test("PDF broker preserves native visual content and original extraction errors", () => {
    const image = { type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" };
    const metadata = { processing: "unkernel", mode: "visual", pages: 2, recovered: true };
    const reply = { result: { structuredContent: metadata, content: [image, image] } };
    const decoded = pdfToolResult(reply, "read_whatsapp_pdf", { mode: "visual" });
    assert.deepEqual(decoded.page_images, [image.data, image.data]);
    assert.equal(decoded.recovered, true);
    assert.equal(reply.result.structuredContent.page_images, undefined);
    assert.deepEqual(pdfToolResult(reply, "other_tool", { mode: "visual" }), metadata);
    assert.match(
        pdfToolResult({ result: { structuredContent: metadata, content: [] } }, "read_whatsapp_pdf", { mode: "visual" })
            .error,
        /visuales/
    );
    assert.match(
        pdfToolResult({ result: { structuredContent: metadata, content: Array(7).fill(image) } }, "read_whatsapp_pdf", {
            mode: "visual",
        }).error,
        /visuales/
    );
    assert.match(
        pdfToolResult(
            { result: { structuredContent: metadata, content: [{ ...image, mimeType: "text/html" }] } },
            "read_whatsapp_pdf",
            { mode: "visual" }
        ).error,
        /visuales/
    );
    assert.deepEqual(
        pdfToolResult(
            { result: { isError: true, structuredContent: { error: "password required" } } },
            "read_whatsapp_pdf",
            { mode: "visual" }
        ),
        { error: "password required" }
    );
});
