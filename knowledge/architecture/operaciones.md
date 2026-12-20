---
type: 'Architecture'
title: 'Entradas y efectos de cada herramienta MCP'
description: 'Firma efectiva del catálogo, despacho, permisos y resultados de las herramientas generales y del escritorio Unkernel.'
tags: ['mcp', 'operaciones', 'permisos']
---

# Entradas y efectos de cada herramienta MCP

Elegí la operación por nombre. Cada ficha lleva al bloque que procesa sus argumentos y a la implementación que decide el resultado. La revisión es la del [catálogo nativo](./catalogo.md). Consultá también los [cambios entre versiones](./variantes.md) y el [contrato de operaciones](../contracts/operaciones.md).

## Lectura de las fichas

- `?` identifica un parámetro opcional en el nivel descrito del esquema. Sin ese signo el esquema lo exige. Una combinación de opcionales puede ser obligatoria para ejecutar la acción, por ejemplo un objetivo de clic. `bool` representa un booleano, `lista(T)` los elementos de la lista, `{…}` los valores admitidos, `(mínimo..máximo)` los límites y `=` un valor predeterminado declarado en el esquema. El [constructor de esquemas](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L233-L271) declara `additionalProperties` falso en la raíz.
- Las firmas proceden de la salida de `build_tool_definitions`. La validación en ejecución es específica de cada rama. El renglón **Al omitir argumentos** recoge los valores escalares que el despacho inicializa al faltar una entrada. Un campo opcional sin valor predeterminado puede dejar la decisión a la aplicación. La herramienta puede aplicar condiciones adicionales. Los enlaces permiten comprobarlas.
- Una entrada MCP sin nombre válido falla antes del despacho. Dentro del despacho, el rechazo de parámetros y la denegación por modo WebMCP usan `isError` en el resultado de herramienta. Una llamada exitosa puede devolver una colección vacía. Véase la [construcción de la respuesta](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2146-L2221).
- El acceso de cada ficha se suma a la sesión, el modo y los [permisos del navegador](./navegador.md). La política del [conector](./dot.md) puede restringir aún más la superficie. La condición marcada como límite es un caso concreto. Los ensayos locales del servidor usan el delegado de pruebas del proyecto. Los efectos en una pestaña real requieren comprobar también la aplicación.

## Interacción y ejecución de scripts

`click`, `type_text`, `press_key`, `drag`, `select_option` y `eval_js` comparten el [control de salida al origen](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L5812-L5864). La aplicación comprueba si requiere aprobación para ese origen. En ese caso espera la decisión, comprueba de nuevo pausa, permiso, vista y origen y solo entonces autoriza la acción. El rechazo o un cambio de origen la impiden.

En la [ruta de teclado](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L10059-L10172), `clear=true` selecciona todo con el modificador del sistema y pulsa Retroceso. El texto se envía por puntos de código. Se omite el retorno de carro y se traducen el salto de línea y la tabulación a teclas. La respuesta indica `mode=keyboard` y `length`. En la ruta DOM por referencia, `clear` elige entre sustituir y agregar. En la ruta del elemento de WebDriver, `clear=true` ejecuta `element_clear` antes de enviar las teclas.

El [temporizador de evaluación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L197-L232) comparte la respuesta con la promesa del script. Solo acepta la primera resolución. El plazo de `eval_js` corresponde a ese temporizador en la página. El hilo de JavaScript debe poder atenderlo. No establece un límite de reloj para toda la llamada ni garantiza que se interrumpa la tarea original.

## Diferencias entre capturas

