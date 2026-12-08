# Ladybird privado en una VPS con Dot

Esta referencia despliega el navegador, el gateway privado y un conector HTTPS para un solo operador. Ladybird conserva las sesiones de WhatsApp Web en la VPS. Dot usa OAuth para llamar herramientas y recibe eventos firmados sin depender de una PC encendida.

Para encargar la instalación a Codex u otro agente, copia el [prompt de despliegue para VPS](DEPLOY-VPS.prompt.md) y completa el servidor, el dominio y las funciones que quieras habilitar.

El [modelo acordado de permisos y A2F](PERMISSIONS.md) establece navegación y
lectura por defecto para webs nuevas, y A2F para administrar las facultades del
agente por perfil y página. La política se aplica en el navegador y en el gateway; los permisos guardados
se conservan entre acciones.

## Permisos y flujos

| Operación                | Comportamiento                                                                                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Descubrir skills         | `list_skills` y `read_skill` comprueban el perfil y la URL real de la pestaña. Las capacidades de documentos dependen del permiso guardado para ese perfil y página.                                                                                                         |
| Vincular Work            | `open_whatsapp_link_view` devuelve un enlace HTTPS de un solo canje, válido durante diez minutos, y un `link_request_id`. El usuario escanea el QR en la vista temporal. La vista cierra la captura al confirmarse la sesión.                             |
| Confirmar la vinculación | Ladybird requiere una identidad autenticada y la lista de chats visible durante varios segundos. El registro persistente de confirmación alimenta el evento `whatsapp_linked`. La solicitud se puede correlacionar con el aviso mediante `linkRequestId`. |
| Explorar WhatsApp por perfil        | `list_whatsapp_profiles` descubre los perfiles habilitados en Dot. Las skills `whatsapp-chats-native` y `whatsapp-files-native` consultan el perfil seleccionado con las herramientas nativas. `set_whatsapp_chat_subscription` entrega mensajes nuevos con texto de conversaciones seleccionadas. Abrir un chat para buscar archivos puede marcarlo como leído.        |
| Leer un PDF bajo pedido  | `read_whatsapp_shared_pdf` comprueba el permiso de documentos del perfil y página, incluso al llamar directo. Si falta, solicita el formulario A2F; una concesión continua evita códigos por cada PDF.                                               |
| Extraer el texto         | El PDF pasa por un socket Unix a Poppler dentro de un invitado de Unkernel aislado. La lectura acepta 8 MiB, procesa hasta 50 páginas y devuelve texto y estado de truncamiento. Un escaneo requiere lectura visual; la ausencia de texto extraíble no significa que el documento esté vacío.                    |

El MCP nativo y el gateway escuchan en loopback. El gateway verifica la pertenencia de cada pestaña al perfil y la sesión exacta del chat antes de usar Documentos. El permiso continuo de documentos se vincula al perfil y origen/ruta. El gateway exige metadatos que identifiquen un único PDF y comprueba el SHA-256 descargado antes de extraer el texto. Las aprobaciones antiguas por archivo siguen disponibles como compatibilidad: vinculan también chat y mensaje, vencen a los cinco minutos y se consumen una vez. Esas solicitudes pendientes no sobreviven al reinicio del gateway; los permisos continuos guardados sí se conservan.

OAuth conserva los hashes de tokens en SQLite. Los tokens de acceso duran una hora y los de renovación duran 24 horas desde su emisión. El reinicio del conector conserva autorizaciones vigentes. El segundo factor permite cambiar las facultades del agente por perfil y página. Una acción cubierta por un permiso continuo vigente no vuelve a pedir un código.

## Herramientas nativas de Ladybird desde Dot

El conector publica el catálogo que devuelve el navegador por `tools/list` y transmite las llamadas `tools/call` con los esquemas y argumentos originales. Las herramientas nativas tienen prioridad cuando comparten nombre con un adaptador. Los resultados conservan imágenes, errores y avisos de seguridad del navegador.

La conexión usa OAuth y un socket Unix privado entre el conector y el reenviador. El token del MCP nativo permanece en la VPS. Ladybird aplica los permisos de contenedor y pestaña, los orígenes autorizados, los límites y las opciones de arranque originales. La presencia de una herramienta en el catálogo permite solicitarla y el navegador resuelve su autorización.

