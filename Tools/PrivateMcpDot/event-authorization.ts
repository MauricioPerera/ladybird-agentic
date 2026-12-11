import { effectivePermission, readPermissions } from "./browser-permissions.mjs";
import { safeNativeReviewClosure } from "./native-review-dispatch.mjs";

export function authorizeEventDelivery(event: { timestamp: string; data: { text: string } }) {
    const path = process.env.LADYBIRD_PERMISSIONS_FILE;
    let value: Record<string, unknown>;
    try {
        value = JSON.parse(event.data.text);
    } catch {
        return true;
    }
    // A scoped terminal signal carries no page URL, intent or tool arguments.
    // Delivering it after human revocation grants no authority to read/control.
    if (value?.tipo === "native_review_closed") return safeNativeReviewClosure(value);
    if (!path) return true;
    if (
        value?.source === "ladybird" &&
        ["native_review_available", "native_review_ready"].includes(String(value.tipo))
    ) {
        if (typeof value.containerId !== "string" || typeof value.page_url !== "string") return false;
        try {
            return effectivePermission(readPermissions(path), value.containerId, value.page_url).mode !== "blocked";
        } catch {
            return false;
        }
    }
    if (!value || value.source !== "whatsapp" || value.tipo === "whatsapp_linked") return true;
    if (typeof value.containerId !== "string") return false;
    try {
        const permission = effectivePermission(readPermissions(path), value.containerId, "https://web.whatsapp.com/");
        if (
            permission.mode === "blocked" ||
            permission.events !== true ||
            Math.floor(Date.parse(event.timestamp) / 1000) < (permission.events_since ?? 0)
        )
            return false;
        if (value.tipo === "whatsapp_attachment" && permission.documents !== true && permission.mode !== "full")
            return false;
        return true;
    } catch {
        return false;
    }
}