Cada pestaña conserva [una entrada con la última URL y raíz](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.h#L1139-L1146). Para una URL estable, una captura de A seguida de otra de A con `diff=true` permite comparar. Después de capturar B, volver a A reinicia la comparación. Otra pestaña mantiene su propia entrada.

Cuando la base coincide, [la comparación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L10821-L10899) entrega altas, cambios y bajas en lugar de la lista completa. `removed_count` incluye todas las bajas y `removed_elements` describe hasta 50. Las [claves de comparación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L10508-L10545) usan etiqueta, rol, ID, nombre, tipo y enlace cuando hay ID, nombre o enlace. En su ausencia usan etiqueta, rol, tipo, texto y número de aparición. Para una misma clave se examinan cambios en el texto, el estado deshabilitado, la presencia de límites o una variación superior a cuatro unidades en una coordenada o dimensión. Un cambio en la clave puede aparecer como baja y alta.

## Entradas de compatibilidad

Las firmas reproducen los objetos que anuncia el catálogo. El [lector de flujos](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2778-L2819) de `save_flow` y `run_flow` admite también un texto que se pueda interpretar como objeto JSON. Una cadena inválida, una lista o un número equivalen a no aportar ese objeto. Para ejecutar, el [motor elige primero la definición en línea](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Automation/FlowRunner.cpp#L276-L292) y después el identificador de un flujo guardado. Sin ambos, falla. En `run_flow` el despacho solo recoge `variables` si es objeto. La aplicación conserva las cadenas, convierte números y booleanos a texto y omite valores nulos, objetos y listas. Esto difiere del esquema declarado de cadenas. Véanse [preparación de la ejecución](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13454-L13478) y [casos nativos de guardado](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestMCPAutomation.cpp#L1805-L1827).

`call_page_tool` y `capture_tab_artifact` permiten la misma representación de texto en el campo interno `arguments`. Ambos rechazan el texto inválido, las listas y los números antes de llamar al delegado. El objeto exterior de la llamada se trata por separado.

## Notificaciones del navegador

El [receptor de la aplicación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12339-L12424) valida el contexto de cada entrada, suprime los eventos derivados de avisos bloqueados y depura los campos de texto. Conserva las últimas 200 entradas admitidas. Al ingresar una notificación resuelve las esperas coincidentes y avisa de los cambios en los recursos correspondientes. Esta ruta describe avisos de páginas. Las [señales de WhatsApp](./whatsapp.md) tienen otra ruta.

## Bloqueo de lectura al introducir secretos

Una pestaña en cuarentena por uso de credenciales bloquea las operaciones de lectura y evaluación que comprueban esa condición. La advertencia del navegador indica que el bloqueo dura hasta confirmar la navegación a un documento nuevo. El envío de un formulario por sí solo no acredita esa transición. Ver [mensaje de la bóveda y rechazo de lectura](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8457-L8473) y [ciclo de la credencial](./navegador.md#resultado-al-usar-una-credencial).

Al [marcar la pestaña](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L7463-L7516) se descarta la base de comparación de capturas, se vacían cuerpos de respuestas de red, se retiran sus notificaciones y se ponen en cuarentena sus artefactos y las descargas asociadas al contenedor identificado. Perder la marca de la pestaña no equivale a retirar la marca de los artefactos. La aprobación ocurre antes de resolver esos secretos. Si el campo o el formulario falla después, la vista puede continuar bloqueada.

## Tipos de vista previa

`open_artifact_preview` compara el tipo base sin parámetros y sin distinguir mayúsculas ASCII. Admite `text/html`, `image/svg+xml`, `image/png`, `image/jpeg`, `image/webp`, `text/markdown`, `text/plain`, `application/json`, `text/csv` y `application/pdf`. Que el navegador conserve un archivo no garantiza que pueda abrirlo en esta vista. Ver [lista de tipos admitidos](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15796-L15808) y [validación y apertura](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16147-L16244).

## Entradas anidadas

`save_flow` y `run_flow` comparten la [estructura del flujo](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L272-L421). La descripción del segundo contempla una ejecución en línea. `save_skill` publica la [estructura de una habilidad](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L1298-L1333). En los campos que siguen, `?` tiene el mismo significado en cada nivel.

- `flow` admite `schema_version? entero(1..1)=1`, `id texto`, `name texto`, `description? texto`, `default_timeout_ms? entero(100..120000)=10000`, `variables? objeto con valores de tipo texto`, `steps lista(objeto) con al menos 1 elemento`.
- `flow.steps[]` admite `action texto{open, reload, back, forward, click, fill, press, wait_for, assert_text, assert_visible, assert_url, extract, eval, sleep, screenshot, upload_file, wait_for_download, capture_download_artifact, call_page_tool, capture_tab_artifact, open_artifact_preview, login_with_credential}="click"`, `label? texto`, `url? texto`, `locator? objeto`, `text? texto`, `path? texto`, `paths? lista(texto)`, `key? texto`, `clear? bool`, `contains? texto`, `equals? texto`, `wait_for_load? bool`, `script? texto`, `save_as? texto`, `filename_contains? texto`, `download_id? entero o texto`, `container_id? texto`, `tool_name? texto`, `arguments? objeto`, `confirm_consequential? bool`, `kind? texto`, `root_selector? texto`, `main_content_only? bool`, `include_links? bool`, `max_chars? entero(500..2000000)`, `redact_media? bool`, `artifact_id? texto`, `activate? bool`, `credential_id? texto`, `username_selector? texto`, `password_selector? texto`, `totp_selector? texto`, `submit_selector? texto`, `timeout_ms? entero(100..120000)`, `ms? entero(0..60000)`.
- `flow.steps[].locator` admite `kind? texto{css, xpath, role, label, placeholder, text, test_id}="css"`, `value? texto`, `role? texto`, `name? texto`, `exact? bool`, `nth? entero(0..1000)`.
- `skill` admite `name texto`, `description texto`, `matches? lista(texto)`, `enabled? bool`, `body? texto`, `supporting_files? lista(objeto)`.
- `skill.supporting_files[]` admite `path? texto`, `content? texto`.

En `flow.variables` los valores predeterminados de la definición son texto y `flow.steps` exige al menos un paso. El parámetro `variables` de una llamada `run_flow` es independiente. La aplicación también convierte en texto los números y booleanos de ese parámetro. [Construcción de la solicitud](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13454-L13479).

Los límites de notificaciones, consola y solicitudes usan el [máximo común de 200 entradas](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8613-L8616). El recorrido del historial compara otra vez el destino antes de solicitar el desplazamiento. Véase [traverse_mcp_history](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L6724-L6769). Para investigar una acción que afecta a otros lectores, consultá [flujos y extensiones](./automatizacion.md), [artefactos](./artefactos.md), [transferencias](./transferencias.md) y [persistencia](./persistencia.md).

## Pestañas y navegación

### `list_tabs`

- **Entradas** Sin parámetros.
- **Acceso** Vistas elegibles según la política MCP.
- **Efecto** Devuelve tabs con las pestañas accesibles.
- **Límite** Omite las demás. El conjunto puede estar vacío.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2223-L2231) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L7684-L7708)

### `get_active_tab`

- **Entradas** Sin parámetros.
- **Acceso** La vista activa debe ser elegible.
- **Efecto** Devuelve sus metadatos en tab.
- **Límite** Sin acceso devuelve tab nulo y reason en un resultado válido.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2233-L2243) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L7710-L7727)

### `list_containers`

- **Entradas** Sin parámetros.
- **Acceso** Filtra por la lista de contenedores del perfil.
- **Efecto** Informa perfil, opciones efímeras, política por entrada y contenedor MCP predeterminado. Parte de `agent` y elige el primer contenedor marcado como predeterminado, si lo hay.
- **Límite** Un contenedor bloqueado puede figurar con mcp_allowed falso.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2245-L2276) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L7859-L7895)

### `create_container`

- **Entradas** `name texto`, `color? texto`, `id? texto`
- **Acceso** Automatización activa, almacén y aislamiento permitido.
- **Efecto** Crea un contenedor persistente y devuelve sus datos. Si se omite el color aplica `color="#3b82f6"` en la aplicación.
- **Límite** Falla sin nombre o si la política impide la creación.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2278-L2290) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L7897-L7938)

### `open_tab`

- **Entradas** `url? texto`, `activate? bool`, `wait_for_load? bool`, `container_id? texto`
- **Al omitir argumentos** `activate=true`, `wait_for_load=true`.
- **Acceso** Valida URL, cupo, contenedor y aprobación cuando corresponde.
- **Efecto** Abre una pestaña con el acceso efectivo. Sin URL o con `about:blank` la ruta de respuesta omite la espera de carga.
- **Límite** Rechaza un prefijo efímero reservado o el límite de pestañas.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2292-L2303) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L7940-L8072)

### `migrate_tab_container`

