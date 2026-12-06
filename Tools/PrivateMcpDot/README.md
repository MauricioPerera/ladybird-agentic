# Ladybird privado en una VPS con Dot

Esta referencia despliega el navegador, el gateway privado y un conector HTTPS para un solo operador. Ladybird conserva las sesiones de WhatsApp Web en la VPS. Dot usa OAuth para llamar herramientas y recibe eventos firmados sin depender de una PC encendida.

## Permisos y flujos

| Operación                | Comportamiento                                                                                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Descubrir skills         | `list_skills` y `read_skill` comprueban el perfil y la URL real de la pestaña. La skill `documentos-whatsapp` se publica en WhatsApp Web de Work.                                                                                                         |
| Vincular Work            | `open_whatsapp_link_view` devuelve un enlace HTTPS de un solo canje, válido durante diez minutos, y un `link_request_id`. El usuario escanea el QR en la vista temporal. La vista cierra la captura al confirmarse la sesión.                             |
| Confirmar la vinculación | Ladybird requiere una identidad autenticada y la lista de chats visible durante varios segundos. El registro persistente de confirmación alimenta el evento `whatsapp_linked`. La solicitud se puede correlacionar con el aviso mediante `linkRequestId`. |
| Explorar Personal        | `list_whatsapp_chats` y `find_whatsapp_shared_files` devuelven el catálogo y los nombres de archivo. `set_whatsapp_chat_subscription` habilita avisos de actividad por conversación. Abrir un chat para buscar archivos puede marcarlo como leído.        |
| Leer un PDF en Personal  | `read_whatsapp_shared_pdf` exige una aprobación por Google Authenticator incluso al llamar directo. Después del formulario, Dot recibe `whatsapp_pdf_approved` y retoma la lectura exacta con `approvalId`.                                               |
| Extraer el texto         | El PDF pasa por un socket Unix a Poppler dentro de un invitado de Unkernel aislado. La lectura acepta 8 MiB, procesa hasta 50 páginas y devuelve texto y estado de truncamiento. Un PDF escaneado necesita una etapa adicional de OCR.                    |

El MCP nativo y el gateway escuchan en loopback. El gateway verifica la pertenencia de cada pestaña al perfil y la sesión exacta del chat antes de usar Documentos. La aprobación para leer o archivar un PDF de Personal vincula el perfil, el chat, el identificador del mensaje y el SHA-256 del archivo. El gateway exige metadatos que identifiquen un único PDF y comprueba el SHA-256 descargado antes de extraer el texto. La aprobación vence a los cinco minutos y se consume una vez. Un fallo posterior al consumo requiere una aprobación nueva. Un reinicio del gateway invalida las solicitudes de lectura que quedaron pendientes.

OAuth conserva los hashes de tokens en SQLite. Los tokens de acceso duran una hora y los de renovación duran 24 horas desde su emisión. El reinicio del conector conserva autorizaciones vigentes. El segundo factor sigue siendo independiente para cada lectura de Personal.

## Archivo privado de adjuntos

`archive_whatsapp_attachment` guarda un adjunto elegido por el usuario. Admite un PDF por nombre exacto, una imagen, un GIF o un video según la posición del mensaje, y la última nota de voz disponible. El PDF se procesa con Unkernel y la nota de voz con Whisper local, si está configurado. El límite del original es de 8 MiB. Si falla la extracción, el adjunto queda disponible para descargar o volver a procesar.

`list_archived_attachments` busca por nombre, chat y tipo sin consultar WhatsApp. `read_archived_attachment` recupera por identificador el texto o la transcripción guardados y genera, en modo descarga, un enlace HTTPS de un solo uso válido durante dos minutos. Las imágenes, GIF y videos se guardan en el formato entregado por WhatsApp. Su recuperación entrega el original.

El gateway conserva originales y derivados por perfil en `/var/lib/ladybird-archives/archive.sqlite3`. El servicio crea el directorio privado y el sidecar de PDFs recibe únicamente los bytes del trabajo en curso. En Personal, cada operación de guardado, lectura de contenido o emisión de un enlace necesita aprobación de Google Authenticator. Para listar los metadatos del archivo de Personal basta la sesión OAuth vigente de Dot. El respaldo utiliza el mecanismo de copia en línea de SQLite. Cifra la copia antes de transferirla a un destino autorizado.

## Despliegue de referencia

Usa Linux con systemd, Python 3, Node.js 24.2 o posterior en `/usr/bin/node`, Nginx con TLS, Xvfb, xauth, xdpyinfo, dbus-run-session, OpenSSL y una compilación de Ladybird Agentic con MCP. Prepara el perfil Personal desde una sesión gráfica privada para enlazar WhatsApp. El enlace de Work se genera por el MCP después de iniciar los servicios.

### 1. Archivos y cuentas de servicio

Instala las unidades de [systemd](systemd/) en `/etc/systemd/system/`. Usa los usuarios de servicio `ladybird-ui` y `codex-webhook`, cada uno con un grupo homónimo y sin acceso de shell. El primero necesita escritura en `/var/lib/ladybird-ui`, con el subdirectorio privado `Downloads`. La aplicación y el lector de PDF usan los permisos de sus unidades.

Desde una copia del repo, instala los scripts con propietario root. Los comandos siguientes corresponden a una instalación nueva.

