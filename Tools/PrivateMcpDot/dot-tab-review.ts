import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export function registerTabReview(mcp, accountFromAuth) {
    mcp.registerTool("open_tab_review", {
        description: "Entrega la revisión HTTPS privada y temporal de una sola pestaña que el agente ya preparó. Conserva la interfaz interactiva existente y el permiso del perfil y la página.",
        inputSchema: {
            container_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
            tab_id: z.number().int().nonnegative(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, async (args, ctx) => {
        if (!ctx.authInfo || !accountFromAuth(ctx.authInfo)) {
            return { isError: true, content: [{ type: "text", text: "Se requiere la cuenta autorizada." }] };
        }
        const token = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, "ladybird-document-approval"), "ascii").trim();
        const response = await fetch("http://127.0.0.1:7331/internal/linkedin-publication", {
            method: "POST",
            headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
            body: JSON.stringify({ action: "open_tab_review", ...args }),
            signal: AbortSignal.timeout(20_000),
        });
        const result = await response.json();
        return { ...(result.error && { isError: true }), content: [{ type: "text", text: JSON.stringify(result) }] };
    });
}