- **Entradas** `tab_id entero`, `target_container_id texto`, `activate? bool`, `wait_for_load? bool`, `close_source_tab? bool`, `create_if_missing? bool`, `target_name? texto`, `target_color? texto`
- **Al omitir argumentos** `activate=true`, `wait_for_load=true`, `close_source_tab=true`, `create_if_missing=false`.
- **Acceso** Exige mutación, URL elegible y destino autorizado. Comprueba el cupo de pestañas solo cuando conserva la de origen (`close_source_tab=false`).
- **Efecto** Reabre la URL en otra pestaña y por defecto cierra la original. Informa ambos ID. Al crear el destino, si se omiten sus opciones usa el identificador resuelto como nombre y `target_color="#3b82f6"`.
- **Límite** Rechaza un origen no migrable. No traslada las cookies del origen.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2305-L2322) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8114-L8338)

### `switch_tab`

- **Entradas** `tab_id entero`
- **Acceso** Exige una vista permitida.
- **Efecto** Activa la pestaña y ajusta el foco si procede. Devuelve switched.
- **Límite** Deniega una vista ausente o inaccesible.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2324-L2330) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8074-L8092)

### `close_tab`

- **Entradas** `tab_id entero`
- **Acceso** Exige mutación y vista permitida.
- **Efecto** Fuerza el cierre y devuelve closed.
- **Límite** Deniega una vista que ya no está accesible.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2332-L2338) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8094-L8112)

### `navigate`

- **Entradas** `tab_id entero`, `url texto`, `wait_for_load? bool`
- **Al omitir argumentos** `wait_for_load=true`.
- **Acceso** Autoriza la navegación y vuelve a validar la mutación.
- **Efecto** Carga la URL. Un cambio de fragmento del mismo documento puede responder sin espera.
- **Límite** Una URL inválida o una autorización denegada impiden la carga.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2340-L2348) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8340-L8402)

### `reload`

- **Entradas** `tab_id entero`, `wait_for_load? bool`
- **Al omitir argumentos** `wait_for_load=true`.
- **Acceso** Exige mutación y vista permitida.
- **Efecto** Recarga y espera si se pidió. En la respuesta inmediata indica reloading.
- **Límite** Rechaza la vista inaccesible.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2350-L2357) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8404-L8427)

### `go_back`

- **Entradas** `tab_id entero`
- **Acceso** Autoriza el destino del historial y revalida la vista.
- **Efecto** Solicita un paso atrás y devuelve ok y tab_id al aceptarlo.
- **Límite** Falla si no hay destino o cambió durante la autorización.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2359-L2365) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8429-L8441)

### `go_forward`

- **Entradas** `tab_id entero`
- **Acceso** Autoriza el destino del historial y revalida la vista.
- **Efecto** Solicita un paso adelante y devuelve ok y tab_id al aceptarlo.
- **Límite** Falla si el destino cambió o falta el identificador.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2367-L2373) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8443-L8455)

## Lectura e interacción

### `get_accessibility_tree`

- **Entradas** `tab_id entero`
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Entrega el árbol de accesibilidad en JSON.
- **Límite** Falla al agotarse la espera de 10 segundos del árbol.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2375-L2381) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8459-L8495)

### `get_dom_tree`

- **Entradas** `tab_id entero`
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Entrega el árbol DOM y depura el resultado.
- **Límite** Falla al agotarse la espera de 10 segundos del DOM.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2383-L2389) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8497-L8535)

### `get_page_source`

- **Entradas** `tab_id entero`
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Devuelve el HTML junto a la versión delimitada y el contexto de seguridad.
- **Límite** La cuarentena impide exponer la fuente.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2391-L2397) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8537-L8571)

### `find_elements`

- **Entradas** `tab_id entero`, `selector texto`, `strategy? texto{css selector, xpath, link text, partial link text, tag name}="css selector"`
- **Al omitir argumentos** `strategy="css selector"`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Busca con la estrategia solicitada. Informa los elementos y sus identificadores disponibles.
- **Límite** Falla sin pestaña o selector. Una lista vacía no es un fallo de acceso.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2399-L2407) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L8573-L8611)

### `click`

- **Entradas** `tab_id entero`, `ref? texto`, `selector? texto`, `element_id? texto`, `strategy? texto{css selector, xpath, link text, partial link text, tag name}="css selector"`, `x? entero`, `y? entero`, `button? texto{left, middle, right}="left"`, `click_count? entero(1..3)=1`, `modifiers? lista(texto)`
- **Al omitir argumentos** `strategy="css selector"`, `button="left"`, `click_count=1`.
- **Acceso** Mutación, vista disponible y control de salida al origen. La ruta de puntero exige visibilidad.
- **Efecto** Ajusta `click_count` a 1–3. Sin referencia, selector ni ID, usa ambas coordenadas. Con `ref` o `selector`, si el botón no es el izquierdo, hay varios clics o hay modificadores, usa el puntero en el centro del objetivo. El clic simple en `ref` o selector CSS usa el DOM. En las demás rutas usa `element_click` de WebDriver, por ID o tras buscar el elemento.
- **Límite** Rechaza la falta de destino o botón inválido. La ruta por `element_id` aislado no envía botón, modificadores ni recuento al comando `element_click`.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2420-L2443) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L10174-L10368)

### `type_text`

- **Entradas** `tab_id entero`, `text texto`, `ref? texto`, `selector? texto`, `element_id? texto`, `clear? bool`, `strategy? texto{css selector, xpath, link text, partial link text, tag name}="css selector"`, `use_keyboard? bool`
- **Al omitir argumentos** `clear=false`, `strategy="css selector"`, `use_keyboard=false`.
- **Acceso** Mutación, vista permitida y control de salida al origen.
- **Efecto** Sin destino usa el teclado sobre el foco actual. Con `use_keyboard=true` y `ref` o `selector`, resuelve y enfoca el destino antes de usar el teclado. Fuera de esas rutas, `ref` modifica el DOM y emite `input` y `change`. Si no hay `ref`, usa `element_id` o busca por `selector` y `strategy` para ejecutar `element_send_keys` en WebDriver. `element_id` por sí solo sigue esta última ruta incluso con `use_keyboard=true`.
- **Límite** Requiere el campo `text` de tipo cadena. Admite la cadena vacía. Falla si el selector no se resuelve o la coincidencia carece de identificador.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2445-L2458) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L10370-L10506)