Usa `list_containers`, `list_tabs` y `open_tab` con sus argumentos nativos, incluidos `container_id` y `tab_id` según su esquema. Tras actualizar el conector, usa **Refresh tools** en la conexión de ChatGPT para que Dot obtenga el catálogo. Los adaptadores de WhatsApp y los eventos continúan disponibles junto a las herramientas nativas.

## Skills nativas para LinkedIn y WhatsApp

Los nueve procedimientos de lectura, búsqueda, métricas, clasificación, composición y publicación se instalan desde `native-skills/` en el almacén nativo `<profile>/data/skills/`. Cada procedimiento tiene su propio `SKILL.md` y se descubre con `list_skills` o `read_skill`. El conector retira los nueve nombres especializados de su catálogo y una llamada antigua devuelve el nombre de la skill correspondiente.

Las skills usan el perfil elegido y las herramientas nativas. Las de LinkedIn indican Personal y consultan el permiso de publicación existente. En aprobación preparan el editor y entregan `open_tab_review` para que el usuario actúe en la misma pestaña. La publicación automática requiere el permiso completo y una petición explícita de publicar. `open_tab_review` reutiliza el servicio de revisión interactiva de la instalación y verifica el perfil, la pestaña y el modo de acceso.

La instalación del visor requiere que el gateway ya tenga `live_form_view`, `linkedin_tab_surface` y su ruta privada de revisión. El módulo `tab_review_bridge.py` se conecta a esa infraestructura. La referencia publica la herramienta cuando `LADYBIRD_TAB_REVIEW=1`. La instalación inicial del navegador indexa las skills al arrancar. En una actualización, respalda el perfil, instala las nueve carpetas con el propietario del navegador y reinicia Ladybird para recargar el índice. Conserva los archivos de sesión y restaura las pestañas por su perfil.

Si la instancia utiliza lectores automáticos de páginas sensibles, configura las pestañas iniciales autorizadas antes de arrancarlos. La unidad del navegador ejecuta `bootstrap-browser-tabs.py` como `ExecStartPost` y lee opcionalmente `browser-tabs.env`. Por ejemplo, `LADYBIRD_BOOTSTRAP_TABS='[{"container_id":"personal","url":"https://www.linkedin.com/feed/"}]'` abre LinkedIn por el MCP nativo durante el arranque. El Egress Guard sigue aplicándose al resto de la sesión.

Los eventos, las suscripciones y el archivo permanecen como servicios de integración. La skill de catálogo usa `set_whatsapp_chat_subscription(action="resolve", query="nombre")` para obtener los IDs opacos por nombre, también en modo lectura sin JavaScript. Resolver conserva el estado de suscripción.

## Lectura de mensajes recientes en Dot

La herramienta opcional `read_whatsapp_messages` usa la sesión de WhatsApp Web del perfil solicitado. Ante un pedido explícito, Dot selecciona el perfil con `list_whatsapp_profiles`, busca el chat con `list_whatsapp_chats` y llama al lector con el mismo `containerId` y su `chatId`. El gateway comprueba el identificador real de la conversación antes y después de la lectura. Si el nombre es ambiguo, la consulta se detiene.

La herramienta usa la autorización OAuth vigente y devuelve hasta diez mensajes que WhatsApp ya cargó, con cinco por defecto y el más reciente primero. Abrir el chat puede marcarlo como leído. El lector toma el texto del DOM sin desplazarse por el historial. Dot recibe los resultados como contenido de la consulta, sin guardar un historial en Ladybird ni crear una suscripción. Google Authenticator interviene en el alta, y ChatGPT aplica los permisos del plugin al ejecutar la herramienta.

Para habilitar esta capacidad una vez, añade `LADYBIRD_DOT_READ_MESSAGES=1` a `/etc/ladybird-private-ui/connector.env`. Si el conector ya está en ejecución, reinicia solo `codex-webhook.service` después de guardar el ajuste y usa **Refresh tools** en el plugin conectado. Para probar, pide «Resume los últimos cinco mensajes cargados de [nombre del chat]». Para retirar la herramienta, elimina el ajuste y repite el reinicio y la recarga.

