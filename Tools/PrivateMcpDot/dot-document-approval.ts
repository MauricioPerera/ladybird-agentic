import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Router, urlencoded } from "express";
import type { Response } from "express";

const route = "/ladybird/document-approval/:id";
const idPattern = /^[A-Za-z0-9_-]{43}$/;
type Approval = { chat: string; filename: string; approved: boolean };

const escape = (value: string) =>
    value.replace(
        /[&<>"']/g,
        c =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            })[c]!
    );

export function documentApprovalRouter(origin: string, verify: (code: unknown) => string) {
    const router = Router();

    async function gateway(id: string, action: "lookup" | "approve"): Promise<Approval | undefined> {
        const token = readFileSync(
            join(process.env.CREDENTIALS_DIRECTORY ?? "", "ladybird-document-approval"),
            "ascii"
        ).trim();
        if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid approval credential");
        const response = await fetch("http://127.0.0.1:7331/internal/document-approval", {
            method: "POST",
            headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
            body: JSON.stringify({ id, action }),
            signal: AbortSignal.timeout(2500),
        });
        if (response.status === 410) return undefined;
        if (!response.ok) throw new Error("Approval gateway unavailable");
        const row = await response.json();
        if (
            row.container_id !== "personal" ||
            typeof row.chat !== "string" ||
            typeof row.filename !== "string" ||
            typeof row.approved !== "boolean"
        ) {
            throw new Error("Invalid approval response");
        }
        return row;
    }

    function page(res: Response, id: string, row?: Approval, status = 200, notice = "") {
        const description = row
            ? "<p>Chat <strong><bdi>" +
              escape(row.chat) +
              "</bdi></strong></p>" +
              "<p>PDF <strong><bdi>" +
              escape(row.filename) +
              "</bdi></strong></p>"
            : "";
        const form =
            row && !row.approved
                ? "<p>Esta aprobación permite una sola lectura. Abrir el chat puede marcarlo como leído.</p>" +
                  '<form method="post" action="/ladybird/document-approval/' +
                  id +
                  '">' +
                  '<label>Código de Google Authenticator <input name="otp" type="text" inputmode="numeric" ' +
                  'autocomplete="one-time-code" maxlength="12" required></label> ' +
                  '<button type="submit">Autorizar lectura</button></form>'
                : "";
        res.set({
            "Cache-Control": "no-store",
            "Content-Security-Policy":
                "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
            "Referrer-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
        })
            .status(status)
            .type("html")
            .send(
                '<!doctype html><html lang="es"><meta charset="utf-8">' +
                    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                    "<title>Autorizar lectura en Personal</title><h1>Autorizar lectura en Personal</h1>" +
                    description +
                    (notice ? '<p role="status">' + notice + "</p>" : "") +
                    (row?.approved
                        ? "<p>Lectura autorizada. Si la solicitaste desde Dot, recibirá un evento para retomar la lectura. Para otras solicitudes, vuelve al chat del agente.</p>"
                        : "") +
                    form +
                    "</html>"
            );
    }

    router.all(route, urlencoded({ extended: false, limit: "1kb" }), async (req, res) => {
        const id = req.params.id;
        if (
            typeof id !== "string" ||
            !idPattern.test(id) ||
            !req.secure ||
            !["GET", "HEAD", "POST"].includes(req.method)
        ) {
            return page(res, "", undefined, 404, "Solicitud no disponible.");
        }
        if (req.method === "POST" && req.get("Origin") !== origin) {
            return page(res, "", undefined, 403, "Abre el enlace de aprobación desde el chat.");
        }
        try {
            const row = await gateway(id, "lookup");
            if (!row)
                return page(
                    res,
                    "",
                    undefined,
                    410,
                    "Solicitud vencida o utilizada. Pide una nueva lectura en el chat."
                );
            if (req.method !== "POST" || row.approved) return page(res, id, row);
            const result = verify(req.body?.otp);
            if (result !== "accepted") {
                const notice =
                    result === "locked"
                        ? "Demasiados intentos. Espera unos minutos."
                        : result === "inactive"
                          ? "Primero vincula Google Authenticator con el conector de Dot."
                          : "Código incorrecto, vencido o utilizado. Prueba el siguiente código de la app.";
                return page(res, id, row, result === "locked" ? 429 : 403, notice);
            }
            const approved = await gateway(id, "approve");
            if (!approved)
                return page(res, "", undefined, 410, "Solicitud vencida. Pide una nueva lectura en el chat.");
            return page(res, id, approved);
        } catch {
            return page(res, "", undefined, 503, "La aprobación no está disponible en este momento.");
        }
    });
    return router;
}