### `get_page_snapshot`

- **Entradas** `tab_id entero`, `max_elements? entero(1..500)=150`, `include_text? bool`, `root_selector? texto`, `diff? bool`
- **Al omitir argumentos** `max_elements=150`, `include_text=true`, `diff=false`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** La aplicación limita `max_elements` a 500. En el script un cero se interpreta como 150. Mantiene una sola base por pestaña. Cada captura válida la reemplaza, incluso con `diff=false`. Para comparar deben coincidir URL y `root_selector` con la captura anterior. El extracto de texto, si se pide, recorre el cuerpo del documento y se limita a 2 000 unidades UTF-16.
- **Límite** Sin base compatible, `diff=true` devuelve la captura con `diff_mode=false` y `diff_baseline_reset=true`. Alternar raíces A → B → A reinicia dos veces. Un selector sin coincidencias devuelve error antes de actualizar la base.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2460-L2470) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L10547-L10909)

### `get_page_markdown`

- **Entradas** `tab_id entero`, `root_selector? texto`, `main_content_only? bool`, `include_links? bool`, `include_images? bool`, `max_chars? entero(500..200000)=40000`
- **Al omitir argumentos** `main_content_only=true`, `include_links=true`, `include_images=false`, `max_chars=40000`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Convierte el contenido seleccionado a Markdown. Ajusta `max_chars` al intervalo 500–200 000 antes de pasarlo al documento.
- **Límite** La vista inaccesible o en cuarentena impide la extracción.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2472-L2483) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11137-L11180)

### `press_key`

- **Entradas** `tab_id entero`, `key texto`, `ref? texto`, `selector? texto`, `modifiers? lista(texto)`
- **Acceso** Mutación, vista autorizada y control de salida al origen.
- **Efecto** Si hay `ref` o `selector`, resuelve el destino y solicita el foco. Sin ellos usa el foco actual. Presiona los modificadores, pulsa la tecla y libera los modificadores en orden inverso. Devuelve `pressed`.
- **Límite** Falla si falta la tecla o el destino no se puede resolver.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2485-L2493) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11182-L11251)

### `scroll`

- **Entradas** `tab_id entero`, `direction? texto{down, up, top, bottom}="down"`, `amount? entero(0..10000)=600`, `ref? texto`, `selector? texto`
- **Al omitir argumentos** `direction="down"`, `amount=600`.
- **Acceso** Mutación permitida.
- **Efecto** Desplaza la ventana o el objetivo e informa la posición.
- **Límite** Un error de resolución del objetivo interrumpe la operación.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2495-L2503) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11253-L11308)

### `wheel`

- **Entradas** `tab_id entero`, `x? entero`, `y? entero`, `ref? texto`, `selector? texto`, `delta_x? entero(-10000..10000)=0`, `delta_y? entero(-10000..10000)=0`, `modifiers? lista(texto)`, `duration_ms? entero(0..2000)=0`
- **Al omitir argumentos** `delta_x=0`, `delta_y=0`, `duration_ms=0`.
- **Acceso** Mutación en una vista visible.
- **Efecto** Envía una acción de rueda e informa sus desplazamientos. El valor de `duration_ms` se limita a 2 000 ms.
- **Límite** Rechaza ambos deltas en cero.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2505-L2521) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11310-L11376)

### `hover`

- **Entradas** `tab_id entero`, `ref? texto`, `selector? texto`, `x? entero`, `y? entero`
- **Acceso** Mutación y comprobación de visibilidad según la ruta.
- **Efecto** Mueve el puntero al objetivo y devuelve hovered.
- **Límite** Necesita una referencia, selector o ambas coordenadas.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2523-L2538) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11378-L11450)

### `drag`

- **Entradas** `tab_id entero`, `from_ref? texto`, `from_selector? texto`, `from_x? entero`, `from_y? entero`, `to_ref? texto`, `to_selector? texto`, `to_x? entero`, `to_y? entero`, `delta_x? entero`, `delta_y? entero`, `steps? entero(1..60)=10`, `duration_ms? entero(0..5000)=250`, `modifiers? lista(texto)`
- **Al omitir argumentos** `steps=10`, `duration_ms=250`.
- **Acceso** Mutación y vista visible. Aplica el control de salida al origen.
- **Efecto** Resuelve extremos y arrastra el puntero. Devuelve `dragged` con origen y destino. Ajusta `steps` a 1–60 y limita `duration_ms` a 5 000 ms.
- **Límite** Falla si faltan el origen o un destino expresable como objetivo o desplazamiento.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2540-L2571) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11452-L11643)

### `upload_file`

- **Entradas** `tab_id entero`, `ref? texto`, `selector? texto`, `element_id? texto`, `path? texto`, `paths? lista(texto)`
- **Acceso** Mutación, rutas permitidas y autorización del origen efectivo.
- **Efecto** Asigna uno o varios archivos al control e informa la cantidad.
- **Límite** Rechaza la ausencia de destino o de archivos y la denegación del usuario.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2573-L2600) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L11832-L12038)

### `list_upload_files`

- **Entradas** Sin parámetros.
- **Acceso** Se limita al directorio de carga configurado.
- **Efecto** Enumera hasta 200 nombres con sus tamaños. Informa directorio y configuración.
- **Límite** Omite enlaces, nombres ocultos y entradas ajenas a archivos normales.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2602-L2605) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12040-L12089)

### `select_option`

- **Entradas** `tab_id entero`, `ref? texto`, `selector? texto`, `value? texto`, `label? texto`, `index? entero(0..10000)`
- **Acceso** Mutación permitida. Aplica el control de salida al origen.
- **Efecto** En un selector HTML elige por valor, etiqueta o índice y dispara los eventos de edición.
- **Límite** Falla si el objetivo es de otro tipo o falta una opción coincidente.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2607-L2616) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12091-L12142)

### `wait_for`

- **Entradas** `tab_id entero`, `ref? texto`, `selector? texto`, `text? texto`, `timeout_ms? entero(100..60000)=10000`
- **Al omitir argumentos** `timeout_ms=10000`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Comprueba la condición. Si se satisface devuelve `satisfied=true` y la URL. Mientras sigue pendiente programa una nueva comprobación tras 150 ms.
- **Límite** Exige referencia, selector o texto. Limita la espera a 100–60 000 ms. Si la condición sigue sin cumplirse al comprobar el vencimiento devuelve error con el motivo o `Timed out waiting for condition`.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2618-L2625) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12144-L12283)

