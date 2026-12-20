---
type: 'Architecture'
title: 'Catálogo MCP nativo'
description: 'Visibilidad, métodos y esquemas vinculados a MCPServer.cpp.'
tags: ['mcp', 'webmcp', 'herramientas']
---

# Catálogo MCP nativo

El punto de entrada es [build_tool_definitions](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L460). En el modo general devuelve 71 esquemas. En el modo WebMCP se conservan `list_tabs`, `get_active_tab`, `list_page_tools` y `call_page_tool`. Solo en ese subconjunto, si se habilitó el escritorio Unkernel, se agregan los cuatro controles del huésped. Ver [filtro final](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1394-L1407) y [despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2203-L2211). El catálogo nativo tiene así 71, 4 u 8 herramientas según la configuración. El número visible a un cliente remoto depende también del [conector](./dot.md).

El README de LibMCP de esta misma revisión conserva un inventario de 65 herramientas y enumera nueve métodos de protocolo y descubrimiento. Entre sus herramientas faltan seis del catálogo general compilado, `capture_network_response`, `open_artifact_preview`, `list_downloads`, `wait_for_download`, `capture_download_artifact` y `manage_download`. Los 12 métodos JSON-RPC del servidor corresponden a los nueve enumerados más `initialize`, `tools/list` y `tools/call`. Los avisos SSE y los cuatro controles del huésped quedan fuera de esos 12 métodos. [Inventario del README](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/README.md#L41-L55) · [Esquemas de captura de red](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L876-L919) · [Esquemas de previsualización y descargas](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1197-L1264) · [Despacho JSON-RPC](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1933-L2165).

## Métodos que compara el servidor

[`initialize`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1933) · [`server/discover`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1962) · [`ping`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1974) · [`skills/list`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1989) · [`skills/get`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2011) · [`resources/list`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2029) · [`resources/subscribe`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2052) · [`resources/unsubscribe`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2076) · [`resources/read`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2094) · [`resources/directory/read`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2112) · [`tools/list`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2139) · [`tools/call`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2146)

`tools/list` construye el catálogo según el delegado. En WebMCP restringido, `resources/list` devuelve una lista vacía y los métodos de suscripción y lectura de recursos devuelven un error de política. En ese mismo modo, `skills/list` y `skills/get` devuelven el error JSON-RPC de política `-32003`. [Bloqueo de skills/list](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1989-L1993) · [Bloqueo de skills/get](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2011-L2015) · [Listado de herramientas](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2139-L2144) · [Recursos en modo restringido](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2029-L2055) · [Lectura de recursos](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2094-L2120).

En `tools/call`, parámetros iniciales inválidos producen un error JSON-RPC. Tras pasar al despachador, una pausa del agente o un bloqueo de la herramienta por el modo puede producir un resultado JSON-RPC con `isError: true`. Comprobá además el resultado propio de la operación, como el estado de un flujo o la señal de autenticación del sitio. [Validación de la llamada](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2146-L2165) · [Respuesta y control del despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2175-L2211).

Las suscripciones de recursos son por URI dentro de la sesión compartida, con un máximo de 128 URI normalizadas distintas y 512 bytes por URI de entrada. `resources/subscribe` devuelve `-32602` para una URI inválida o demasiado larga y `-32000` al intentar añadir una URI nueva al conjunto lleno. `resources/unsubscribe` retira una URI. El [cierre de sesión MCP](./navegador.md#cierre-de-sesión-y-suscripciones-nativas) borra todas las suscripciones y rota el ID. [Límites de suscripción](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L32-L35) · [Validación de URI](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L119-L122) · [Errores de suscripción](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2052-L2073) · [Baja por URI](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2076-L2091) · [Cierre de sesión](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1869-L1875).


## Escritorio del huésped

Los cuatro controles se habilitan con un perfil temporal y la aplicación local `ladybird-unkernel` incluida con el navegador. Su directorio debe coincidir con el recurso instalado, la red debe estar en modo `Offline` y el manifiesto debe activar MCP en modo `WebMCPOnly`. El control queda deshabilitado si se bloquearon las capturas o se configuró el ocultamiento de medios en ellas. El servidor comprueba la pausa antes de despachar estos controles. [Activación del escritorio](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L914-L938) · [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2198-L2211).

- [`get_guest_screen`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L435) Obtiene la pantalla del huésped.
- [`click_guest_screen`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L445) Pulsa en el escritorio del huésped.
- [`type_guest_text`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L452) Escribe en el huésped.
- [`press_guest_key`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L457) Envía una tecla al huésped.

## Pestañas, perfiles y navegación

- [`list_tabs`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L465) Enumera las pestañas accesibles.
- [`get_active_tab`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L470) Identifica la pestaña activa.
- [`list_containers`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L475) Enumera los contenedores disponibles.
- [`create_container`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L485) Crea un contenedor.
- [`open_tab`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L498) Abre una URL en el contenedor elegido o en el [contenedor predeterminado](./navegador.md#abrir-o-migrar-una-pestaña).
- [`migrate_tab_container`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L514) Abre otra vista con la URL de origen y devuelve `new_tab_id` y `source_tab_closed`. Por defecto cierra la vista de origen. [Permisos y referencias](./navegador.md#abrir-o-migrar-una-pestaña).
- [`switch_tab`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L524) Activa una pestaña.
- [`close_tab`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L534) Cierra una pestaña.
- [`navigate`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L546) Navega dentro de la pestaña.
- [`reload`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L557) Recarga el documento.
- [`go_back`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L567) Retrocede en el historial.
- [`go_forward`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L577) Avanza en el historial.

## Lectura e interacción

- [`get_accessibility_tree`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L587) Lee el árbol de accesibilidad.
- [`get_dom_tree`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L597) Lee la estructura del DOM.
- [`get_page_source`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L607) Recupera la fuente de la página.
- [`find_elements`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L619) Localiza elementos por criterios.
- [`click`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L639) Pulsa un elemento o coordenada.
- [`type_text`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L656) Introduce texto.
- [`get_page_snapshot`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L670) Produce referencias de elementos y un resumen visible.
- [`get_page_markdown`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L685) Extrae texto estructurado.
- [`press_key`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L699) Envía una tecla.
- [`scroll`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L714) Desplaza la vista.
- [`wheel`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L732) Envía un evento de rueda.
- [`hover`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L746) Mueve el puntero.
- [`drag`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L769) Arrastra entre posiciones.
- [`upload_file`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L790) Asigna un archivo autorizado a un control.
- [`list_upload_files`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L797) Enumera el directorio de carga.
- [`select_option`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L810) Cambia una selección.
- [`wait_for`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L824) Espera una condición de la página.

## Señales, red y ejecución

- [`list_notifications`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L837) Consulta notificaciones.
- [`wait_for_notification`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L852) Espera una notificación.
- [`get_console_logs`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L863) Consulta la consola.
- [`get_network_requests`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L876) Enumera peticiones observadas.
- [`capture_network_response`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L891) Captura una respuesta de red.
- [`add_network_rule`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L919) Instala una regla de intercepción de la pestaña, sujeta a autorización y a la [vigencia de las reglas de red](./automatizacion.md#vigencia-de-las-reglas-de-red).
- [`list_network_rules`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L929) Enumera reglas de red.
- [`clear_network_rules`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L940) Retira reglas de red.
- [`eval_js`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L951) Evalúa JavaScript si se habilitó.
- [`take_screenshot`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L962) Captura una imagen según la política visual.

## Automatizaciones guardadas

- [`list_flows`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L969) Enumera flujos guardados.
- [`get_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L977) Obtiene una definición.
- [`save_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L987) Guarda la definición.
- [`delete_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L997) Elimina una definición.
- [`run_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1013) Inicia el flujo y espera por defecto su estado final. Con `wait: false` devuelve `run_id` y `status: running`. [Estado y retención de flujos](./automatizacion.md#estado-y-retención-de-flujos).
- [`list_flow_runs`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1023) Enumera ejecuciones.
- [`get_flow_run`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1032) Consulta una ejecución.
- [`cancel_flow_run`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1042) Solicita cancelar una ejecución.

## Extensiones

- [`list_extensions`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1049) Enumera extensiones.
- [`install_unpacked_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1057) Registra desactivada una extensión local autorizada y devuelve `requires_enable_approval: true`. [Activación y flujos](./automatizacion.md#activación-y-flujos-de-extensiones).
- [`set_extension_enabled`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1068) Activa o desactiva la extensión. Habilitar desde MCP requiere una aprobación adicional.
- [`reload_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1078) Recarga su definición.
- [`remove_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1088) Quita la extensión.
- [`inject_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1099) Inyecta la extensión en una pestaña.

## WebMCP

- [`list_page_tools`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1114) Descubre herramientas que ofrece la página.
- [`call_page_tool`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1131) Invoca una herramienta de la página tras aprobar la mutación y [revalidar el documento activo](./automatizacion.md#aprobación-de-herramientas-webmcp).

## Artefactos y descargas

- [`capture_tab_artifact`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1167) Crea un artefacto asociado a la pestaña.
- [`list_tab_artifacts`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1177) Enumera artefactos.
- [`clear_tab_artifacts`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1186) Borra un artefacto por ID y retira sus tokens de previsualización. Un ID omitido, nulo o vacío borra toda la colección y sus tokens. [Alcance y límites](./artefactos.md#recorrido-de-un-archivo).
- [`open_artifact_preview`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1197) Abre una previsualización local.
- [`list_downloads`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1210) Enumera descargas.
- [`wait_for_download`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1223) Espera una descarga.
- [`capture_download_artifact`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1233) Convierte una descarga terminada en artefacto.
- [`manage_download`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1245) Gestiona el estado de una descarga.

## Manifiestos y habilidades

- [`inspect_site_manifests`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1265) Examina manifiestos remotos.
- [`list_skills`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1281) Enumera habilidades.
- [`read_skill`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1292) Lee una habilidad.
- [`save_skill`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1329) Guarda una habilidad si se admite escritura.
- [`delete_skill`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1339) Elimina una habilidad autorizada.

## Credenciales

- [`list_credentials`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1349) Enumera referencias de credenciales.
- [`fill_credential`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1363) Completa un campo vinculado.
- [`login_with_credential`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1387) Intenta enviar el acceso con la credencial vinculada y devuelve `submitted`, `navigated` y `quarantined`. La autenticación se confirma con una señal del sitio. [Interpretación del resultado](./navegador.md#resultado-al-usar-una-credencial).