```sh
src=Tools/PrivateMcpDot
dest=/usr/local/libexec/ladybird-private-ui
sudo install -d -m 0755 "$dest" "$dest/unkernel-pdf"
sudo install -m 0755 "$src/start-browser" "$src/start-display" "$dest/"
sudo install -m 0644 "$src"/*.py "$src"/*.ts "$src"/*.mjs "$src"/*.js "$src"/package*.json "$dest/"
sudo cp -R "$src/skills" "$dest/"
sudo install -m 0644 "$src/unkernel-pdf/worker.py" "$dest/unkernel-pdf/"
sudo install -m 0644 "$src"/systemd/* /etc/systemd/system/
sudo install -m 0644 "$src"/nginx/* /etc/nginx/snippets/
sudo npm --prefix "$dest" ci --omit=dev --ignore-scripts
```

Copia `Tools/UnkernelSandboxMCP` y `Tools/ArtifactBus` del mismo checkout a `$dest/`, de modo que sean directorios hermanos. Instala las dependencias del sidecar con `npm ci`. Ejecuta [la preparación de Alpine para datos](../UnkernelSandboxMCP/README.md#one-time-offline-python-3--datadocs-provisioning-alpine) y coloca la imagen resultante con Poppler en `/var/lib/ladybird-unkernel/alpine-data.img`, con acceso de lectura para el lector. Conserva el caché de Unkernel en `/var/lib/ladybird-unkernel/cache` si la preparación lo requiere. El lector se ejecuta con la descarga deshabilitada.

### 2. Configuración y credenciales

Usa archivos de configuración administrados por root. Crea y conserva los secretos en cada VM.

| Archivo                                            | Valor                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/etc/ladybird-private-ui/gateway.env`             | `LADYBIRD_PUBLIC_ORIGIN=https://ladybird.example.com`, con el host DNS real y sin barra final. `LADYBIRD_EXECUTABLE` con la ruta al ejecutable o a `AppRun`. |
| `/etc/ladybird-private-ui/connector.env`           | `MCP_DEMO_PASSWORD` con 32 bytes aleatorios codificados en base64url, sin relleno. Conserva ese valor para que siga disponible el alta de Authenticator.     |
| `/etc/ladybird-private-ui/document-approval-token` | 32 bytes aleatorios en hexadecimal. systemd entrega este secreto al conector y al gateway.                                                                   |
| `/var/lib/ladybird-ui/mcp-gateway-token`           | Otro valor aleatorio de 32 bytes en hexadecimal, propiedad de `ladybird-ui` y con modo `0600`.                                                               |
| `/etc/ladybird-private-ui/dot-forwarder.json`      | Un objeto con `owner` igual a `demo-user`, un `topic` elegido por el operador y `notBefore` con la hora Unix en segundos desde la que corresponde notificar. |

Por ejemplo, el archivo del forwarder puede usar `{"owner":"demo-user","topic":"whatsapp-work","notBefore":0}` en una instalación nueva y vacía. Al migrar datos existentes, usa como `notBefore` el momento de activación.

Incluye `/etc/nginx/snippets/ladybird-private-mcp.nginx.conf` en el servidor TLS del dominio configurado. Ese archivo publica el conector, las vistas acotadas y la descarga por enlace privado; el MCP nativo y el gateway siguen en loopback. Valida Nginx y arranca los servicios:

```sh
sudo nginx -t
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

Vuelve al formulario, escanea el QR de alta y autoriza con el código de tu app. Para renovar el catálogo del plugin, usa **Refresh tools**. Suscribe a Dot a `demo.message.created` con el `topic` del forwarder. La entrega firma el cuerpo por HTTPS y deduplica cada evento por su identificador. El forwarder pide cada envío al conector por un socket Unix privado. El conector comprueba la suscripción vigente antes de entregar y cancela los intentos en curso cuando procesa la baja. Configura en Dot estas respuestas al JSON de `data.text`:

- `source: "ladybird", tipo: "whatsapp_linked"`. Avisa del perfil indicado por `containerId` y conserva `linkRequestId` para correlación.
- `source: "ladybird", tipo: "whatsapp_pdf_approved"`. Si la aprobación sigue vigente, llama a `read_whatsapp_shared_pdf` con los campos `chatId`, `filename` y `approvalId` del evento. Informa del estado, las páginas y la extracción parcial.
- `source: "ladybird", tipo: "whatsapp_archive_approved"`. Si la aprobación sigue vigente, llama a la herramienta indicada por `tool` únicamente cuando sea `archive_whatsapp_attachment` o `read_archived_attachment`. Envía `tool_args` más `approvalId` y responde en el chat con el resultado de esa operación.
- `source: "whatsapp"`. Los eventos `group_joined`, `new_conversation` y `subscribed_activity` llevan metadatos de actividad. El catálogo y estos avisos se limitan a Personal en este despliegue.

La herramienta que emite el enlace de Work pertenece al gateway privado. El ID de solicitud permite que una futura integración de Dot vincule el evento al enlace que emita. La extensión del catálogo público de Dot para generar enlaces queda como paso siguiente.

## Verificación

```sh
npm ci --ignore-scripts
npm test
python3 -B -m unittest discover -s test -p 'test_*.py'
```

El despliegue de referencia documenta pruebas previas en una VPS con una compilación de Ladybird que incluía la corrección de la PR #96. Allí se comprobó que Dot conservó OAuth tras reiniciar el conector, retomó automáticamente un PDF autorizado de una página y publicó el aviso real de vinculación en Work. Se verificaron dos perfiles activos vinculados a la misma cuenta. Sigue pendiente validar una segunda cuenta distinta. Esta rama usa configuración parametrizada y no se instaló sobre esa VPS.
