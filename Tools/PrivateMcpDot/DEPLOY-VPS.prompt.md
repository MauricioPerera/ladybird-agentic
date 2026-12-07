# Prompt para desplegar Ladybird Agentic y Dot en una VPS

Actúa como agente de despliegue. Prepara Ladybird Agentic en mi VPS para que Dot pueda consultar mi sesión autenticada de WhatsApp Web cuando se lo pida. Usa el despliegue de referencia del proyecto y deja evidencia de cada comprobación.

## Datos del despliegue

- **Servidor SSH** `<usuario@host o alias SSH>`
- **Dominio HTTPS del conector** `<https://mcp.example.com>`
- **Alcance** `<instalación nueva o actualización>`
- **Lectura de mensajes en Dot** `<sí o no>`
- **Lectura de PDFs y archivo de adjuntos** `<sí o no>`

Si un dato falta, comprueba primero el entorno y pregunta por lo que impida continuar. El despliegue usa una cuenta operadora. Limita toda intervención al servidor y al dominio indicados.

## Fuente y comprobación previa

Usa el repositorio [MauricioPerera/ladybird-agentic](https://github.com/MauricioPerera/ladybird-agentic) y lee la [guía de PrivateMcpDot](https://github.com/MauricioPerera/ladybird-agentic/blob/02f2c89e1229698f1808fecb358b1b1e89db8164/Tools/PrivateMcpDot/README.md). El commit de referencia es `02f2c89e1229698f1808fecb358b1b1e89db8164` de `feat/private-mcp-dot-reference`, publicado en la [PR #103](https://github.com/MauricioPerera/ladybird-agentic/pull/103). Si propongo otra versión, comprueba que contiene el instalador, las unidades y la función que voy a usar.

Identifica la distribución, la arquitectura, systemd, Nginx, el estado de DNS y TLS, los puertos y los servicios existentes. Comprueba la versión de Node que ejecutarán las unidades y la disponibilidad del binario de Ladybird Agentic para esa plataforma. Si usas un [binario publicado](https://github.com/MauricioPerera/ladybird-agentic/releases), valida su SHA-256 y comprueba que admite las opciones del script `start-browser` de la referencia. Para una instalación con PDFs, verifica también la imagen Alpine con Poppler y el sidecar de Unkernel.

## Instalación

1. En una VM nueva, usa `sudo bash Tools/PrivateMcpDot/install-reference` desde la raíz del checkout. Puedes ejecutar primero `bash Tools/PrivateMcpDot/install-reference --stage DIRECTORIO_VACÍO` para inspeccionar qué archivos se instalarán.
2. En una actualización, identifica los ejecutables, unidades, archivos de configuración y rutas de estado que usa el servicio real. Conserva un respaldo privado de los archivos que vayas a reemplazar y una forma de restaurarlos. Aplica los cambios de la guía según el layout activo. Preserva los perfiles, la autorización OAuth, el registro de Google Authenticator y las reglas de eventos existentes.
3. Configura las cuentas de servicio y los archivos de entorno según la guía. Genera los secretos en el servidor con permisos restringidos. Usa el dominio indicado para el conector OAuth de Dot. Deja el MCP nativo y el gateway de Ladybird en loopback, y publica mediante Nginx con TLS solo las rutas previstas por la referencia. Esta topología usa HTTPS directo.
4. Valida la configuración de Nginx y arranca las unidades documentadas. Si autorizo la lectura de mensajes, agrega `LADYBIRD_DOT_READ_MESSAGES=1` a `connector.env` y refresca las herramientas del plugin. Si el perfil ya está vinculado, reutiliza esa sesión. Cuando haya que vincular una cuenta, deja que yo escanee el QR y confirme Google Authenticator desde el teléfono.

Guarda las claves y los códigos de un solo uso fuera de los logs y del informe. El usuario realiza los pasos de autenticación en su propio dispositivo.

## Comprobaciones de entrega

- Verifica que el conector responde por HTTPS y rechaza una llamada sin autorización. Confirma en el servidor que el MCP nativo y el gateway escuchan en loopback.
- Comprueba que Dot puede consultar `list_whatsapp_chats`. La verificación del catálogo puede limitarse al esquema y al conteo.
- Si habilité la lectura de mensajes, verifica que Dot ve `read_whatsapp_messages`. Para probar texto, usa solo el chat de prueba que yo indique. La herramienta consulta WhatsApp Web en el momento, devuelve hasta diez mensajes ya cargados y evita crear un historial de mensajes en Ladybird. Abrir el chat puede marcar mensajes como leídos.
- Si habilité los PDFs, prueba primero el sidecar con un PDF sintético. Comprueba que un PDF de Personal pide Google Authenticator. Usa un archivo real solo si lo indico.
- Si se configuraron eventos de Dot, comprueba la entrega con un evento sintético. Separa en el informe la aceptación HTTP de la aparición del aviso en Dot.

Si una actualización falla, restaura los archivos respaldados y comprueba que la versión anterior vuelve a responder. Al terminar, indica el commit, el endpoint HTTPS del conector, los servicios activos, qué pruebas completaste y qué pasos de autenticación humana quedan pendientes. Usa resultados sintéticos o conteos en el informe.
