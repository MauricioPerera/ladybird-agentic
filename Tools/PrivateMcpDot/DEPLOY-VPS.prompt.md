# Prompt para desplegar Ladybird Agentic y Dot en una VPS

Actúa como agente de despliegue. Prepara Ladybird Agentic en mi VPS para que Dot pueda consultar mi sesión autenticada de WhatsApp Web cuando se lo pida. Usa el despliegue de referencia del proyecto y deja evidencia de cada comprobación.

## Datos del despliegue

- **Servidor SSH** `<usuario@host o alias SSH>`
- **Dominio HTTPS del conector** `<https://mcp.example.com>`
- **Identificador local de la cuenta operadora** `<mi-cuenta>`
- **Tema de eventos de Dot** `<whatsapp>`
- **Perfiles de WhatsApp que puede consultar Dot** `<IDs, por ejemplo personal y work>`
- **Perfiles con resúmenes automáticos de PDFs de mi chat conmigo mismo** `<IDs o ninguno>`
- **Alcance** `<instalación nueva o actualización>`
- **Lectura de mensajes en Dot** `<sí o no>`
- **Lectura de PDFs y archivo de adjuntos** `<sí o no>`

Si un dato falta, comprueba primero el entorno y pregunta por lo que impida continuar. El despliegue usa una cuenta operadora. Limita toda intervención al servidor y al dominio indicados.

## Fuente y comprobación previa

Usa el repositorio [MauricioPerera/ladybird-agentic](https://github.com/MauricioPerera/ladybird-agentic) y lee `Tools/PrivateMcpDot/README.md` en la rama `feat/private-mcp-dot-reference` de la [PR #103](https://github.com/MauricioPerera/ladybird-agentic/pull/103). Identifica el commit que vas a desplegar y comprueba que contiene el instalador, las unidades, `dot-pdf-event.ts` y `DOT-TASK.md`.

Identifica la distribución, la arquitectura, systemd, Nginx, el estado de DNS y TLS, los puertos y los servicios existentes. Comprueba la versión de Node que ejecutarán las unidades y la disponibilidad del binario de Ladybird Agentic para esa plataforma. Si usas un [binario publicado](https://github.com/MauricioPerera/ladybird-agentic/releases), valida su SHA-256 y comprueba que admite las opciones del script `start-browser` de la referencia. Para una instalación con PDFs, verifica también la imagen Alpine con Poppler y el sidecar de Unkernel.

## Instalación

1. En una VM nueva, ejecuta `sudo bash Tools/PrivateMcpDot/install-reference --origin DOMINIO_HTTPS --owner OPERADOR --topic TEMA` desde la raíz del checkout. Añade `--auto-self-pdfs` si Personal es el único perfil y autoricé sus resúmenes automáticos. Usa primero `--stage DIRECTORIO_VACÍO` con los mismos argumentos para inspeccionar los archivos.
2. En una actualización, identifica los ejecutables, unidades, archivos de configuración y rutas de estado que usa el servicio real. Conserva un respaldo privado de los archivos que vayas a reemplazar y una forma de restaurarlos. Aplica los cambios de la guía según el layout activo. Preserva los perfiles, la autorización OAuth, el registro de Google Authenticator y las reglas de eventos existentes.
3. Configura las cuentas de servicio y los archivos de entorno según la guía. Para varios perfiles, usa `LADYBIRD_DOT_WHATSAPP_PROFILES` con los IDs autorizados y activa los PDFs automáticos únicamente en los perfiles indicados. Genera los secretos en el servidor con permisos restringidos. Usa el dominio indicado para el conector OAuth de Dot. Deja el MCP nativo y el gateway de Ladybird en loopback, y publica mediante Nginx con TLS solo las rutas previstas por la referencia. Esta topología usa HTTPS directo.
4. Instala las carpetas de `Tools/PrivateMcpDot/native-skills` en el almacén `data/skills` del perfil del navegador con propietario `ladybird-ui`. Para una actualización, conserva los originales y reinicia el navegador para indexarlas. Comprueba que `list_skills` devuelve las nueve skills y que los nueve nombres especializados retirados ya no están en `tools/list`. Si la instalación ya dispone de la revisión interactiva, habilita el puente `open_tab_review` que reutiliza ese servicio.
5. Valida la configuración de Nginx y arranca las unidades documentadas. Si autorizo la lectura de mensajes, agrega `LADYBIRD_DOT_READ_MESSAGES=1` a `connector.env` y refresca las herramientas del plugin. Si el perfil ya está vinculado, reutiliza esa sesión. Cuando haya que vincular una cuenta, deja que yo escanee el QR y confirme Google Authenticator desde el teléfono.

Guarda las claves y los códigos de un solo uso fuera de los logs y del informe. El usuario realiza los pasos de autenticación en su propio dispositivo.

Si autoricé los PDFs automáticos, usa la plantilla instalada en `/usr/local/libexec/ladybird-private-ui/DOT-TASK.md` para crear o actualizar una tarea de Dot con el dominio y el tema de esta instancia. Pídeme únicamente el consentimiento de la conexión y la confirmación inicial de la tarea si hacen falta.

## Comprobaciones de entrega

- Verifica que el conector responde por HTTPS y rechaza una llamada sin autorización. Confirma en el servidor que el MCP nativo y el gateway escuchan en loopback.
- Comprueba `list_whatsapp_profiles` y las skills `whatsapp-chats-native` y `whatsapp-files-native` para cada perfil autorizado. Limita la verificación al esquema y al conteo. Comprueba que un ID de chat de un perfil se rechaza en otro.
- Si habilité la lectura de mensajes, verifica que Dot ve `read_whatsapp_messages`. Para probar texto, usa solo el chat de prueba que yo indique. La herramienta consulta WhatsApp Web en el momento, devuelve hasta diez mensajes ya cargados y evita crear un historial de mensajes en Ladybird. Abrir el chat puede marcar mensajes como leídos.
- Si habilité los PDFs, prueba primero el sidecar con un PDF sintético. Comprueba que la lectura a pedido de un PDF exige Google Authenticator en el perfil seleccionado. Usa un archivo real solo si lo indico.
- Si se configuraron eventos de Dot, comprueba la entrega con un evento sintético. Si activé los resúmenes automáticos, verifica en una prueba autorizada que el primer evento del nuevo PDF ya contiene un enlace que sirve el archivo y que Dot responde una sola vez. Separa en el informe la aceptación HTTP de la aparición del resumen en Dot.

Si una actualización falla, restaura los archivos respaldados y comprueba que la versión anterior vuelve a responder. Al terminar, indica el commit, el endpoint HTTPS del conector, los servicios activos, qué pruebas completaste y qué pasos de autenticación humana quedan pendientes. Usa resultados sintéticos o conteos en el informe.
