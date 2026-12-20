// Public errors are allowlisted; upstream bodies/exception messages may contain
// private URLs or arguments and must never become diagnostic text.
const messages = {
    REVIEW_CONFIGURATION_REQUIRED: "La instalación necesita completar su configuración de revisión.",
    REVIEW_INVALID_REQUEST: "La solicitud de revisión no es válida.",
    REVIEW_SCOPE_UNAVAILABLE: "La pestaña, perfil o documento no están disponibles para esta revisión.",
    REVIEW_EXPIRED: "La revisión venció. No repitas una acción cuyo resultado sea incierto.",
    REVIEW_STATE_CHANGED: "La revisión cambió. Consulta su evento antes de ejecutar otra acción.",
    REVIEW_ROUTE_UNAVAILABLE: "La ruta de revisión no está instalada en el gateway.",
    REVIEW_BRIDGE_UNAUTHORIZED: "El gateway no aceptó la credencial interna de revisión.",
    REVIEW_UPSTREAM_UNAVAILABLE: "El servicio de revisión no está disponible.",
    REVIEW_INVALID_RESPONSE: "El gateway devolvió una respuesta de revisión no válida.",
};

export function reviewFailure(code) {
    return { error: { code, message: messages[code], retryable: false } };
}

export async function readReviewResponse(response) {
    let value;
    try {
        const reader = response.body?.getReader();
        if (!reader) throw new Error();
        const chunks = [];
        let size = 0;
        try {
            for (;;) {
                const { done, value: chunk } = await reader.read();
                if (done) break;
                size += chunk.byteLength;
                if (size > 64 * 1024) throw new Error();
                chunks.push(chunk);
            }
        } finally {
            await reader.cancel();
        }
        value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        // Status remains useful even if a reverse proxy sends HTML or no body.
    }
    if (response.ok) {
        return value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            !value.error &&
            (typeof value.review_state === "string" ||
                (typeof value.operationId === "string" && value.event && typeof value.event === "object"))
            ? value
            : reviewFailure("REVIEW_INVALID_RESPONSE");
    }
    const code = value?.error?.code;
    if (typeof code === "string" && Object.hasOwn(messages, code)) return reviewFailure(code);
    return reviewFailure(
        response.status === 404
            ? "REVIEW_ROUTE_UNAVAILABLE"
            : response.status === 401 || response.status === 403
              ? "REVIEW_BRIDGE_UNAUTHORIZED"
              : response.status === 409 || response.status === 410
                ? "REVIEW_STATE_CHANGED"
                : response.status === 400
                  ? "REVIEW_INVALID_REQUEST"
                  : "REVIEW_UPSTREAM_UNAVAILABLE"
    );
}