## Notificaciones, red y ejecución

### `list_notifications`

- **Entradas** `tab_id? entero`, `origin? texto`, `limit? entero(1..200)=50`, `clear? bool`
- **Al omitir argumentos** `limit=50`, `clear=false`.
- **Acceso** Rechaza la pausa, un filtro de origen inválido o un `tab_id` explícito sin lectura o en cuarentena. Con o sin ese filtro, cada entrada debe tener pestaña, permiso de lectura vigente, ausencia de cuarentena y origen permitido.
- **Efecto** Ajusta `limit` a 1–200 y devuelve las coincidencias más recientes. Con `clear` elimina todas las coincidencias aunque la respuesta sea más corta.
- **Límite** Sin `tab_id`, una entrada sin permiso se omite. Una lista vacía puede reflejar el filtro de acceso actual.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2627-L2644) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12429-L12499)

### `wait_for_notification`

- **Entradas** `tab_id? entero`, `origin? texto`, `title_contains? texto`, `body_contains? texto`, `event_type? texto{shown, clicked, closed}`, `timeout_ms? entero(100..60000)=10000`
- **Al omitir argumentos** `timeout_ms=10000`.
- **Acceso** Comprueba pausa y, si hay pestaña explícita, acceso de lectura y cuarentena. Al llegar un evento comprueba también su pestaña y origen.
- **Efecto** Espera una notificación nueva. No busca en el historial. Compara el tipo y el origen normalizado, y busca las cadenas de título y cuerpo sin distinguir mayúsculas. Una misma entrada puede completar varias esperas.
- **Límite** Rechaza un origen inválido y limita la espera a 100–60 000 ms. Al vencer devuelve `Timed out waiting for browser notification`.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2646-L2679) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12501-L12542)

### `get_console_logs`

- **Entradas** `tab_id entero`, `limit? entero(1..200)=100`, `clear? bool`
- **Al omitir argumentos** `limit=100`, `clear=false`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Devuelve las últimas entradas de consola y su cantidad, con `limit` ajustado a 1–200. Con `clear=true` vacía todo el registro de la pestaña aunque la respuesta sea más corta.
- **Límite** Deniega el acceso a la consola de una vista en cuarentena.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2681-L2689) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12544-L12586)

### `get_network_requests`

- **Entradas** `tab_id entero`, `limit? entero(1..200)=100`, `clear? bool`, `only_errors? bool`
- **Al omitir argumentos** `limit=100`, `clear=false`, `only_errors=false`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación.
- **Efecto** Devuelve metadatos con `limit` ajustado a 1–200. `only_errors` incluye errores registrados o un estado HTTP de 400 en adelante. Con `clear` vacía el registro de la pestaña, incluso al filtrar.
- **Límite** Rechaza una vista en cuarentena.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2691-L2700) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12588-L12650)

### `capture_network_response`

- **Entradas** `tab_id entero`, `request_id? entero`, `url_contains? texto`, `method? texto`, `label? texto`, `only_2xx? bool`
- **Al omitir argumentos** `only_2xx=true`.
- **Acceso** Requiere permiso de lectura. La cuarentena de secretos bloquea la operación. Exige URL admitida, origen autorizado, respuesta final expuesta y el mismo documento superior activo.
- **Efecto** Busca desde la entrada más reciente una respuesta terminada con cuerpo. Usa `application/octet-stream` si falta el tipo. La guarda como artefacto e indica si el cuerpo estaba truncado.
- **Límite** Falla sin respuesta compatible con los filtros.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2702-L2718) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12719-L12874)

### `add_network_rule`

- **Entradas** `tab_id entero`, `url_pattern texto`, `action texto{block, fulfill, modify_headers}="block"`, `id? texto`, `methods? lista(texto)`, `status_code? entero(100..599)=200`, `content_type? texto`, `body? texto`, `headers? objeto`
- **Acceso** Mutación, acceso completo de pestaña y contenedor, aprobación en la vista y revalidación.
- **Efecto** Registra la regla para el documento e informa `rule_count`. Con `fulfill` sin `status_code` usa 200. Un código aportado se limita al intervalo 100 a 599.
- **Límite** Con **128 reglas activas** en el navegador, solo permite reemplazar una regla con el mismo `tab_id` e `id`. También rechaza un cuerpo mayor de 2 MiB o el cambio de documento durante la aprobación.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2720-L2728) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L12962-L13078)

### `list_network_rules`

- **Entradas** `tab_id entero`
- **Acceso** Lectura y acceso completo en ambos ámbitos.
- **Efecto** Lista las reglas de la pestaña e indica la cantidad.
- **Límite** Deniega acceso insuficiente aunque se pueda leer el contenido.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2730-L2736) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13080-L13103)

### `clear_network_rules`

- **Entradas** `tab_id entero`, `rule_id? texto`
- **Acceso** Mutación y acceso completo en ambos ámbitos.
- **Efecto** Borra una regla o todas las de la pestaña e informa cuántas quedan.
- **Límite** Deniega el borrado sin acceso completo.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2738-L2745) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13105-L13137)

### `eval_js`

- **Entradas** `tab_id entero`, `script texto`
- **Acceso** Requiere habilitación explícita, mutación y control de salida al origen. Comprueba la cuarentena antes de la autorización y después, antes de ejecutar.
- **Efecto** Ejecuta el script dentro de una función asíncrona. Devuelve `value` y convierte `undefined` en `null`. Depura el resultado.
- **Límite** Está deshabilitado de origen. El temporizador del script usa 10 segundos. Si gana la carrera, el error es `Script execution timed out after 10000ms`. También propaga excepciones y errores de WebDriver.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2747-L2754) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13139-L13186)

### `take_screenshot`

- **Entradas** `tab_id entero`, `redact_media? bool`
- **Al omitir argumentos** `redact_media=false`.
- **Acceso** Requiere capturas habilitadas, lectura, visibilidad y ausencia de cuarentena.
- **Efecto** Devuelve PNG en base64 y metadatos. La política puede forzar ocultar contenido multimedia.
- **Límite** Si no puede comprobar la ocultación exigida, rechaza la captura.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2756-L2763) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13188-L13378)

