---
type: 'Architecture'
title: 'Catálogo MCP nativo'
description: 'Visibilidad, métodos y esquemas vinculados a MCPServer.cpp.'
tags: ['mcp', 'webmcp', 'herramientas']
---

# Catálogo MCP nativo

El punto de entrada es [build_tool_definitions](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L460). En el modo general devuelve 71 esquemas. En el modo WebMCP se conservan `list_tabs`, `get_active_tab`, `list_page_tools` y `call_page_tool`. Solo en ese subconjunto, si se habilitó el escritorio Unkernel, se agregan los cuatro controles del huésped. Ver [filtro final](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1394-L1407) y [despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2203-L2211). El número visible a un cliente remoto depende también del [conector](./dot.md).

## Métodos que compara el servidor

[`initialize`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1933) · [`server/discover`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1962) · [`ping`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1974) · [`skills/list`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1989) · [`skills/get`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2011) · [`resources/list`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2029) · [`resources/subscribe`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2052) · [`resources/unsubscribe`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2076) · [`resources/read`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2094) · [`resources/directory/read`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2112) · [`tools/list`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2139) · [`tools/call`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2146)

`tools/list` construye el catálogo según el delegado. `tools/call` exige nombre y remite los argumentos al despachador. Los recursos se leen o suscriben por URI. Las habilidades se descubren y consultan por sus propios métodos. Cada enlace apunta al inicio del esquema en la revisión estudiada.


## Escritorio del huésped

- [`get_guest_screen`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L435) Obtiene la pantalla del huésped.
- [`click_guest_screen`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L445) Pulsa en el escritorio del huésped.
- [`type_guest_text`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L452) Escribe en el huésped.
- [`press_guest_key`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L457) Envía una tecla al huésped.

## Pestañas, perfiles y navegación

- [`list_tabs`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L465) Enumera las pestañas accesibles.
- [`get_active_tab`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L470) Identifica la pestaña activa.
- [`list_containers`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L475) Enumera los contenedores disponibles.
- [`create_container`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L485) Crea un contenedor.
- [`open_tab`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L498) Abre una URL en el perfil elegido.
- [`migrate_tab_container`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L514) Cambia el contenedor de una pestaña.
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
- [`add_network_rule`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L919) Instala una regla de intercepción.
- [`list_network_rules`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L929) Enumera reglas de red.
- [`clear_network_rules`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L940) Retira reglas de red.
- [`eval_js`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L951) Evalúa JavaScript si se habilitó.
- [`take_screenshot`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L962) Captura una imagen según la política visual.

## Automatizaciones guardadas

- [`list_flows`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L969) Enumera flujos guardados.
- [`get_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L977) Obtiene una definición.
- [`save_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L987) Guarda la definición.
- [`delete_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L997) Elimina una definición.
- [`run_flow`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1013) Inicia el flujo.
- [`list_flow_runs`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1023) Enumera ejecuciones.
- [`get_flow_run`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1032) Consulta una ejecución.
- [`cancel_flow_run`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1042) Solicita cancelar una ejecución.

## Extensiones

- [`list_extensions`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1049) Enumera extensiones.
- [`install_unpacked_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1057) Instala una extensión local autorizada.
- [`set_extension_enabled`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1068) Activa o desactiva la extensión.
- [`reload_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1078) Recarga su definición.
- [`remove_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1088) Quita la extensión.
- [`inject_extension`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1099) Inyecta la extensión en una pestaña.

## WebMCP

- [`list_page_tools`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1114) Descubre herramientas que ofrece la página.
- [`call_page_tool`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1131) Invoca una herramienta de la página.

## Artefactos y descargas

- [`capture_tab_artifact`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1167) Crea un artefacto asociado a la pestaña.
- [`list_tab_artifacts`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1177) Enumera artefactos.
- [`clear_tab_artifacts`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1186) Descarta artefactos.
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
- [`login_with_credential`](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1387) Realiza un inicio de sesión con la credencial vinculada.
