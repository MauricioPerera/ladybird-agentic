import { request } from "node:http";

const deliverySocket = "/run/ladybird-event-delivery.sock";

export function deliverEvent(owner, subscription, event, socketPath = deliverySocket) {
    const body = JSON.stringify({ owner, subscriptionId: subscription.id, generation: subscription.generation, event });
    return post(socketPath, "/deliver", body, { "Content-Type": "application/json" });
}

export function deliverSelfPdf(pdf, metadata, socketPath = deliverySocket) {
    return post(socketPath, "/self-pdf", pdf, {
        "Content-Type": "application/pdf",
        "X-Ladybird-Pdf": Buffer.from(JSON.stringify(metadata)).toString("base64url"),
    });
}

function post(socketPath, path, body, headers) {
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
                    resolve([410, 413, 422].includes(response.statusCode) ? response.statusCode : 503);
                    return;
                }
                let json = "";
                response.setEncoding("utf8");
                response.on("data", chunk => {
                    json += chunk;
                    if (json.length > 1024) response.destroy(new Error("Respuesta local demasiado grande."));
                });
                response.on("end", () => {
                    try {
                        const { status } = JSON.parse(json);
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