## Flujos guardados

### `list_flows`

- **Entradas** Sin parámetros.
- **Acceso** Almacén de flujos del navegador, sin pestaña como parámetro.
- **Efecto** Entrega resúmenes de flujos guardados.
- **Límite** Sin definiciones devuelve la colección vacía.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2765-L2768) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13380-L13389)

### `get_flow`

- **Entradas** `flow_id texto`
- **Acceso** Busca por identificador en el almacén.
- **Efecto** Devuelve la definición serializada.
- **Límite** Falla si el flujo no existe.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2770-L2776) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13391-L13399)

### `save_flow`

- **Entradas** `flow objeto`
- **Acceso** Acepta `flow` como objeto o texto JSON de objeto. Valida la definición y la propiedad de una extensión existente.
- **Efecto** Guarda y devuelve la definición.
- **Límite** Si no se obtiene un objeto devuelve `Missing object parameter 'flow'`. Impide sobrescribir un flujo de extensión por esta vía.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2789-L2795) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13401-L13423)

### `delete_flow`

- **Entradas** `flow_id texto`
- **Acceso** Comprueba existencia y delega el borrado en el almacén.
- **Efecto** Elimina la definición e informa deleted y flow_id.
- **Límite** Puede fallar por ausencia o por rechazo del almacén.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2797-L2803) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13425-L13440)

### `run_flow`

- **Entradas** `flow_id? texto`, `flow? objeto`, `tab_id? entero`, `variables? objeto`, `open_new_tab? bool`, `wait? bool`, `close_tab_on_finish? bool`
- **Al omitir argumentos** `open_new_tab=true`, `wait=true`, `close_tab_on_finish=false`.
- **Acceso** Comprueba pausa y mutación cuando se aporta una pestaña. Acepta `flow` como objeto o texto JSON de objeto. La definición en línea tiene prioridad sobre `flow_id`.
- **Efecto** Con `wait=false` responde con `started=true`, `run_id`, `status=running` y, si está disponible, `tab_id`. Con `wait=true` devuelve el registro final. Un estado diferente de `passed`, como `failed` o `cancelled`, produce `isError=true`.
- **Límite** Sin objeto interpretable intenta usar `flow_id`. Una definición en línea que es objeto pero falla la validación detiene la ejecución. Un fallo al iniciar devuelve error de herramienta en las dos modalidades. El resultado `running` solo confirma el inicio.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2805-L2819) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13442-L13523)

### `list_flow_runs`

- **Entradas** `flow_id? texto`, `limit? entero`
- **Al omitir argumentos** `limit=20`.
- **Acceso** Comprueba pausa y filtra por lectura y cuarentena de las pestañas asociadas.
- **Efecto** Lista las ejecuciones accesibles y depura el resultado.
- **Límite** Una ejecución filtrada puede quedar fuera de la respuesta.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2821-L2828) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13525-L13544)

### `get_flow_run`

- **Entradas** `run_id texto`
- **Acceso** Comprueba pausa y, cuando hay pestaña, lectura y cuarentena.
- **Efecto** Obtiene y depura el estado de una ejecución por su ID.
- **Límite** Falla si se desconoce la ejecución o se perdió el acceso.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2830-L2836) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13546-L13569)

### `cancel_flow_run`

- **Entradas** `run_id texto`
- **Acceso** Requiere una ejecución activa en el ejecutor.
- **Efecto** Solicita cancelarla y devuelve cancelled y run_id al aceptarla.
- **Límite** Rechaza un ID que no identifica una ejecución activa.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2838-L2844) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13571-L13581)

## Extensiones

### `list_extensions`

- **Entradas** Sin parámetros.
- **Acceso** Inicializa el gestor y consulta el almacén de extensiones.
- **Efecto** Entrega la colección serializada.
- **Límite** Una colección vacía es válida.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2846-L2849) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13583-L13592)

### `install_unpacked_extension`

- **Entradas** `path texto`
- **Acceso** Requiere instalación habilitada, automatización activa y aprobación humana.
- **Efecto** Instala desde la ruta y deja pendiente la aprobación para habilitarla.
- **Límite** Falla con la instalación desactivada o la solicitud rechazada.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2851-L2857) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13594-L13629)

### `set_extension_enabled`

- **Entradas** `extension_id texto`, `enabled bool`
- **Acceso** Habilitar una extensión inactiva exige aprobación. Deshabilitarla o mantenerla activa usa la ruta directa.
- **Efecto** Actualiza y devuelve la extensión.
- **Límite** Falla si cambió durante la aprobación o si falta.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2859-L2866) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13631-L13687)

### `reload_extension`

- **Entradas** `extension_id texto`
- **Acceso** Usa el gestor y la definición identificada en el almacén.
- **Efecto** Recarga y devuelve la información actualizada.
- **Límite** Informa el error de recarga del almacén.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2868-L2874) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13689-L13702)

### `remove_extension`

- **Entradas** `extension_id texto`
- **Acceso** Usa el gestor y el identificador en el almacén.
- **Efecto** Elimina la extensión e informa el ID retirado.
- **Límite** Propaga el fallo de eliminación del almacén.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2876-L2882) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13704-L13715)

### `inject_extension`

- **Entradas** `extension_id texto`, `tab_id? entero`
- **Acceso** Requiere una vista de automatización y permiso de mutación.
- **Efecto** Inyecta la extensión en la vista y comunica los grupos inyectados.
- **Límite** Falla si la vista no existe o no se permite MCP.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2884-L2896) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13717-L13747)

## WebMCP

### `list_page_tools`

- **Entradas** `tab_id entero`, `include_declarative? bool=true`
- **Al omitir argumentos** `include_declarative=true`.
- **Acceso** Requiere lectura WebMCP en una vista permitida. La cuarentena de secretos bloquea la operación.
- **Efecto** Inspecciona herramientas de la página. Puede incluir las declarativas.
- **Límite** La cuarentena impide la inspección.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2898-L2905) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13790-L13827)

### `call_page_tool`

