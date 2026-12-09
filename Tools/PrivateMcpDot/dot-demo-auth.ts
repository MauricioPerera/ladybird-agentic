import { notifyNativePolicyCommitted } from "./native-review-dispatch.mjs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createBrowserPermissions } from "./browser-permissions.mjs";
import { browserPermissionsRouter } from "./browser-permissions-router.ts";
import { Router, urlencoded } from "express";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
    InvalidClientMetadataError,
    InvalidGrantError,
    InvalidRequestError,
    InvalidScopeError,
    InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { authenticatorQr, authenticatorSetupKey, createTotpGate } from "./dot-totp-auth.mjs";
import { documentApprovalRouter } from "./dot-document-approval.ts";
import { requestDirectory } from "./dot-whatsapp-tools.ts";
import { createHumanSessions } from "./human-session-auth.mjs";

export const demoScope = "mcp:demo";
export const demoAccount = "demo-user";
const pendingSeconds = 300;
const enrollmentSeconds = 600;
const accessSeconds = 3600;
const refreshSeconds = 86400;

type Grant = { clientId: string; expiresAt: number };
type Authorization = Grant & AuthorizationParams & { reference: string; setupSecret?: Buffer };

const now = () => Math.floor(Date.now() / 1000);
const randomCredential = () => randomBytes(32).toString("base64url");
const tokenHash = (token: string) => createHash("sha256").update(token).digest();

function validEntry<T extends Grant>(entries: Map<string, T>, id: string) {
    const entry = entries.get(id);
    if (entry && entry.expiresAt > now()) return entry;
    entries.delete(id);
}

function pruneExpired(entries: Map<string, Grant>) {
    for (const [key, entry] of entries) {
        if (entry.expiresAt <= now()) entries.delete(key);
    }
}

function isChatGptRedirect(uri: string) {
    return /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,200})$/.test(
        uri
    );
}