## Archivo privado de adjuntos

`archive_whatsapp_attachment` guarda un adjunto elegido por el usuario. Admite un PDF por nombre exacto, una imagen, un GIF o un video según la posición del mensaje, y la última nota de voz disponible. El PDF se procesa con Unkernel y la nota de voz con Whisper local, si está configurado. El límite del original es de 8 MiB. Si falla la extracción, el adjunto queda disponible para descargar o volver a procesar.

`list_archived_attachments` busca por nombre, chat y tipo sin consultar WhatsApp. `read_archived_attachment` recupera por identificador el texto o la transcripción guardados y genera, en modo descarga, un enlace HTTPS de un solo uso válido durante dos minutos. Las imágenes, GIF y videos se guardan en el formato entregado por WhatsApp. Su recuperación entrega el original.

El gateway conserva originales y derivados por perfil en `/var/lib/ladybird-archives/archive.sqlite3`. El servicio crea el directorio privado y el sidecar de PDFs recibe únicamente los bytes del trabajo en curso. El acceso a documentos se concede una vez con Google Authenticator por perfil y página y persiste entre reinicios; las operaciones ya autorizadas no piden códigos por archivo. Para listar los metadatos de ese perfil basta la sesión OAuth vigente de Dot. El respaldo utiliza el mecanismo de copia en línea de SQLite. Cifra la copia antes de transferirla a un destino autorizado.

## Despliegue de referencia

Usa Linux con systemd, Python 3, Node.js 24.2 o posterior en `/usr/bin/node`, Nginx con TLS, Xvfb, xauth, xdpyinfo, dbus-run-session, OpenSSL y una compilación de Ladybird Agentic con MCP. Prepara el perfil Personal desde una sesión gráfica privada para enlazar WhatsApp. El enlace de Work se genera por el MCP después de iniciar los servicios.

### 1. Archivos y cuentas de servicio

Usa los usuarios de servicio `ladybird-ui`, `ladybird-auth` y, si ejecutas Codex, `codex-webhook`, cada uno con un grupo homónimo y sin acceso de shell. El primero necesita escritura en `/var/lib/ladybird-ui`, con el subdirectorio privado `Downloads`. La aplicación y el lector de PDF usan los permisos de sus unidades.

Desde la raíz de una copia del repo, instala los archivos de referencia y las dependencias de Node con un comando:

```sh
sudo bash Tools/PrivateMcpDot/install-reference \
  --origin https://ladybird.example.com --owner mi-cuenta --topic whatsapp --auto-self-pdfs
```

El instalador está pensado para instalaciones nuevas. Usa tu dominio y un identificador local estable para tu cuenta operadora en `--owner`. El identificador no es el número de WhatsApp ni una credencial de ChatGPT. El instalador escribe la configuración local y deja `/usr/local/libexec/ladybird-private-ui/DOT-TASK.md` con ese dominio y tema. Usa `--stage DIRECTORIO_VACÍO` junto con los mismos argumentos para inspeccionar los archivos sin instalar. También se puede ejecutar sin argumentos y configurar la instancia manualmente.

`--auto-self-pdfs` autoriza el envío automático a tu Dot de los **PDFs nuevos de tu chat contigo mismo en Personal**. Omite la opción si prefieres activar únicamente las herramientas y avisos existentes. El operador todavía configura las cuentas de servicio de Linux, las credenciales y el host HTTPS antes de arrancar.