- **Entradas** `tab_id entero`, `name texto`, `arguments? objeto`, `confirm_consequential? bool=false`
- **Al omitir argumentos** `confirm_consequential=false`.
- **Acceso** Mutación WebMCP, política, integridad y documento vigente. El indicador del cliente no sustituye la autorización humana aplicable. Acepta `arguments` como objeto o texto JSON de objeto. Omitido o nulo equivale a `{}`. Rechaza otros valores.
- **Efecto** Inspecciona e invoca la herramienta de la página y depura el resultado.
- **Límite** Falla si falta la herramienta o cambió el documento durante la inspección.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2907-L2930) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L14014-L14360)

## Artefactos y descargas

### `capture_tab_artifact`

- **Entradas** `tab_id entero`, `kind? texto{markdown, text, webmcp_tool, screenshot}`, `label? texto`, `root_selector? texto`, `main_content_only? bool=true`, `include_links? bool=true`, `max_chars? entero=200000`, `tool_name? texto`, `arguments? objeto`, `redact_media? bool=false`
- **Al omitir argumentos** `main_content_only=true`, `include_links=true`, `redact_media=false`, `kind="markdown"`, `max_chars=200000`.
- **Acceso** Aplica la política del tipo elegido. WebMCP y captura de pantalla usan sus rutas propias. Acepta `arguments` como objeto o texto JSON de objeto. Omitido o nulo equivale a `{}`. Rechaza otros valores.
- **Efecto** Conserva Markdown, texto, resultado de herramienta o PNG. Devuelve metadatos. Recorta texto a 2 MiB por caracteres UTF-8 completos y rechaza binarios de más de 8 MiB.
- **Límite** El despacho rechaza `max_chars` fuera de 500–2 000 000. `webmcp_tool` exige herramienta. Una captura puede fallar al cambiar el documento.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3097-L3156) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L14769-L15030)

### `list_tab_artifacts`

- **Entradas** `source_container? texto`
- **Acceso** Comprueba pausa, cuarentena y política del contenedor de origen.
- **Efecto** Enumera los metadatos de artefactos permitidos con filtro de origen opcional.
- **Límite** Omite los artefactos en cuarentena o de origen denegado.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3158-L3168) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15032-L15051)

### `clear_tab_artifacts`

- **Entradas** `artifact_id? texto`
- **Acceso** Comprueba pausa. Opera sobre la colección compartida.
- **Efecto** Retira el ID indicado y sus accesos de vista previa. Sin ID o con cadena vacía borra todos.
- **Límite** Un ID concreto ausente puede comunicar cero eliminados.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3170-L3180) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15053-L15079)

### `open_artifact_preview`

- **Entradas** `artifact_id texto`, `activate? bool`, `wait_for_load? bool`
- **Al omitir argumentos** `activate=true`, `wait_for_load=true`.
- **Acceso** Comprueba pausa, modo general, cupo de pestañas y política de origen. Rechaza el modo exclusivo WebMCP, los artefactos en cuarentena y los tipos MIME sin vista previa.
- **Efecto** Abre la vista previa local en una pestaña de solo lectura y devuelve su URL. Al llegar a 64 accesos temporales retira el más antiguo antes de registrar otro.
- **Límite** Falla si falta el artefacto, no se puede resolver el contenedor de destino, iniciar el servicio local o abrir la pestaña. Los tipos admitidos se enumeran en la sección de vista previa.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3266-L3274) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16147-L16281)

### `list_downloads`

- **Entradas** `status? texto{in_progress, paused, completed, canceled, failed}`, `container_id? texto`, `limit? entero(1..200)=50`
- **Al omitir argumentos** `limit=50`.
- **Acceso** Aplica la política del contenedor y de cada descarga.
- **Efecto** Lista los registros permitidos e informa el total coincidente antes del límite.
- **Límite** El despacho rechaza un filtro de estado desconocido o un `limit` fuera de 1–200.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3182-L3209) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15426-L15473)

### `wait_for_download`

- **Entradas** `download_id? entero`, `filename_contains? texto`, `container_id? texto`, `since_ms? entero`, `timeout_ms? entero(100..60000)=30000`
- **Al omitir argumentos** `timeout_ms=30000`.
- **Acceso** Comprueba el contenedor y el acceso a la descarga.
- **Efecto** Con ID comprueba el estado de la descarga. Sin ID y con `since_ms` busca la coincidencia terminal más reciente desde ese instante. Un estado terminal también puede ser de fallo. Sin resultado inmediato queda esperando.
- **Límite** El despacho rechaza `timeout_ms` fuera de 100–60 000 ms. Un ID inaccesible falla. Al vencer el plazo devuelve `Timed out waiting for download`.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3211-L3249) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15475-L15584)

### `capture_download_artifact`

- **Entradas** `download_id entero`, `label? texto`
- **Acceso** Exige una descarga accesible, completada y un archivo regular sin enlaces.
- **Efecto** Lee su contenido en un artefacto binario e informa metadatos.
- **Límite** Rechaza un destino ausente, enlazado o superior a 8 MiB.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3251-L3264) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15586-L15732)

### `manage_download`

- **Entradas** `download_id entero`, `action texto{pause, resume, cancel}`
- **Acceso** Exige permiso de modificación y estado compatible con la acción.
- **Efecto** Pausa, reanuda o cancela. Vuelve a consultar la descarga.
- **Límite** Impide pausar una descarga sin capacidad de reanudación.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3276-L3285) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L15734-L15794)

## Manifiestos y habilidades

### `inspect_site_manifests`

- **Entradas** `tab_id entero`, `include_content? bool=true`, `max_bytes_per_manifest? entero=16384`
- **Al omitir argumentos** `include_content=true`, `max_bytes_per_manifest=16384`.
- **Acceso** Requiere lectura y origen HTTP o HTTPS válido. La cuarentena de secretos bloquea la operación.
- **Efecto** Sondea `/llms.txt`, `/agents.txt`, `/.well-known/agents.txt`, `/skills.txt` y `/prompts.md`. El despacho y la aplicación ajustan `max_bytes_per_manifest` al intervalo 1 024–65 536 bytes. La importación requiere revisión manual.
- **Límite** Falla con un origen incompatible o respuesta inesperada.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2932-L2940) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L13829-L14012)

### `list_skills`

