# Capacidades actuales de Ladybird Agentic

**Corte del 4 de diciembre de 2026.** Este documento describe el código de `main` en la revisión `4a0961d57e2`. Ladybird se encuentra en prealfa y está dirigido a desarrolladores. [Revisión de referencia](https://github.com/MauricioPerera/ladybird-agentic/commit/4a0961d57e2ebd6cf39357cfbf4ff7e333666208) · [Estado del navegador](../README.md#ladybird)

## Navegación y plataformas

El navegador usa un motor web propio, con LibWeb para renderizado, LibJS para JavaScript y LibWasm para WebAssembly. La interfaz permite navegar en pestañas, consultar el historial, descargar archivos y gestionar permisos de sitios. La arquitectura separa el renderizado del resto del navegador en procesos. [Arquitectura del navegador](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/ProcessArchitecture.md) · [Funciones del fork](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/ForkArchitectureAndCapabilities.md)

| Plataforma | Disponibilidad y alcance |
| --- | --- |
| Linux | Navegador disponible. Aislamiento del renderizador con seccomp y Landlock. La integración de accesibilidad documentada usa AT-SPI2 y Orca. |
| macOS | Navegador disponible. Aislamiento del renderizador con Seatbelt e integración documentada con VoiceOver. |
| Windows nativo | Navegador disponible. El aislamiento del renderizador está pendiente. La grabación nativa de pestañas está disponible en esta plataforma. |
| Windows mediante WSL2 | El navegador usa el aislamiento del renderizador de Linux. |

[Plataformas y aislamiento](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/README.md#L14-L38) · [Lectores de pantalla](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/ScreenReaderSupport.md) · [Grabador de pestaña](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/UI/Qt/TabRecorder.cpp#L692-L700)

LibMedia reproduce audio y vídeo. El navegador también implementa WebRTC para conexiones en tiempo real. Los códecs y la disponibilidad de envío y recepción de vídeo dependen de la plataforma. La grabación nativa de pestañas en Windows produce segmentos MP4. [Canal de reproducción](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/MediaPipelineDesign.md) · [WebRTC y grabación](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/ForkArchitectureAndCapabilities.md#6-real-time-media-webrtc-and-segmented-mp4-tab-recording)

### JSPI experimental y Unkernel en una pestaña

En Windows x86-64, `LADYBIRD_EXPERIMENTAL_JSPI=1` habilita `WebAssembly.Suspending` y `WebAssembly.promising`. El intérprete de LibWasm permite suspender una invocación mientras una importación de JavaScript espera una promesa y reanudarla cuando se resuelve. JSPI está desactivado por defecto. [Alcance y activación](ExperimentalWasmJspi.es.md)

El prototipo ejecuta Unkernel en un Worker de una pestaña de Ladybird. La integración con MCP y el bus de artefactos se ofrece mediante el sidecar de Unkernel para Node.js. [Guía del sidecar](../Tools/UnkernelSandboxMCP/README.md)

## Automatización con MCP y WebMCP

| Capacidad | Funcionamiento y requisitos |
| --- | --- |
| Control nativo por MCP | Al habilitar el servidor local, un cliente autenticado puede abrir y cambiar de pestaña, navegar, leer el DOM o recibir contenido en Markdown, enviar entradas y gestionar descargas según los permisos concedidos. La evaluación de JavaScript requiere habilitación adicional. |
| Acceso por pestaña | El usuario puede pausar el acceso y elegir entre bloqueado, solo lectura, mismo origen, solo WebMCP o completo. La política del contenedor limita el nivel que puede conceder una pestaña. |
| Herramientas de página con WebMCP | Una página puede registrar herramientas para que un cliente autorizado las descubra y solicite su ejecución. En la interfaz gráfica, la confirmación nativa muestra qué llamada se va a autorizar. La invocación está vinculada al documento activo. |
| Flujos declarativos | FlowRunner guarda y ejecuta secuencias JSON reutilizables desde `about:flows` o MCP. Admite navegación, esperas, extracción, capturas y operaciones con archivos sujetas a permiso. Registra el estado y los resultados de la ejecución y permite cancelarla. |
| Guías para agentes | Las guías locales en archivos `SKILL.md` se gestionan en `about:skills` y pueden asociarse a URLs. El contenido de los manifiestos obtenidos de sitios se trata como datos externos y no se instala automáticamente. |

[Servidor MCP y sus herramientas](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibMCP/MCPServer.cpp) · [Controles de acceso](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/UI/Qt/MCPBanner.cpp#L31-L49) · [FlowRunner](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Automation/README.md) · [Guías integradas](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Skills/SkillStore.cpp)

El servidor MCP ofrece suscripciones SSE para eventos de notificaciones y descargas. El repositorio también documenta un modo sin interfaz gráfica en Linux. [Eventos MCP](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibMCP/MCPServer.cpp#L1857) · [Modo sin interfaz](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/FORK.md#quickstart--cli-flags)

## Contenedores y credenciales

Los contenedores separan cookies, almacenamiento web y permisos. El navegador incluye contenedores predefinidos y permite crear otros persistentes. Con la configuración predeterminada, las pestañas que abre MCP sin un contenedor explícito usan uno efímero, con cookies y almacenamiento web en memoria. El cierre de la sesión elimina sus pestañas efímeras. La caché HTTP de esas pestañas sigue la política de las pestañas ordinarias. [Almacén de contenedores](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/ContainerStore.cpp#L59-L73) · [Cierre de sesión MCP](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Application.cpp#L7660) · [Configuración predeterminada de MCP](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibMCP/MCPServer.cpp#L1857)

La bóveda cifra credenciales y permite completar formularios bajo las reglas del sitio y del contenedor. Para usar una credencial desde MCP, el navegador aplica su política de aprobación y realiza el llenado sin devolver el secreto en la respuesta. [Almacén de la bóveda](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Vault/VaultStore.cpp) · [Uso de credenciales desde MCP](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibMCP/MCPServer.cpp#L1857)

## App Mode y extensiones

**App Mode** abre aplicaciones web locales o de un origen remoto en una ventana dedicada. El manifiesto `ladybird-app.json` declara la política de red, el acceso MCP y los servicios autorizados. Para las aplicaciones locales, el navegador sirve los archivos en loopback y ofrece el puente `window.ladybirdApp`, con almacenamiento SQLite por perfil de cuenta y acceso al directorio de datos de la aplicación. También admite disparadores por intervalo, cron y webhook local. Los servicios se configuran con sus propios orígenes, permisos y contenedores. [Manifiesto, perfiles y API de App Mode](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/AppMode.md)

**Extensiones.** La compatibilidad parcial con Manifest V3 permite cargar extensiones desempaquetadas, inyectar scripts de contenido, usar `storage.local` y aplicar reglas compatibles de bloqueo y excepción de `declarativeNetRequest`. Los scripts usan un contexto JavaScript propio de cada extensión. El soporte de `action` se limita a metadatos y validación del archivo del popup. El uso de `host_permissions` se limita a validar y mostrar la declaración del manifiesto. [Alcance de Manifest V3](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Extensions/README.md#2-supported-mv3-manifest-subset) · [Selección del contexto JavaScript](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Services/WebContent/WebDriverConnection.cpp#L2147-L2171)

### Flow Studio

Flow Studio es un editor visual de App Mode para grabar y ejecutar flujos sobre pestañas de servicios autenticados. Cada servicio se configura con sus orígenes, permisos y contenedor. Combina pasos del navegador con condiciones, bucles, transformaciones aisladas y aprobaciones humanas. Admite disparadores programados y webhooks locales, intercambio de flujos mediante FlowPacks y herramientas WebMCP para consultar y ejecutar flujos. [Guía de Flow Studio](../Examples/FlowStudioApp/README.md)

- **Secretos y resultados.** La sustitución de secretos se limita a los campos compatibles de pasos HTTP y del navegador. Flow Studio enmascara los valores conocidos en resultados, errores y salidas fijadas antes de guardarlos o devolverlos mediante WebMCP. También enmascara las salidas fijadas al exportar un FlowPack.
- **Salidas fijadas.** Al migrar un perfil antiguo, Flow Studio retira las salidas fijadas del formato anterior. Las salidas seguras creadas con la revisión 2 se conservan al actualizar y reiniciar.
- **Historial nativo y recuperación.** La limpieza en disco retira resultados, errores y capturas de las ejecuciones antiguas atribuidas a Flow Studio por su ID. Cuando la atribución es incierta, la interfaz y WebMCP solo muestran los metadatos de la ejecución. El plan se guarda antes de retirar los registros de atribución antiguos para reanudar la limpieza pendiente al reiniciar. [Mejoras integradas en el PR #80](https://github.com/MauricioPerera/ladybird-agentic/pull/80)

### Mesa de conciliación de pedidos y pagos

La mesa de App Mode cruza por folio un CSV de pedidos y otro de pagos en el invitado Linux de Unkernel Sandbox MCP. Muestra coincidencias, importes distintos, pedidos sin pago, pagos sin pedido y folios duplicados. Admite archivos seleccionados en la ventana y descargas de Ladybird. [Formato de los CSV y puesta en marcha](../Examples/ReconciliationApp/README.md#inicio-local)

Con la mesa conectada al MCP de loopback de Ladybird, una sola llamada WebMCP a `download_and_reconcile` recibe la pestaña de origen, los dos enlaces del mismo origen y los nombres de archivo esperados. Ladybird descarga y captura ambos CSV, Unkernel los concilia y publica el informe en el bus de artefactos, y Ladybird abre la vista previa en el navegador de origen. La llamada devuelve un ID para consultar el avance. [Flujo de una sola acción](../Examples/ReconciliationApp/README.md#una-sola-acción)

El informe publicado queda vinculado al `run_id` de Unkernel y al `artifact_id` y SHA-256 de cada CSV mediante `sandbox_lineage`. Al publicar, la mesa comprueba que el bus confirme esa procedencia y que el SHA-256 del informe coincida con el del resultado del invitado. El JSON de la mesa incluye también el `download_id` de cada CSV en el flujo de una sola acción. [Procedencia en el bus de artefactos](../Tools/ArtifactBus/README.md)

## Artefactos y componentes externos

El navegador puede conservar capturas de pantalla, contenido de pestañas, respuestas de red y descargas como artefactos con procedencia registrada. La captura de respuestas por MCP aplica la validación final de Fetch y comprueba que la respuesta pertenezca al documento activo. Los artefactos compatibles se pueden abrir en una vista previa con acceso de red restringido. [Captura de respuestas](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Application.cpp#L12395) · [Vista previa](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Libraries/LibWebView/Application.cpp#L15814) · [Validación y documento activo](https://github.com/MauricioPerera/ladybird-agentic/pull/36)

| Componente opcional | Función y requisito |
| --- | --- |
| Unkernel Sandbox MCP | Ejecuta un invitado Linux en WebAssembly, sin acceso a la red externa del invitado. Con Node.js 24 o posterior, puede recibir artefactos del navegador y devolver resultados. El área de salida limita el tamaño contabilizado a 64 MiB y el número de entradas a 512. [Unkernel](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Tools/UnkernelSandboxMCP/README.md) |
| Win32 Sandbox MCP | Usa Berrry Wine para ejecutar aplicaciones x86 Win32 y Win16 en WebAssembly y devolver archivos o imágenes. Requiere un entorno de Berrry Wine preparado y Node.js 20 o posterior. [Win32 Sandbox](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Tools/Win32SandboxMCP/README.md) |
| Adaptador e2e | Conecta el framework externo `e2e` a una instancia de Ladybird mediante el servidor MCP habilitado. [Adaptador e2e](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Tools/e2e-ladybird-engine/README.md) |

Para desarrollo web, el navegador también ofrece un servidor WebDriver y una integración con el cliente Firefox DevTools para inspeccionar el DOM y usar la consola. [WebDriver](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/WebDriver.md) · [Firefox DevTools](https://github.com/MauricioPerera/ladybird-agentic/blob/ad36b3456e7b25d57c478ec1e6c334d3f8f68cde/Documentation/DevTools.md)

## Verificación disponible

Los resultados corresponden a las pruebas registradas para los cambios integrados en la revisión de referencia. La cobertura varía según la función y la plataforma.

| Área | Resultado registrado | Evidencia |
| --- | --- | --- |
| App Mode en Windows | Pasaron las pruebas de descarga y captura, lectura del documento de un servicio y ejecución de flujos con documentos ficticios. | [PR #39](https://github.com/MauricioPerera/ladybird-agentic/pull/39) · [PR #43](https://github.com/MauricioPerera/ladybird-agentic/pull/43) · [PR #50](https://github.com/MauricioPerera/ladybird-agentic/pull/50) |
| Flow Studio en Windows | Pasaron los tres escenarios en loopback con datos ficticios. El perfil antiguo ocultó los valores heredados y preservó los archivos ajenos. La actualización desde la revisión 2 conservó las salidas seguras. La recuperación tras una interrupción completó la limpieza pendiente. | [Resultados del PR #80](https://github.com/MauricioPerera/ladybird-agentic/pull/80) · [Comprobación de migración](../Examples/FlowStudioApp/tests/check_secret_migration.mjs) |
| Mesa de conciliación en Windows x86-64 | Pasó la prueba en loopback con dos CSV ficticios de nombres parecidos. Una llamada capturó dos descargas nuevas, publicó el informe con la procedencia de ambos archivos y abrió su vista previa en Ladybird. | [PR #70](https://github.com/MauricioPerera/ladybird-agentic/pull/70) · [Prueba de extremo a extremo](../Examples/ReconciliationApp/tests/artifact-bus-e2e.mjs) |
| Consentimiento WebMCP en Windows | Cancelar impidió la llamada de prueba. Aprobar ejecutó la herramienta ficticia una vez. | [PR #51](https://github.com/MauricioPerera/ladybird-agentic/pull/51) |
| Aislamiento de extensiones en Windows | Pasaron tres pruebas sobre contextos JavaScript, generación de scripts y almacenamiento por extensión. | [PR #57](https://github.com/MauricioPerera/ladybird-agentic/pull/57) |
| Unkernel en una pestaña de Windows x86-64 | En una compilación local Release, Unkernel `0.2.0-261127-3b71fa5` cargó su módulo y kernel desde `127.0.0.1` y arrancó en una pestaña visible. El canvas mostró los 4096 píxeles esperados del fotograma de 64 × 64. El comando de prueba del invitado y Ladybird terminaron con código `0`. | [PR #85 y JSON de la prueba](https://github.com/MauricioPerera/ladybird-agentic/pull/85) · [Reproducción local](ExperimentalWasmJspi.es.md#reproducción-local) |
| Unkernel en Linux | Pasaron ocho pruebas unitarias y la comprobación de arranque, escritura, lectura y reinicio del invitado con datos ficticios. | [GitHub Actions](https://github.com/MauricioPerera/ladybird-agentic/actions/runs/46705011620) |
| IPC en Linux | Pasaron cuatro pruebas de límites y transporte, incluidas concurrencia e interoperabilidad con Rust. | [GitHub Actions](https://github.com/MauricioPerera/ladybird-agentic/actions/runs/46694437029) |
| Vídeo en macOS ARM64 | Pasaron tres pruebas de decodificación H.264 con VideoToolbox. | [GitHub Actions](https://github.com/MauricioPerera/ladybird-agentic/actions/runs/46677206884/attempts/2) |