export function createDemoAuth(db: DatabaseSync, resource: URL, password: string, accountId = demoAccount) {
    db.exec(`CREATE TABLE IF NOT EXISTS demo_oauth_clients (
    id TEXT NOT NULL, resource TEXT NOT NULL, metadata TEXT NOT NULL,
    PRIMARY KEY (id, resource)
  );
  CREATE TABLE IF NOT EXISTS demo_oauth_tokens (
    resource TEXT NOT NULL,
    token_hash BLOB NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    client_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (resource, token_hash)
  );
  CREATE INDEX IF NOT EXISTS demo_oauth_tokens_expiry ON demo_oauth_tokens (resource, expires_at)`);
    const insertClient = db.prepare("INSERT INTO demo_oauth_clients VALUES (?, ?, ?)");
    const findClient = db.prepare("SELECT metadata FROM demo_oauth_clients WHERE id = ? AND resource = ?");
    const insertToken = db.prepare("INSERT INTO demo_oauth_tokens VALUES (?, ?, ?, ?, ?)");
    const findAccess = db.prepare(`
    SELECT client_id, expires_at FROM demo_oauth_tokens
    WHERE resource = ? AND token_hash = ? AND kind = 'access' AND expires_at > ?
  `);
    const consumeRefresh = db.prepare(`
    DELETE FROM demo_oauth_tokens
    WHERE resource = ? AND token_hash = ? AND kind = 'refresh' AND client_id = ? AND expires_at > ?
  `);
    const removeToken = db.prepare(
        "DELETE FROM demo_oauth_tokens WHERE resource = ? AND token_hash = ? AND client_id = ?"
    );
    const removeExpired = db.prepare("DELETE FROM demo_oauth_tokens WHERE resource = ? AND expires_at <= ?");
    const pending = new Map<string, Authorization>();
    const codes = new Map<string, Authorization>();
    const identityDb = process.env.LADYBIRD_IDENTITY_DB ? new DatabaseSync(process.env.LADYBIRD_IDENTITY_DB) : db;
    const authenticator = createTotpGate(identityDb, password, resource.origin, now);
    const humanSessions = createHumanSessions(db, resource.origin, accountId, (otp: string) =>
        authenticator.verify(otp)
    );
    const permissions = process.env.LADYBIRD_PERMISSIONS_FILE
        ? createBrowserPermissions(identityDb, {
              path: process.env.LADYBIRD_PERMISSIONS_FILE,
              origin: resource.origin,
              owner: accountId,
          })
        : undefined;

    function consentPage(res: Response, id: string, grant: Authorization, status = 200, notice = "") {
        const registered = authenticator.enrolled();
        const setupSecret = !registered && authenticator.isApproved(grant.reference) ? grant.setupSecret : undefined;
        const body =
            registered || setupSecret
                ? '<form method="post" action="/demo/consent">' +
                  '<input type="hidden" name="id" value="' +
                  id +
                  '">' +
                  "<label>Código de seis dígitos de Google Authenticator " +
                  '<input name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required></label>' +
                  '<button type="submit">' +
                  (setupSecret ? "Activar y vincular Dot" : "Vincular Dot") +
                  "</button></form>"
                : "<p>Esta es la primera vinculación. El administrador debe aprobar esta solicitud antes de mostrar el QR.</p>" +
                  "<p>Referencia de alta: <strong>" +
                  grant.reference +
                  "</strong></p>" +
                  '<form method="post" action="/demo/totp/setup"><input type="hidden" name="id" value="' +
                  id +
                  '"><button type="submit">Mostrar QR de Google Authenticator</button></form>';
        res.set({
            "Cache-Control": "no-store",
            "Content-Security-Policy":
                "default-src 'none'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'",
            "Referrer-Policy": "same-origin",
        })
            .status(status)
            .type("html")
            .send(
                '<!doctype html><html lang="es"><meta charset="utf-8">' +
                    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                    "<title>Vincular Dot</title><h1>Vincular Dot</h1>" +
                    (notice ? '<p role="status">' + notice + "</p>" : "") +
                    (setupSecret
                        ? "<p>Escanea este QR con Google Authenticator. Busca la cuenta <strong>Private MCP</strong> de <strong>Ladybird</strong>.</p>" +
                          authenticatorQr(setupSecret) +
                          "<details><summary>Introducir la clave manualmente</summary>" +
                          "<p>En Google Authenticator, pulsa + y elige Introducir una clave de configuración.</p>" +
                          "<p>Nombre de la cuenta: <strong>Dot en la VPS</strong>. Tipo: <strong>Basada en tiempo</strong>.</p>" +
                          '<label>Clave de configuración <input type="text" readonly size="34" spellcheck="false" value="' +
                          authenticatorSetupKey(setupSecret) +
                          '"></label></details>'
                        : "") +
                    body +
                    "</html>"
            );
    }

    function issueTokens(clientId: string, previousRefresh?: string) {
        const accessToken = randomCredential();
        const refreshToken = randomCredential();
        db.exec("BEGIN IMMEDIATE");
        try {
            const issuedAt = now();
            if (
                previousRefresh !== undefined &&
                !consumeRefresh.run(resource.href, tokenHash(previousRefresh), clientId, issuedAt).changes
            ) {
                throw new InvalidGrantError("Token de renovación o recurso inválido.");
            }
            removeExpired.run(resource.href, issuedAt);
            insertToken.run(resource.href, tokenHash(accessToken), "access", clientId, issuedAt + accessSeconds);
            insertToken.run(resource.href, tokenHash(refreshToken), "refresh", clientId, issuedAt + refreshSeconds);
            db.exec("COMMIT");
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
        return {
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: accessSeconds,
            refresh_token: refreshToken,
            scope: demoScope,
        };
    }

    const provider: OAuthServerProvider = {
        clientsStore: {
            getClient(clientId) {
                const row = findClient.get(clientId, resource.href);
                return row ? (JSON.parse(String(row.metadata)) as OAuthClientInformationFull) : undefined;
            },
            registerClient(client) {
                if (!client.redirect_uris.length || !client.redirect_uris.every(isChatGptRedirect)) {
                    throw new InvalidClientMetadataError("Se requiere una URI de redirección de ChatGPT.");
                }
                const authMethod = client.token_endpoint_auth_method ?? "client_secret_post";
                if (authMethod !== "none" && authMethod !== "client_secret_post") {
                    throw new InvalidClientMetadataError("Método de autenticación de cliente no compatible.");
                }
                const stored = {
                    ...client,
                    client_id: randomCredential(),
                    client_id_issued_at: now(),
                    token_endpoint_auth_method: authMethod,
                };
                insertClient.run(stored.client_id, resource.href, JSON.stringify(stored));
                return stored;
            },
        },
        async authorize(client, params, res) {
            if (params.resource?.href !== resource.href || !/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) {
                throw new InvalidRequestError("Se requiere el recurso MCP y un desafío PKCE S256 válido.");
            }
            if (params.scopes?.some(scope => scope !== demoScope)) {
                throw new InvalidScopeError("El alcance disponible es mcp:demo.");
            }
            pruneExpired(pending);
            if (pending.size >= 512) throw new InvalidRequestError("Demasiadas solicitudes de vinculación pendientes.");
            const id = randomCredential();
            const grant = {
                ...params,
                clientId: client.client_id,
                expiresAt: now() + (authenticator.enrolled() ? pendingSeconds : enrollmentSeconds),
                reference: randomBytes(8).toString("hex"),
            };
            pending.set(id, grant);
            consentPage(res, id, grant);
        },
        async challengeForAuthorizationCode(client, code) {
            const grant = validEntry(codes, code);
            if (grant?.clientId !== client.client_id) throw new InvalidGrantError("Código inválido o vencido.");
            return grant.codeChallenge;
        },
        async exchangeAuthorizationCode(client, code, _verifier, redirect, audience) {
            const grant = validEntry(codes, code);
            if (
                grant?.clientId !== client.client_id ||
                grant.redirectUri !== redirect ||
                audience?.href !== resource.href
            ) {
                throw new InvalidGrantError("Código, redirección o recurso inválido.");
            }
            const tokens = issueTokens(client.client_id);
            codes.delete(code);
            return tokens;
        },
        async exchangeRefreshToken(client, token, scopes, audience) {
            if (audience && audience.href !== resource.href) {
                throw new InvalidGrantError("Token de renovación o recurso inválido.");
            }
            if (scopes?.some(scope => scope !== demoScope)) throw new InvalidScopeError("Alcance inválido.");
            return issueTokens(client.client_id, token);
        },
        async verifyAccessToken(token) {
            const grant = findAccess.get(resource.href, tokenHash(token), now()) as
                | { client_id: string; expires_at: number }
                | undefined;
            if (!grant) throw new InvalidTokenError("Token inválido o vencido.");
            return {
                clientId: grant.client_id,
                expiresAt: grant.expires_at,
                token,
                resource,
                scopes: [demoScope],
                extra: { accountId },
            };
        },
        async revokeToken(client, { token }) {
            removeToken.run(resource.href, tokenHash(token), client.client_id);
        },
    };

    const consent = Router();
    consent.use(humanSessions.router);
    if (permissions)
        consent.use(
            browserPermissionsRouter(
                resource.origin,
                permissions,
                otp => authenticator.verify(otp),
                () => notifyNativePolicyCommitted(requestDirectory, accountId)
            )
        );
    consent.use(
        documentApprovalRouter(
            resource.origin,
            otp => authenticator.verify(otp),
            async () => {
                const result = await requestDirectory({ owner: accountId, action: "source_changed" });
                if (result.accepted !== true)
                    throw new Error("The approved operation could not wake its event forwarder");
            }
        )
    );
    consent.post("/demo/totp/setup", urlencoded({ extended: false, limit: "2kb" }), (req, res) => {
        res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        const id = req.body?.id;
        const origin = req.get("Origin");
        if (typeof id !== "string" || (origin && origin !== resource.origin)) {
            res.status(400).type("text").send("El origen del formulario de alta no es válido.");
            return;
        }
        const grant = validEntry(pending, id);
        if (!grant) {
            res.status(410).type("text").send("Solicitud vencida. Reinicia la conexión desde ChatGPT.");
            return;
        }
        if (authenticator.enrolled()) {
            consentPage(res, id, grant);
            return;
        }
        if (!authenticator.isApproved(grant.reference)) {
            consentPage(res, id, grant, 403, "La solicitud de alta todavía necesita aprobación.");
            return;
        }
        grant.setupSecret ??= randomBytes(20);
        consentPage(res, id, grant);
    });
    consent.post("/demo/consent", urlencoded({ extended: false, limit: "2kb" }), (req, res) => {
        res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        const { id, otp } = req.body ?? {};
        const origin = req.get("Origin");
        if (typeof id !== "string" || (origin && origin !== resource.origin)) {
            res.status(400).type("text").send("Solicitud inválida.");
            return;
        }
        const grant = validEntry(pending, id);
        if (!grant) {
            res.status(400).type("text").send("Solicitud vencida. Reinicia la conexión desde ChatGPT.");
            return;
        }
        const enrollment = grant.setupSecret ? { secret: grant.setupSecret, reference: grant.reference } : undefined;
        const result = authenticator.verify(otp, enrollment);
        if (result !== "accepted") {
            const notice =
                result === "locked"
                    ? "Demasiados intentos. Espera unos minutos."
                    : result === "inactive"
                      ? "El alta debe aprobarse antes de autorizar."
                      : "Código incorrecto, vencido o ya usado. Prueba el siguiente código de la app.";
            consentPage(res, id, grant, result === "locked" ? 429 : 403, notice);
            return;
        }
        pending.delete(id);
        humanSessions.issue(res);
        grant.setupSecret = undefined;
        pruneExpired(codes);
        const code = randomCredential();
        codes.set(code, { ...grant, expiresAt: now() + pendingSeconds });
        const redirect = new URL(grant.redirectUri);
        redirect.searchParams.set("code", code);
        if (grant.state !== undefined) redirect.searchParams.set("state", grant.state);
        res.redirect(303, redirect.href);
    });
    return { provider, consent, permissions };
}
