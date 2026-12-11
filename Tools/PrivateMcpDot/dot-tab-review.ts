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
                "Entrega la revisión HTTPS privada y temporal de una sola pestaña que el agente ya preparó. Conserva los permisos. Para aprobar la próxima herramienta usa approvalFor con sus argumentos como datos: registra event, ofrece el enlace al recibir native_review_available y ejecuta exactamente esa herramienta una vez tras native_review_ready. nativeSurface=vault abre la UI nativa de credenciales limitada al perfil y origen elegidos; sus secretos sólo se introducen allí. nativeSurface=notifications muestra la solicitud de permiso de notificaciones que YA esté pendiente en esa pestaña. Estos dos modos no ejecutan ni repiten ninguna herramienta después de ready. No combines nativeSurface y approvalFor. No pidas IDs, callbacks, contraseñas ni códigos al usuario.",
            inputSchema: {
                container_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
                tab_id: z.number().int().nonnegative(),
                nativeSurface: z
                    .enum(["notifications", "vault"])
                    .describe(
                        "UI nativa actual. Registra el descriptor, presenta available y espera ready. native_review_closed informa cierre/vencimiento; no es éxito de una herramienta. Al cerrar Vault consulta sus metadatos con list_credentials, sin sondear ni pedir secretos."
                    )
                    .optional(),
                approvalFor: z
                    .object({
                        name: z.enum([
                            "fill_credential",
                            "login_with_credential",
                            "upload_file",
                            "call_page_tool",
                            "install_unpacked_extension",
                            "set_extension_enabled",
                        ]),
                        arguments: z.record(z.string(), z.unknown()),
                        kind: z
                            .enum([
                                "fill_credential",
                                "login_with_credential",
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
            if (args.nativeSurface && args.approvalFor)
                return {
                    isError: true,
                    content: [{ type: "text", text: "Choose one native surface or one next tool approval." }],
                };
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
                        ...((args.approvalFor || args.nativeSurface) && {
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
