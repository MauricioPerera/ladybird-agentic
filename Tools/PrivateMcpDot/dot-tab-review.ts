import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { authenticatedReviewClient } from "./native-review-dispatch.mjs";
import { readReviewResponse, reviewFailure } from "./review-http.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export function registerTabReview(mcp: McpServer, accountFromAuth: (auth: AuthInfo) => string | undefined) {
    mcp.registerTool(
        "open_tab_review",
        {
            description:
                "Entrega la revisión HTTPS privada y temporal de una sola pestaña que el agente ya preparó. Conserva la interfaz interactiva existente y el permiso del perfil y la página. Para un diálogo nativo usa approvalFor con la próxima herramienta y sus argumentos como datos e intent. Registra el descriptor event devuelto; espera native_review_available para ofrecer el enlace al usuario, y native_review_ready antes de ejecutar exactamente la herramienta indicada. Nunca solicites IDs, callbacks ni códigos al usuario.",
            inputSchema: {
                container_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
                tab_id: z.number().int().nonnegative(),
                approvalFor: z
                    .object({
                        name: z.enum([
                            "upload_file",
                            "call_page_tool",
                            "install_unpacked_extension",
                            "set_extension_enabled",
                        ]),
                        arguments: z.record(z.string(), z.unknown()),
                        kind: z
                            .enum([
                                "upload_file",
                                "call_page_tool",
                                "egress_call_page_tool",
                                "install_extension",
                                "enable_extension",
                            ])
                            .optional(),
                    })
                    .optional(),
                intent: z.string().min(1).max(500).optional(),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async (args, ctx) => {
            if (!ctx.authInfo || !accountFromAuth(ctx.authInfo)) {
                return { isError: true, content: [{ type: "text", text: "Se requiere la cuenta autorizada." }] };
            }
            let token;
            try {
                const credentials = process.env.CREDENTIALS_DIRECTORY;
                if (!credentials) throw new Error();
                token = readFileSync(join(credentials, "ladybird-document-approval"), "ascii").trim();
                if (!token) throw new Error();
            } catch {
                return {
                    isError: true,
                    content: [{ type: "text", text: JSON.stringify(reviewFailure("REVIEW_CONFIGURATION_REQUIRED")) }],
                };
            }
            let result;
            try {
                const response = await fetch("http://127.0.0.1:7331/internal/tab-review", {
                    method: "POST",
                    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
                    body: JSON.stringify({
                        action: "open_tab_review",
                        ...args,
                        ...(args.approvalFor && {
                            client_key: authenticatedReviewClient(accountFromAuth(ctx.authInfo), ctx.authInfo),
                        }),
                    }),
                    signal: AbortSignal.timeout(20_000),
                });
                result = await readReviewResponse(response);
            } catch {
                result = reviewFailure("REVIEW_UPSTREAM_UNAVAILABLE");
            }
            return {
                ...(result.error && { isError: true }),
                content: [{ type: "text", text: JSON.stringify(result) }],
            };
        }
    );
}
