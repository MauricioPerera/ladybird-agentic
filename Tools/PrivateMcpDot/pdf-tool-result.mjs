// Preserve native MCP image blocks when passing PDF results through the private broker.
export function pdfToolResult(reply, name, args) {
    const result = reply?.result;
    const details = result?.structuredContent;
    if (result?.isError && typeof details?.error === "string") return { error: details.error };
    if (!details) return { error: "Ladybird no devolvió una respuesta válida." };
    if (name !== "read_whatsapp_pdf" || args.mode !== "visual" || details.mode !== "visual") return details;
    const images = result.content?.filter(item => item.type === "image") ?? [];
    if (
        details.processing !== "unkernel" ||
        images.length < 1 ||
        images.length > 6 ||
        images.some(
            item =>
                item.mimeType !== "image/jpeg" ||
                typeof item.data !== "string" ||
                item.data.length > 301000 ||
                !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(item.data)
        )
    ) {
        return { error: "El lector aislado no devolvió páginas visuales válidas." };
    }
    return { ...details, page_images: images.map(item => item.data) };
}
