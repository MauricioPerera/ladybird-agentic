import { createHash } from "node:crypto";
import { Router, urlencoded } from "express";
import type { Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import { permissionModes, permissionScope } from "./browser-permissions.mjs";

type Store = {
    current: (profile: string, url: string) => Record<string, unknown>;
    request: (profile: string, url: string, path?: string) => Record<string, unknown>;
    lookup: (id: string) => Record<string, unknown> | undefined;
    save: (id: string, choices: Record<string, unknown>, verification: string) => Record<string, unknown>;
};
const labels: Record<string, string> = {
    read_only: "Navegación y lectura",
    approval: "Preparar texto y revisar antes de enviar",
    full: "Acceso completo al sitio web",
    blocked: "Bloquear al agente en esta página",
};
const escape = (value: unknown) =>
    String(value).replace(
        /[&<>"']/g,
        char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!
    );
const css =
    "body{font:1rem system-ui;max-width:48rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:1rem 0}small{display:block}input,button{font:inherit}fieldset{margin:1rem 0}";
const hash = createHash("sha256").update(css).digest("base64");

export function browserPermissionsRouter(
    origin: string,
    store: Store,
    verify: (code: unknown) => string,
    afterCommit?: () => Promise<{ invalidated: boolean; pending?: boolean }>
) {
    const router = Router();
    function page(res: Response, id: string, row?: Record<string, unknown>, status = 200, notice = "", saved = false) {
        const content = row
            ? `<p>Perfil <strong>${escape(row.container_id)}</strong></p>` +
              `<p>Página <strong>${escape(row.origin)}${escape(row.path)}</strong></p>` +
              `<p>Permiso vigente: <strong>${escape(labels[String(row.mode)])}</strong></p>`
            : "";
        const checkbox = (name: string, label: string) =>
            `<label><input type="checkbox" name="${name}" value="on"${row?.[name] || row?.["requested_" + name] ? " checked" : ""}> ${label}</label>`;
        const form =
            row && !saved
                ? `<form method="post" action="/ladybird/permissions/${id}"><fieldset><legend>Qué puede hacer el agente</legend>` +
                  permissionModes
                      .map(
                          mode =>
                              `<label><input type="radio" name="mode" value="${mode}" required${row.mode === mode ? " checked" : ""}> ${escape(labels[mode])}</label>`
                      )
                      .join("") +
                  "<small>El acceso completo permite interacción, envíos y JavaScript. Incluye acceso a archivos y sus herramientas de lectura y archivo. La preparación protegida está disponible en el editor de LinkedIn y el chat propio de WhatsApp: bloquea envíos y scripts arbitrarios; el usuario termina desde la vista en vivo. En otras páginas, la escritura del agente requiere acceso completo.</small></fieldset>" +
                  checkbox(
                      "documents",
                      "Autorizar documentos y archivo también en lectura o preparación, sin código por cada archivo"
                  ) +
                  checkbox("events", "Autorizar la observación y entrega automática de eventos de esta página") +
                  "<fieldset><legend>Administración del navegador</legend>" +
                  checkbox(
                      "administration",
                      "Delegar administración global de contenedores, Flows, skills y extensiones, dentro de los controles nativos del navegador"
                  ) +
                  "</fieldset>" +
                  '<label>Código de Google Authenticator <input name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required></label><button type="submit">Guardar permisos</button></form>'
                : "";
        // A native form POST needs its same-origin Origin header for CSRF
        // validation. no-referrer turns that Origin into "null" in browsers.
        // same-origin keeps the private URL out of cross-origin requests.
        return res
            .status(status)
            .set({
                "Cache-Control": "no-store",
                "Referrer-Policy": "same-origin",
                "X-Content-Type-Options": "nosniff",
                "X-Robots-Tag": "noindex, nofollow, noarchive",
                "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${hash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
            })
            .type("html")
            .send(
                '<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
                    `<title>Permisos de Ladybird</title><style>${css}</style><main><h1>Permisos de Ladybird</h1>${content}<p role="status">${escape(notice)}</p>${form}</main></html>`
            );
    }
    router.all("/ladybird/permissions/:id", urlencoded({ extended: false, limit: "2kb" }), async (req, res) => {
        const id = req.params.id;
        if (
            !req.secure ||
            typeof id !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(id) ||
            !["GET", "HEAD", "POST"].includes(req.method)
        )
            return page(res, "", undefined, 404, "Enlace no disponible.");
        if (req.method === "POST" && req.get("Origin") !== origin)
            return page(res, "", undefined, 403, "Abre el formulario desde el enlace privado.");
        try {
            const row = store.lookup(id);
            if (!row)
                return page(res, "", undefined, 410, "El enlace venció o ya fue utilizado. Pide otro desde el MCP.");
            if (req.method !== "POST") return page(res, id, row);
            if (
                !permissionModes.includes(req.body?.mode) ||
                Object.keys(req.body).some(
                    key => !["otp", "mode", "documents", "events", "administration"].includes(key)
                ) ||
                ["documents", "events", "administration"].some(
                    key => req.body[key] !== undefined && req.body[key] !== "on"
                )
            )
                return page(res, id, row, 400, "Selecciona permisos válidos.");
            const result = verify(req.body?.otp);
            if (result !== "accepted")
                return page(
                    res,
                    id,
                    row,
                    result === "locked" ? 429 : 403,
                    result === "locked"
                        ? "Demasiados intentos. Espera unos minutos."
                        : "Código incorrecto, vencido o utilizado. Usa el siguiente código de la app."
                );
            const saved = store.save(
                id,
                {
                    mode: req.body.mode,
                    documents: req.body.documents === "on",
                    events: req.body.events === "on",
                    administration: req.body.administration === "on",
                },
                result
            );
            let notification;
            try {
                notification = await afterCommit?.();
            } catch {
                notification = { invalidated: false, pending: true };
            }
            const pending = afterCommit && notification?.invalidated !== true;
            return page(
                res,
                id,
                saved,
                200,
                pending
                    ? "Permisos guardados. La invalidación del visor sigue pendiente; no repitas el código. Los controles finales conservan el permiso actual."
                    : "Permisos guardados. Las acciones autorizadas no necesitan otro código.",
                true
            );
        } catch (error) {
            const failure = error as Error & { status?: number };
            return page(
                res,
                "",
                undefined,
                failure.status ?? 503,
                failure.status && failure.status < 500
                    ? failure.message
                    : "No se pudieron confirmar los permisos. Consulta el estado antes de repetir el cambio."
            );
        }
    });
    return router;
}

export function registerBrowserPermissions(
    mcp: McpServer,
    owner: (auth: AuthInfo) => string | undefined,
    store: Store
) {
    mcp.registerTool(
        "manage_browser_permissions",
        {
            description:
                "Consulta los permisos efectivos de Ladybird para un perfil y página. Cuando el usuario pida cambiarlos, usa settingsLink=true y entrégale el enlace privado para que elija y confirme con Google Authenticator. No solicites ni leas códigos. Las webs nuevas permiten navegación y lectura. No cambia permisos mediante MCP.",
            inputSchema: {
                containerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
                url: z.string().url(),
                pagePath: z.string().optional(),
                settingsLink: z.boolean().optional(),
            },
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        },
        (args, ctx) => {
            if (!ctx.authInfo || !owner(ctx.authInfo))
                return { isError: true, content: [{ type: "text", text: "Se requiere la cuenta autorizada." }] };
            try {
                permissionScope(args.containerId, args.url, args.pagePath ?? "/");
                const result = args.settingsLink
                    ? store.request(args.containerId, args.url, args.pagePath)
                    : store.current(args.containerId, args.url);
                return { content: [{ type: "text", text: JSON.stringify(result) }] };
            } catch (error) {
                return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
            }
        }
    );
}
