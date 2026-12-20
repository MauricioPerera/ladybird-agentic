import { McpError } from "@modelcontextprotocol/sdk/types.js";

// These are exact control-plane denials in the original native implementation,
// not page text or inferred policy. Unknown native errors never echo arguments,
// URLs, document contents, credentials or arbitrary upstream diagnostics.
const denials = new Map([
    [
        "Tab not found or MCP access denied",
        [
            "target_unavailable",
            "La pestaña no está disponible para este cliente. Lista las pestañas y elige una de su perfil.",
            "list_tabs",
            -32021,
        ],
    ],
    [
        "Tab not found or MCP access not allowed for this tab",
        [
            "target_unavailable",
            "La pestaña no está disponible para este cliente. Lista las pestañas y elige una de su perfil.",
            "list_tabs",
            -32021,
        ],
    ],
    [
        "Target tab not found or permission denied",
        [
            "target_unavailable",
            "La pestaña no está disponible para este cliente. Lista las pestañas y elige una de su perfil.",
            "list_tabs",
            -32021,
        ],
    ],
    [
        "No buffered network requests found for this tab",
        [
            "network_capture_unavailable",
            "Esta pestaña no tiene peticiones de red almacenadas. Consulta sus peticiones actuales antes de capturar.",
            "get_network_requests",
            -32027,
        ],
    ],
    [
        "No matching finished network response with buffered body found",
        [
            "network_capture_unavailable",
            "No hay una respuesta terminada, con cuerpo almacenado y capturable para ese filtro y documento. Consulta las peticiones actuales; no se concedió acceso adicional.",
            "get_network_requests",
            -32027,
        ],
    ],
    [
        "Agent permission target tab is unavailable",
        [
            "target_unavailable",
            "La pestaña no está disponible para este cliente. Lista las pestañas y elige una de su perfil.",
            "list_tabs",
            -32021,
        ],
    ],
    [
        "File access requires an A2F-approved documents permission for this profile/page",
        [
            "documents_permission_required",
            "Esta operación necesita el permiso de documentos del perfil y página actuales. Solicita su enlace A2F; no repitas la operación automáticamente.",
            "manage_browser_permissions",
            -32020,
        ],
    ],
    [
        "Browser administration requires an A2F-approved administration permission",
        [
            "administration_permission_required",
            "Esta operación necesita el permiso de administración del navegador. Solicita su enlace A2F.",
            "manage_browser_permissions",
            -32020,
        ],
    ],
    [
        "This profile/page is blocked by the operator's A2F-managed permissions",
        [
            "page_blocked",
            "El operador bloqueó este perfil y página. Solicita revisar sus permisos A2F.",
            "manage_browser_permissions",
            -32020,
        ],
    ],
    [
        "Agent permissions are unavailable; ask the operator to restore the policy",
        [
            "policy_unavailable",
            "El navegador no puede validar el archivo de permisos. El operador debe recuperar su configuración; no se concedió acceso.",
            "restore_permission_configuration",
            -32020,
        ],
    ],
    [
        "MCP agent is paused by user (resume via MCPBanner)",
        [
            "agent_paused",
            "El operador pausó el agente en el navegador. Debe reanudarlo desde su interfaz.",
            "resume_in_browser",
            -32022,
        ],
    ],
    [
        "Write permission was revoked while this operation was pending",
        [
            "permission_changed",
            "El permiso cambió durante la operación. Su resultado es incierto; comprueba el estado antes de repetir una escritura.",
            "inspect_state_before_retry",
            -32020,
        ],
    ],
    [
        "Permissions changed while the operation was in flight; result withheld. Do not blindly repeat a write.",
        [
            "permission_changed",
            "El permiso cambió durante la operación y el resultado fue retenido. Comprueba el estado antes de repetir una escritura.",
            "inspect_state_before_retry",
            -32020,
        ],
    ],
    [
        "This action requires an A2F-approved write permission for the current profile/page; preparation mode permits type_text with a textbox ref and human submission only",
        [
            "write_permission_required",
            "Esta acción requiere escritura autorizada por A2F para el perfil y página actuales. La preparación protegida no permite enviar ni ejecutar scripts arbitrarios.",
            "manage_browser_permissions",
            -32020,
        ],
    ],
]);

export function nativeToolResult(result) {
    if (result?.isError !== true) return result;
    const messages = Array.isArray(result.content)
        ? result.content.filter(item => item?.type === "text").map(item => item.text)
        : [];
    const known = messages?.length === 1 && denials.get(messages[0]);
    const [reason, message, next_action, code] = known || [
        "native_operation_rejected",
        "El navegador rechazó la operación. No se confirmó su resultado; consulta el estado antes de repetir una acción con efectos.",
        "inspect_state_before_retry",
        -32023,
    ];
    throw new McpError(code, message, { reason, next_action, retryable: false });
}

export function nativeProtocolError(error) {
    if (denials.has(error?.message)) {
        const [reason, message, next_action, code] = denials.get(error.message);
        return new McpError(code, message, { reason, next_action, retryable: false });
    }
    if (error?.code === -32602)
        return new McpError(
            -32602,
            "Los argumentos no cumplen el esquema nativo actual. Consulta tools/list antes de corregir la llamada.",
            { reason: "native_invalid_arguments", next_action: "read_tool_schema", retryable: false }
        );
    return new McpError(
        -32024,
        "El MCP nativo no pudo atender esta solicitud. Comprueba la disponibilidad y el esquema; no repitas una escritura incierta.",
        { reason: "native_protocol_rejected", next_action: "check_native_connection", retryable: false }
    );
}