Ejecuta [la preparación de Alpine para datos](../UnkernelSandboxMCP/README.md#one-time-offline-python-3--datadocs-provisioning-alpine) y coloca la imagen resultante con Poppler en `/var/lib/ladybird-unkernel/alpine-data.img`, con acceso de lectura para el lector. Conserva el caché de Unkernel en `/var/lib/ladybird-unkernel/cache` si la preparación lo requiere. El lector se ejecuta con la descarga deshabilitada.

### 2. Configuración y credenciales

Usa archivos de configuración administrados por root. Crea y conserva los secretos en cada VM.

| Archivo                                            | Valor                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/etc/ladybird-private-ui/instance.env` | El instalador escribe `LADYBIRD_PUBLIC_ORIGIN`, `LADYBIRD_DOT_OWNER` y `LADYBIRD_DOT_SELF_PDF_NOT_BEFORE`. Conserva el identificador de operador al actualizar una instancia. El último valor indica el momento de activación en segundos Unix, o cero para desactivar los PDFs automáticos. |
| `/etc/ladybird-private-ui/gateway.env`             | `LADYBIRD_PUBLIC_ORIGIN=https://ladybird.example.com`, con el host DNS real y sin barra final. `LADYBIRD_EXECUTABLE` con la ruta al ejecutable o a `AppRun`. |
| `/etc/ladybird-private-ui/connector.env`           | `MCP_DEMO_PASSWORD` con 32 bytes aleatorios codificados en base64url, sin relleno. Conserva ese valor para que siga disponible el alta de Authenticator.     |
| `/etc/ladybird-private-ui/document-approval-token` | 32 bytes aleatorios en hexadecimal. systemd entrega este secreto al conector y al gateway.                                                                   |
| `/var/lib/ladybird-ui/mcp-gateway-token`           | Otro valor aleatorio de 32 bytes en hexadecimal, propiedad de `ladybird-ui` y con modo `0600`.                                                               |
| `/etc/ladybird-private-ui/dot-forwarder.json`      | El instalador escribe `topic` y `notBefore`. Este último indica desde cuándo enviar los avisos de actividad, en segundos Unix. |

La lectura de mensajes de texto en Dot se habilita con el ajuste descrito en [Lectura de mensajes recientes en Dot](#lectura-de-mensajes-recientes-en-dot).

Para configurar una instalación anterior a mano, conserva su tema y su `notBefore`. El identificador del conector y del forwarder proviene de `LADYBIRD_DOT_OWNER` en `instance.env` y vale `demo-user` por defecto en instalaciones anteriores. Si `dot-forwarder.json` lleva un `owner` explícito, debe coincidir con ese valor. Para una instalación que expone solo Personal puedes mantener `LADYBIRD_DOT_SELF_PDF_NOT_BEFORE` a los segundos Unix del momento de activación, o a cero para dejar los PDFs automáticos desactivados.

### Perfiles de WhatsApp en Dot

`list_whatsapp_profiles` devuelve los IDs habilitados para Dot y si ya se cargó el catálogo de cada uno. Fija `LADYBIRD_DOT_WHATSAPP_PROFILES` en `instance.env` si quieres habilitar más perfiles. Usa un objeto JSON cuyas claves sean IDs persistentes del navegador y cuyos valores sean cero (catálogo, avisos y herramientas a pedido) o el instante de activación en segundos Unix (además, PDFs automáticos del propio chat). Por ejemplo, `LADYBIRD_DOT_WHATSAPP_PROFILES='{"personal":1796600000,"work":0}'`. Conserva el valor vigente de Personal al migrar y usa el instante real cuando autorices otro perfil. Este ajuste sustituye a `LADYBIRD_DOT_SELF_PDF_NOT_BEFORE`. Reinicia el conector y el reenviador para que ambos apliquen el mismo ajuste.

Al llamar a una herramienta pasa el `containerId` del catálogo en toda la operación, incluidos los reintentos tras aprobar. El perfil es obligatorio cuando hay varios habilitados. Si Personal es el único perfil habilitado, las llamadas anteriores siguen funcionando al omitirlo. Cada perfil mantiene sus chats, suscripciones, aprobaciones y deduplicación. Los avisos identifican su perfil para que la misma tarea de Dot pueda atenderlos sin mezclar conversaciones.

Incluye `/etc/nginx/snippets/ladybird-private-mcp.nginx.conf` en el servidor TLS del dominio configurado. Ese archivo publica el conector, las vistas acotadas y la descarga por enlace privado; el MCP nativo y el gateway siguen en loopback. Valida Nginx y arranca los servicios:

```sh
sudo nginx -t
sudo systemctl reload-or-restart nginx
sudo systemctl daemon-reload
sudo systemctl enable --now ladybird-event-delivery.socket ladybird-private-mcp-gateway.service codex-webhook.service ladybird-unkernel-pdf.socket ladybird-whatsapp-tools.socket ladybird-dot-forwarder.service
```

La transcripción de audio del gateway requiere FFmpeg y, de forma opcional, `whisper-cli` en `/usr/local/libexec/ladybird-private-ui/` y el modelo en `/usr/local/share/ladybird-private-mcp/ggml-base.bin`. Las herramientas procedentes de la sesión Web dependen de la interfaz que cargue WhatsApp.

### 3. Vincular Dot y configurar eventos

Configura el plugin de ChatGPT con `https://ladybird.example.com/mcp` en tu dominio. El primer consentimiento de OAuth muestra una referencia de alta. El operador de la VPS debe aprobar esa referencia exacta antes de que se muestre el QR de Google Authenticator. El ejemplo registra la referencia por cinco minutos:

```sh
sudo -u codex-webhook python3 - REFERENCIA <<'PY'
import re
import sqlite3
import sys
import time

reference = sys.argv[1]
if not re.fullmatch(r"[a-f0-9]{16}", reference):
    raise SystemExit("La referencia de alta debe tener 16 dígitos hexadecimales.")
with sqlite3.connect("/var/lib/codex-webhook/events.sqlite", timeout=5) as database:
    database.execute("INSERT OR REPLACE INTO demo_totp_pairing VALUES (1, ?, ?)",
                     (reference, int(time.time()) + 300))
PY
```

Vuelve al formulario, escanea el QR de alta y autoriza con el código de tu app. El MCP anuncia la extensión nativa `io.modelcontextprotocol/skills`: el cliente descubre las guías con `skills/list` y `skills/get`, y verifica/lee sus archivos con `resources/read`; `resources/directory/read` conserva los recursos de apoyo. Las herramientas nativas `list_skills` y `read_skill` siguen disponibles como compatibilidad. La guía `ladybird-agentic-guide` es la original del navegador; `ladybird-connector-guide` explica perfiles, permisos, eventos y documentos de esta instalación. Se conservan todos los esquemas y resultados del catálogo nativo.

El usuario pide a Dot que siga una conversación. Dot resuelve el chat y registra su callback y secreto mediante MCP Events; el usuario no aporta esos datos técnicos. La selección de un chat no se confirma como activa hasta que el observador y el destino vigente estén listos. El evento de conversación suscrita entrega texto y conserva su ID en los reintentos. El conector verifica y firma HTTPS, comprueba la suscripción vigente y cancela las entregas al revocarla. La [plantilla de Dot](DOT-TASK.md) documenta la lógica de mensajes y PDFs para los clientes que necesiten instrucciones explícitas; no es un paso manual requerido para cada usuario ni para cada Dot nuevo.

El forwarder obtiene la identidad del chat propio de la sesión vinculada de WhatsApp Web en cada perfil con PDFs automáticos habilitados. Solo prepara PDFs nuevos que ya estén disponibles para esa sesión. El conector conserva temporalmente el PDF de hasta 32 MiB y verifica que la suscripción siga activa. El primer evento incluye `tipo: whatsapp_attachment`, `containerId`, `nombre`, `mime`, `enlace` y `expires_at` en `data.text`. No se emite un aviso previo ni se requiere otro evento para abrir el enlace. Si el envío falla, el servicio reintenta con el mismo identificador. La cola guarda un descriptor cifrado y deduplica los documentos que ya entregó. El enlace vence a los diez minutos y deja de servir si se revoca la suscripción. La autorización inicial cubre los PDFs automáticos de ese chat. Leer otros PDFs usa el permiso continuo de documentos por perfil y página, concedido una vez con Google Authenticator.

Puedes conservar en la misma tarea las reglas de los eventos existentes.

- `source: "ladybird", tipo: "whatsapp_linked"`. Avisa del perfil indicado por `containerId` y conserva `linkRequestId` para correlación.
- `source: "ladybird", tipo: "whatsapp_pdf_approved"`. Si la aprobación sigue vigente, llama a `read_whatsapp_shared_pdf` con los campos `containerId`, `chatId`, `filename` y `approvalId` del evento. Informa del estado, las páginas y la extracción parcial.
- `source: "ladybird", tipo: "whatsapp_archive_approved"`. Si la aprobación sigue vigente, llama a la herramienta indicada por `tool` únicamente cuando sea `archive_whatsapp_attachment` o `read_archived_attachment`. Envía `tool_args` más `approvalId` y responde en el chat con el resultado de esa operación.
- `source: "whatsapp"`. Los eventos `group_joined` y `new_conversation` llevan metadatos sin mensajes. `subscribed_message` entrega texto nuevo y `containerId` solo de conversaciones suscritas, sin abrirlas ni marcar leídos. La resolución por nombre de `set_whatsapp_chat_subscription(action=resolve, query=nombre)` funciona en lectura sin JavaScript; suscribir requiere el permiso de eventos, concedido una vez con A2F.

La herramienta que emite el enlace de Work pertenece al gateway privado. El ID de solicitud permite que una futura integración de Dot vincule el evento al enlace que emita. La extensión del catálogo público de Dot para generar enlaces queda como paso siguiente.

## Actualizar una instalación de referencia

Para actualizar a una versión con PDFs automáticos, prepara un staging con el mismo dominio, operador y tema del despliegue. Respalda el código y las unidades activas. Actualiza juntos `server.ts`, `mcp-events.ts`, `event-delivery.ts`, `dot-demo-auth.ts`, `dot-event-delivery.mjs`, `dot-forwarder.mjs`, `dot-pdf-event.ts`, `dot-self-pdf-forwarder.mjs`, `whatsapp-self-pdfs.js`, `whatsapp-selected-chats.js`, `prepare-dot-subscription.py` y la plantilla. Copia también las unidades y el fragmento Nginx de la referencia o integra sus cambios en tus archivos activos. Si habilitas el envío, configura `LADYBIRD_DOT_SELF_PDF_NOT_BEFORE` en `instance.env`. Valida Nginx, ejecuta `systemctl daemon-reload` y reinicia el conector y el forwarder. Conserva tus bases y credenciales.

El conector admite un destino vigente por operador y tema. El alta y la entrega usan la misma regla de destino HTTPS de Dot. La actualización conserva las suscripciones activas y les asigna una autorización interna que se mantiene al renovar. La baja invalida la autorización, los envíos en curso y los enlaces asociados. Una nueva alta genera otra autorización.

Para incorporar este cambio a una instalación existente, detén el reenviador durante la actualización y conserva las bases de OAuth, suscripciones y cola. Instala juntos los módulos del conector y del reenviador de la misma revisión, incluido `prepare-dot-subscription.py`. Arranca el conector antes del reenviador para que migre la base. Los enlaces, aprobaciones pendientes de continuación y eventos en cola emitidos por la versión anterior carecen de esa autorización interna y no se reasignan. Deja que terminen antes del cambio o solicita de nuevo la operación que necesites. En un despliegue con adaptadores locales, migra también sus productores al broker Unix. Conserva sus tipos e identificadores y deja la firma en el conector.

Si tu instalación ya tiene el servicio `ladybird-event-delivery.socket` y el lector de PDFs con identidad verificada, puedes añadir la lectura de mensajes actualizando cuatro archivos. Usa la copia del repo que contiene esta versión. Este comando corresponde a la disposición que crea el instalador.

```sh
src=Tools/PrivateMcpDot
dest=/usr/local/libexec/ladybird-private-ui
backup=$(sudo mktemp -d /var/backups/ladybird-recent-messages.XXXXXXXX)
sudo cp -a "$dest"/whatsapp-read-mcp.py "$dest"/dot-forwarder.mjs \
    "$dest"/dot-whatsapp-directory.mjs "$dest"/dot-whatsapp-tools.ts "$backup/"
sudo install -m 0644 "$src"/whatsapp-read-mcp.py "$src"/dot-forwarder.mjs \
    "$src"/dot-whatsapp-directory.mjs "$src"/dot-whatsapp-tools.ts "$dest/"
sudo systemctl restart ladybird-private-mcp-gateway.service ladybird-dot-forwarder.service codex-webhook.service
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:8791/healthz
printf 'Respaldo de los archivos anteriores en %s\n' "$backup"
```

En una VPS con rutas o scripts propios, integra los cambios en los componentes de la instalación activa y conserva sus personalizaciones. La copia de estos archivos no requiere mover perfiles, bases ni credenciales. Habilita la herramienta con el ajuste de lectura cuando quieras publicarla en el catálogo de Dot.

Para volver a la versión anterior en la instalación de referencia, restaura los cuatro archivos:

```sh
sudo cp -a "$backup/." "$dest/"
sudo systemctl restart ladybird-private-mcp-gateway.service ladybird-dot-forwarder.service codex-webhook.service
```

## Verificación

```sh
npm ci --ignore-scripts
npm test
python3 -B -m unittest discover -s test -p 'test_*.py'
```

El despliegue de referencia documenta pruebas previas en una VPS con una compilación de Ladybird que incluía la corrección de la PR #96. Allí se comprobó que Dot conservó OAuth tras reiniciar el conector, retomó automáticamente un PDF autorizado de una página y publicó el aviso real de vinculación en Work. Se verificaron dos perfiles activos vinculados a la misma cuenta. Sigue pendiente validar una segunda cuenta distinta. La rama incluye configuración parametrizada para instalaciones nuevas. Las personalizaciones de una instalación anterior se integran en el lugar.


## Politica general de permisos con A2F

La implementacion de [PERMISSIONS.md](PERMISSIONS.md) requiere una compilacion de
Ladybird que incluya `--mcp-permissions-file` y `--mcp-service-token-file`.
`start-browser` ya no fija dominios. La politica inicial admite navegacion y
lectura en webs publicas; las herramientas nativas conservan sus esquemas.
`manage_browser_permissions` devuelve el estado o un formulario HTTPS temporal.
Solo Google Authenticator permite guardar facultades persistentes por perfil y
origen/ruta. Las acciones ya concedidas no necesitan nuevos codigos.

Antes de iniciar las unidades, crea el usuario de servicio `ladybird-auth` sin
shell. Usa `/var/lib/ladybird-auth` con propietario ladybird-auth y modo 0700
para identity.sqlite. Usa `/var/lib/ladybird-permissions` con propietario
ladybird-auth, grupo ladybird-ui y modo 2750; permissions.json debe ser 0640,
version 1, revision 0, administration false y rules []. El instalador deja la
plantilla en `/etc/ladybird-private-ui/permissions.initial.json`; copiala una
sola vez al iniciar una instalacion nueva. Nunca sobrescribas permisos existentes.
Genera native-service-token (64 caracteres hexadecimales) en la configuracion
root 0600 y entregalo con LoadCredential a navegador, gateway y forwarder.
El frontend recibe los paths LADYBIRD_IDENTITY_DB y LADYBIRD_PERMISSIONS_FILE.

Si existe un trabajador Codex, mantenlo en otro usuario (`codex-webhook`). Solo
comparte su base de trabajos/OAuth mediante el grupo, no identity.sqlite ni la
escritura de permissions.json. Al actualizar, respalda la base y mueve las tres
tablas demo_totp_* al almacen privado conservando el seed cifrado y su contador;
retiralas del almacen compartido con secure_delete, checkpoint y VACUUM. Conserva
las tablas OAuth/suscripciones y sus credenciales: no se requiere revincular Dot.
No uses StateDirectory=codex-webhook en la unidad del nuevo usuario, porque
systemd cambiaria recursivamente los propietarios del estado de Codex.

Importa el permiso LinkedIn ya aprobado y los consentimientos continuos de eventos
WhatsApp conservando su fecha de inicio. No conviertas los PDFs automaticos en
aprobaciones por archivo. Antes de sustituir el paquete prueba un perfil separado,
y guarda una copia en frio del perfil real, unidades, aplicacion y bases SQLite
con un procedimiento de vuelta atras. La prueba no debe abrir chats ni publicar.


## Recuperación de PDFs y lectura visual

El lector conserva el hash del original y procesa únicamente una copia dentro de
Unkernel. Si Poppler no puede leer su estructura, intenta reconstruirla con qpdf;
no corta el archivo por el último marcador EOF ni omite páginas silenciosamente.
La respuesta indica `recovered` cuando se utilizó esa recuperación. Los PDFs con
contraseña siguen requiriendo su desbloqueo por el usuario.

`read_whatsapp_shared_pdf(mode="visual")` devuelve hasta seis páginas JPEG como
bloques de imagen MCP para que Dot use visión. El broker conserva esos bloques,
además de los metadatos estructurados. El límite y `partial` siguen siendo explícitos.
La autorización de documentos es la misma; cambiar el modo no pide un código por
cada archivo. El texto vacío se identifica con `has_text=false` y `needs_vision=true`.

Recrea el disco de datos con la versión actual de
`Tools/UnkernelSandboxMCP/setup-alpine-python.mjs --profile data --out <disco-nuevo>`:
incluye qpdf, Poppler y Pillow. La red solo se usa al preparar ese disco, sin cargar
sesiones ni documentos. El servicio de lectura permanece sin red, sin acceso al
perfil y con el disco en snapshot. No reemplaces una imagen en uso al prepararla.

El worker admite `LADYBIRD_UNKERNEL_INSTALL`, `LADYBIRD_UNKERNEL_SIDECAR` y
`LADYBIRD_UNKERNEL_NODE` para los directorios y el ejecutable de una instalación
existente. Los valores predeterminados conservan el diseño de esta referencia.

### Cambio de Dot

No se fija un identificador de Dot ni un webhook en el instalador o en la skill. La herramienta de suscripción devuelve el evento MCP y su filtro para la cuenta e instalación actuales. Si no hay destino vigente responde `event_subscription_required`; si está actualizándose responde `starting`; solo `active` confirma observador y destino vigentes. El Dot actual registra su callback mediante `events/subscribe`. Tras verificar el desafío HTTPS, ese destino sustituye al anterior del mismo operador y tema y revoca sus entregas en curso. OAuth, A2F, perfiles y selección de chats persisten; borrar y recrear Dot no requiere cambiar el código del VPS. Renovar la misma suscripción conserva su generación y la deduplicación.

Las opciones nativas de skills, extensiones y aprobaciones de interfaz están habilitadas en el arranque de referencia para uso del agente. La política A2F por perfil/página y la concesión separada de administración siguen autorizando cada operación. `upload_file` queda confinado al directorio privado de cargas. Publicar las skills no concede permisos ni sustituye sus controles.


### Descubrimiento nativo y alta de una suscripción

El conector publica `io.modelcontextprotocol/skills` mediante `skills/list`,
`skills/get` y `resources/read`, incluidos los manifiestos, hashes y archivos de
apoyo originales del navegador. `list_skills` y `read_skill` son alternativas de
compatibilidad. La guía `ladybird-connector-guide` explica el catálogo nativo
completo y los flujos genéricos; no contiene datos privados de una instalación.
`tools/list` sigue siendo la autoridad sobre las capacidades de cada compilación.
Un error nativo de catálogo se informa, sin ocultar silenciosamente herramientas.

El catálogo de conversaciones se actualiza con permiso de lectura aunque todavía
no se hayan concedido eventos. `set_whatsapp_chat_subscription(action="resolve")`
resuelve nombres, admite `self=true` y permite recorrer todas las conversaciones
con `offset=nextOffset`; no devuelve mensajes ni requiere JavaScript o números.
Los perfiles persistentes se descubren del navegador, sin una lista fija de cuentas.

`events/list` anuncia el filtro del transporte de esta instalación. Dot crea y
verifica su propio destino HTTPS mediante `events/subscribe`. Si falta A2F para
activar eventos, Dot registra primero ese destino y luego presenta el formulario:
el evento `whatsapp_subscription_authorized` permite continuar con el perfil y
chat exactos. Una llamada solo devuelve `status="active"` cuando el observador y
el destino vigente están listos. Las conversaciones suscritas entregan mensajes
nuevos con texto, identificadores estables y deduplicación; no una variante de
avisos sin contenido. El descubrimiento de conversaciones nuevas permanece aparte.