- **Entradas** `tab_id? entero`, `url? texto`, `include_disabled? bool=false`
- **Al omitir argumentos** `include_disabled=false`.
- **Acceso** Con pestaña exige lectura y prioriza su URL. El filtro explícito acepta HTTP y HTTPS.
- **Efecto** Lista las habilidades y sus reglas de coincidencia.
- **Límite** Rechaza un filtro de URL inválido.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2942-L2959) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16587-L16632)

### `read_skill`

- **Entradas** `name? texto`, `uri? texto`, `file? texto`
- **Acceso** Valida nombre o URI, ruta relativa segura y habilidad habilitada.
- **Efecto** Lee la habilidad o un recurso de apoyo con tipo, tamaño y huella.
- **Límite** Falla si está deshabilitada, falta o la ruta es inválida.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2961-L2987) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16634-L16702)

### `save_skill`

- **Entradas** `skill objeto`
- **Acceso** Requiere habilitación expresa de escritura y una definición válida.
- **Efecto** Persiste la habilidad y devuelve sus datos.
- **Límite** Escritura deshabilitada de origen. Una definición inválida falla.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2989-L2995) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16704-L16728)

### `delete_skill`

- **Entradas** `name texto`
- **Acceso** Requiere habilitación expresa de escritura.
- **Efecto** Elimina por nombre y comunica deleted.
- **Límite** Falla si se prohíbe la escritura o falla el almacén.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2997-L3003) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16730-L16746)

## Credenciales

### `list_credentials`

- **Entradas** `tab_id? entero`
- **Acceso** Bóveda desbloqueada y, con pestaña, lectura permitida.
- **Efecto** Devuelve metadatos. La pestaña filtra por URL y contenedor.
- **Límite** Falla si la bóveda está bloqueada.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3005-L3014) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16748-L16783)

### `fill_credential`

- **Entradas** `tab_id entero`, `credential_id texto`, `field texto{username, password, totp}`, `ref? texto`, `selector? texto`
- **Acceso** Mutación, origen y contenedor válidos. Contraseña y TOTP requieren aprobación.
- **Efecto** Intenta rellenar el campo. Al resolver la contraseña o el TOTP marca la vista antes de intentar el relleno. Un error posterior no revierte la cuarentena.
- **Límite** Aborta si cambian el origen o el contenedor durante la aprobación. La falta del campo o un tipo de destino incompatible puede causar un error después de la marca.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3016-L3043) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L16880-L17000)

### `login_with_credential`

- **Entradas** `tab_id entero`, `credential_id texto`, `username_ref? texto`, `username_selector? texto`, `password_ref? texto`, `password_selector? texto`, `totp_ref? texto`, `totp_selector? texto`, `submit_ref? texto`, `submit_selector? texto`, `wait_for_navigation? bool=true`
- **Al omitir argumentos** `wait_for_navigation=true`.
- **Acceso** Mutación, documento, origen, contenedor y aprobación de envío.
- **Efecto** Al resolver la contraseña o el TOTP marca la vista antes de buscar los campos. Un error posterior no revierte la cuarentena. Tras el envío devuelve `submitted`, `navigated` y `quarantined`. La navegación por sí sola no certifica el acceso a la cuenta.
- **Límite** Aborta ante cambios durante la aprobación. Al vencer la espera de 4 segundos tras el envío responde con `navigated=false`. Un cierre o una denegación durante la espera se propagan como error.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L3045-L3095) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L17002-L17261)

## Escritorio Unkernel

### `get_guest_screen`

- **Entradas** Sin parámetros.
- **Acceso** Escritorio integrado activo y visible. Se revalida el documento.
- **Efecto** Devuelve PNG con dimensiones y marca visual de contenido no confiable.
- **Límite** Rechaza argumentos, cambio de tamaño o respuesta codificada mayor de 8 MiB.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2203-L2211) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L9935-L10057)

### `click_guest_screen`

- **Entradas** `x entero(0..2147483647)`, `y entero(0..2147483647)`
- **Acceso** Escritorio activo y visible. Revalida el documento.
- **Efecto** Transforma las coordenadas por la escala y entrega el clic. Informa delivered.
- **Límite** Rechaza puntos fuera de la captura o argumentos adicionales.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2203-L2211) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L9935-L10057)

### `type_guest_text`

- **Entradas** `text texto(1..256)`
- **Acceso** Escritorio activo y visible. Revalida el documento.
- **Efecto** Entrega al foco entre 1 y 256 bytes UTF-8 de texto permitido.
- **Límite** Rechaza controles, el intervalo privado indicado por el código y el exceso de bytes.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2203-L2211) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L9935-L10057)

### `press_guest_key`

- **Entradas** `key texto{Enter, Backspace, Delete, Tab, Escape, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End}`
- **Acceso** Escritorio activo y visible. Revalida el documento.
- **Efecto** Entrega una sola tecla admitida para navegación o edición.
- **Límite** Rechaza una tecla fuera del conjunto o una solicitud con datos extra.
- [Despacho](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2203-L2211) · [Implementación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L9935-L10057)

## Cómo reproducir el listado

En un directorio de compilación separado de la revisión citada, compilá esta unidad con los mismos encabezados, definiciones y dependencias que `MCPServer.cpp`. La inclusión directa permite consultar el constructor interno estático. Conservá el archivo fuente original intacto, sin enlazar de nuevo su objeto en esta unidad. El programa escribe tres líneas JSON, una por configuración. Funciona sin iniciar una sesión de navegador.

```cpp
#include "Libraries/LibMCP/MCPServer.cpp"
#include <cstdio>
int main()
{
    for (int mode = 0; mode < 3; ++mode) {
        auto result = AK::JsonValue { MCP::build_tool_definitions(mode > 0, mode == 2) }.serialized();
        auto bytes = result.bytes();
        std::fwrite(bytes.data(), 1, bytes.size(), stdout);
        std::putchar('\n');
    }
    return 0;
}
```

Desde la raíz del repositorio, con las tres líneas guardadas en UTF-8, ejecutá `python -m knowledge.checks.test_operations --export listado.jsonl`. El cotejo abarca las firmas que se muestran arriba, incluidas las propiedades anidadas. Es una comprobación adicional a las pruebas sin compilador. Para el protocolo real con delegado de pruebas, la suite de origen incluye [la negociación y los esquemas](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestMCPAutomation.cpp#L1498-L1790) y [la restricción WebMCP](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestMCPAutomation.cpp#L3977-L4025).
