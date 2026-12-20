import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Router, urlencoded } from "express";
import type { Response } from "express";
import { profilePattern } from "./dot-whatsapp-profiles.mjs";

const route = "/ladybird/document-approval/:id";
const idPattern = /^[A-Za-z0-9_-]{43}$/;
const downloadPath = "/ladybird/archive-download/";
const prepareDownload =
    "const t=location.hash.slice(1);if(/^[A-Za-z0-9_-]{43}$/.test(t)){document.querySelector('input').value=t;document.querySelector('button').disabled=false;}history.replaceState(null,'',location.pathname);";
const downloadScriptHash = createHash("sha256").update(prepareDownload).digest("base64");
const operationLabels = {
    read_pdf: "Leer PDF de WhatsApp",
    save_archive: "Guardar adjunto en el archivo privado",
    read_archive: "Leer contenido guardado",
    download_archive: "Descargar el original archivado",
} as const;
type Operation = keyof typeof operationLabels;
type Approval = { container_id: string; chat: string; filename: string; approved: boolean; operation: Operation };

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

export function documentApprovalRouter(
    origin: string,
    verify: (code: unknown) => string,
    onApproved: () => Promise<void> = async () => {}
) {
    const router = Router();

    function gatewayCredential() {
        const credentials = process.env.CREDENTIALS_DIRECTORY;
        if (!credentials) throw new Error("Missing credential directory");
        const token = readFileSync(join(credentials, "ladybird-document-approval"), "ascii").trim();
        if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid approval credential");
        return token;
    }

    async function gateway(id: string, action: "lookup" | "approve"): Promise<Approval | undefined> {
        const token = gatewayCredential();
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
            typeof row.container_id !== "string" ||
            !profilePattern.test(row.container_id) ||
            typeof row.chat !== "string" ||
            typeof row.filename !== "string" ||
            typeof row.approved !== "boolean" ||
            typeof row.operation !== "string" ||
            !Object.hasOwn(operationLabels, row.operation)
        ) {
            throw new Error("Invalid approval response");
        }
        return row;
    }

    function page(res: Response, id: string, row?: Approval, status = 200, notice = "") {
        const description = row
            ? "<p>Perfil <strong><bdi>" +
              escape(row.container_id) +
              "</bdi></strong></p><p>Chat <strong><bdi>" +
              escape(row.chat) +
              "</bdi></strong></p>" +
              "<p>Adjunto <strong><bdi>" +
              escape(row.filename) +
              "</bdi></strong></p><p>Operación <strong>" +
              operationLabels[row.operation] +
              "</strong></p>"
            : "";
        const form =
            row && !row.approved
                ? "<p>Esta aprobación se puede usar una sola vez.</p>" +
                  (row.operation === "read_pdf" || row.operation === "save_archive"
                      ? "<p>Abrir el chat puede marcarlo como leído.</p>"
                      : "") +
                  '<form method="post" action="/ladybird/document-approval/' +
                  id +
                  '">' +
                  '<label>Código de Google Authenticator <input name="otp" type="text" inputmode="numeric" ' +
                  'autocomplete="one-time-code" maxlength="12" required></label> ' +
                  '<button type="submit">Autorizar</button></form>'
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
                    "<title>Autorizar operación</title><h1>Autorizar operación</h1>" +
                    description +
                    (notice ? '<p role="status">' + notice + "</p>" : "") +
                    (row?.approved
                        ? "<p>Operación autorizada. Si la solicitaste desde Dot, recibirá un evento para continuar. Para otras solicitudes, vuelve al chat del agente.</p>"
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
            await onApproved();
            return page(res, id, approved);
        } catch {
            return page(res, "", undefined, 503, "La aprobación no está disponible en este momento.");
        }
    });
    router.get(downloadPath, (req, res) => {
        if (!req.secure) {
            res.sendStatus(404);
            return;
        }
        res.set({
            "Cache-Control": "no-store",
            "Referrer-Policy": "same-origin",
            "Content-Security-Policy":
                "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; script-src 'sha256-" +
                downloadScriptHash +
                "'",
        })
            .type("html")
            .send(
                '<!doctype html><html lang="es"><meta charset="utf-8">' +
                    "<title>Descargar adjunto privado</title><h1>Descargar adjunto privado</h1>" +
                    '<form method="post"><input name="ticket" type="hidden"><button disabled>Descargar</button></form>' +
                    "<script>" +
                    prepareDownload +
                    "</script></html>"
            );
    });

    router.post(downloadPath, urlencoded({ extended: false, limit: "1kb" }), async (req, res) => {
        res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        const ticket = req.body?.ticket;
        if (!req.secure || req.get("Origin") !== origin || typeof ticket !== "string" || !idPattern.test(ticket)) {
            res.status(403).type("text").send("El enlace de descarga no es válido.");
            return;
        }
        try {
            const response = await fetch("http://127.0.0.1:7331/internal/archive-download", {
                method: "POST",
                headers: { Authorization: "Bearer " + gatewayCredential(), "Content-Type": "application/json" },
                body: JSON.stringify({ ticket }),
                redirect: "error",
                signal: AbortSignal.timeout(15_000),
            });
            if (response.status === 410) {
                res.status(410).type("text").send("El enlace venció o ya se usó.");
                return;
            }
            const encoded = response.headers.get("X-Ladybird-Archive-Filename");
            const length = Number(response.headers.get("Content-Length"));
            if (!response.ok || !encoded || !Number.isInteger(length) || length < 1 || length > 8 * 1024 * 1024) {
                throw new Error("Archive download unavailable");
            }
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length !== length) throw new Error("Incomplete archived attachment");
            res.attachment(Buffer.from(encoded, "base64").toString("utf8"))
                .type("application/octet-stream")
                .send(bytes);
        } catch {
            res.status(503).type("text").send("No se pudo recuperar el adjunto privado.");
        }
    });
    return router;
}
