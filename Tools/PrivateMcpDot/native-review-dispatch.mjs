import { createHash } from "node:crypto";

export const sensitiveNativeTools = new Set([
    "upload_file",
    "fill_credential",
    "login_with_credential",
    "call_page_tool",
    "install_unpacked_extension",
    "set_extension_enabled",
]);

export const nativeReviewEventKinds = ["native_review_available", "native_review_ready", "native_review_closed"];
export function safeNativeReviewClosure(value) {
    return Boolean(
        value &&
        value.source === "ladybird" &&
        value.tipo === "native_review_closed" &&
        Object.keys(value).every(key =>
            [
                "source",
                "tipo",
                "operationId",
                "containerId",
                "recipient_subscription_id",
                "recipient_generation",
                "reason",
                "nativeSurface",
            ].includes(key)
        ) &&
        /^[A-Za-z0-9_-]{43}$/.test(value.operationId) &&
        /^[a-f0-9]{64}$/.test(value.recipient_subscription_id) &&
        /^[a-f0-9]{32}$/.test(value.recipient_generation) &&
        /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.containerId) &&
        [
            "closed",
            "expired",
            "revoked",
            "channel-closed",
            "surface-ended",
            "decision-approved",
            "decision-denied",
            "ui-unavailable",
            "input-rejected",
            "input-unconfirmed",
            "invalid-frame",
            "surface-unavailable",
            "unavailable",
        ].includes(value.reason) &&
        (value.nativeSurface === undefined || ["vault", "notifications"].includes(value.nativeSurface))
    );
}

// Credential principal, NOT a claim that two clients sharing a bearer are distinct.
// Never accept clientKey, dispatch actor/correlation or human cookies from model args.
export function authenticatedReviewClient(owner, auth) {
    if (
        typeof owner !== "string" ||
        !owner ||
        typeof auth?.clientId !== "string" ||
        !auth.clientId ||
        typeof auth.token !== "string" ||
        !auth.token
    )
        throw new Error("Authenticated connector credential required");
    return createHash("sha256")
        .update(JSON.stringify(["native-review-credential-v1", owner, auth.clientId, auth.token]))
        .digest("hex");
}

export async function dispatchWithNativeReview(method, params, clientKey, take, call) {
    if (method !== "tools/call" || !sensitiveNativeTools.has(params?.name) || !clientKey) return call(method, params);
    const review = await take({ action: "native_review_take", client_key: clientKey, method, params });
    if (review.error) throw new Error("Native review is not ready: " + review.error);
    if (review.state === "unrelated") return call(method, params);
    if (
        review.state !== "ready" ||
        !review.headers ||
        Object.keys(review.headers).sort().join(",") !== "X-Ladybird-Dispatch-Actor,X-Ladybird-Dispatch-Correlation"
    )
        throw new Error("Invalid trusted native review dispatch");
    // Local per-RPC headers. They are never returned by the public tool result.
    try {
        return await call(method, params, review.headers);
    } finally {
        // Return/throw the original native outcome. Cleanup cannot turn an
        // uncertain response into success, rollback, or a repeated operation.
        try {
            await take({
                action: "native_review_complete",
                client_key: clientKey,
                correlation: review.headers["X-Ladybird-Dispatch-Correlation"],
            });
        } catch {
            /* Native lease still expires closed. */
        }
    }
}

export async function notifyNativePolicyCommitted(request, owner) {
    try {
        const reply = await request({ owner, action: "native_permissions_changed" });
        return reply?.invalidated === true ? { invalidated: true } : { invalidated: false, pending: true };
    } catch {
        return { invalidated: false, pending: true };
    }
}
