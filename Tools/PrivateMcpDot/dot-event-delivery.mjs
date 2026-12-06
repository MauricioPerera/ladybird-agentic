import { request } from "node:http";

const deliverySocket = "/run/ladybird-event-delivery.sock";

export function deliverEvent(owner, subscriptionId, event, socketPath = deliverySocket) {
    const body = JSON.stringify({ owner, subscriptionId, event });
    return new Promise((resolve, reject) => {
        const client = request(
            {
                socketPath,
                path: "/deliver",
                method: "POST",
                signal: AbortSignal.timeout(20_000),
                headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
            },
            response => {
                response.on("error", reject);
                if (response.statusCode !== 200) {
                    response.resume();
                    resolve(response.statusCode === 410 ? 410 : 503);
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
