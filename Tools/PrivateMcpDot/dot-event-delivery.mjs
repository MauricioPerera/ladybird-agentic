import { request } from "node:http";
import { isLegacyScopeSuspended } from "./legacy-event-scopes.ts";

const deliverySocket = "/run/ladybird-event-delivery.sock";

export function getEventConnection(owner, topic, socketPath = deliverySocket) {
    return post(
        socketPath,
        "/connection",
        JSON.stringify({ owner, topic }),
        { "Content-Type": "application/json" },
        reply => {
            const row = reply.connection;
            if (row === null) return null;
            if (
                !row ||
                !/^[a-f0-9]{64}$/.test(row.id) ||
                !/^[a-f0-9]{32}$/.test(row.generation) ||
                !Number.isSafeInteger(row.startedAt) ||
                !Number.isSafeInteger(row.expires) ||
                !Number.isSafeInteger(row.nextChange) ||
                typeof row.legacyBroad !== "boolean" ||
                typeof row.ready !== "boolean" ||
                !Number.isSafeInteger(row.legacyQuarantined) ||
                row.legacyQuarantined < 0 ||
                !(row.legacyCutoffAt === null || Number.isSafeInteger(row.legacyCutoffAt)) ||
                !(row.legacyRetainUntil === null || Number.isSafeInteger(row.legacyRetainUntil)) ||
                !Array.isArray(row.scopes) ||
                !row.scopes.every(
                    scope =>
                        /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(scope.containerId) &&
                        /^chat_[0-9a-f]{36}$/.test(scope.chatId) &&
                        typeof scope.self === "boolean" &&
                        Number.isSafeInteger(scope.startedAt)
                ) ||
                row.expires <= Date.now()
            )
                throw new Error("Invalid local event channel");
            return row;
        }
    );
}

export function deliverEvent(owner, subscription, event, socketPath = deliverySocket, queuedAt) {
    const body = JSON.stringify({
        owner,
        subscriptionId: subscription.id,
        generation: subscription.generation,
        event,
        queuedAt,
    });
    return post(socketPath, "/deliver", body, { "Content-Type": "application/json" });
}

export function deliverSelfPdf(pdf, metadata, socketPath = deliverySocket) {
    return post(socketPath, "/self-pdf", pdf, {
        "Content-Type": "application/pdf",
        "X-Ladybird-Pdf": Buffer.from(JSON.stringify(metadata)).toString("base64url"),
    });
}

function post(socketPath, path, body, headers, decode) {
    return new Promise((resolve, reject) => {
        const client = request(
            {
                socketPath,
                path,
                method: "POST",
                signal: AbortSignal.timeout(20_000),
                headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
            },
            response => {
                response.on("error", reject);
                if (response.statusCode !== 200) {
                    response.resume();
                    if (decode) {
                        reject(new Error("Local event channel unavailable"));
                        return;
                    }
                    resolve([410, 413, 422].includes(response.statusCode) ? response.statusCode : 503);
                    return;
                }
                let json = "";
                response.setEncoding("utf8");
                response.on("data", chunk => {
                    json += chunk;
                    if (Buffer.byteLength(json) > 256 * 1024)
                        response.destroy(new Error("Respuesta local demasiado grande."));
                });
                response.on("end", () => {
                    try {
                        const reply = JSON.parse(json);
                        if (decode) {
                            resolve(decode(reply));
                            return;
                        }
                        if (isLegacyScopeSuspended(reply)) {
                            resolve(reply);
                            return;
                        }
                        const { status } = reply;
                        if (!Number.isInteger(status) || status < 100 || status > 599)
                            throw new Error("Respuesta local inválida.");
                        resolve(status);
                    } catch (error) {
                        reject(error);
                    }
                });
            }
        );
        client.on("error", reject);
        client.end(body);
    });
}
