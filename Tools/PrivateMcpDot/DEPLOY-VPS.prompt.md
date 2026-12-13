# Prompt para desplegar Ladybird Agentic y Dot en una VPS

Actúa como agente de despliegue. Prepara Ladybird Agentic en mi VPS para que mi cliente MCP controle el navegador con todas sus herramientas nativas y sus perfiles aislados. WhatsApp y LinkedIn son sitios que el navegador puede usar, no un catálogo que limite la navegación. Usa el despliegue de referencia del proyecto y deja evidencia de cada comprobación.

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

Identifica la distribución, la arquitectura, systemd, Nginx, el estado de DNS y TLS, los puertos y los servicios existentes. Comprueba Node 24.2 o posterior, Python 3.11 o posterior con venv, websockify y noVNC, y la disponibilidad del binario de Ladybird Agentic para esa plataforma. Si usas un [binario publicado](https://github.com/MauricioPerera/ladybird-agentic/releases), valida su SHA-256 y comprueba que admite todas las opciones del script `start-browser` de esta revisión, incluido el canal humano de aprobaciones. No combines unidades nuevas con un ejecutable que no las soporte. Para una instalación con PDFs, verifica también la imagen Alpine con Poppler y el sidecar de Unkernel.

## Instalación

1. En una VM nueva, ejecuta `sudo bash Tools/PrivateMcpDot/install-reference --origin DOMINIO_HTTPS --owner OPERADOR --topic TEMA` desde la raíz del checkout. Usa primero `--stage DIRECTORIO_VACÍO` con los mismos argumentos para inspeccionar los archivos. El staging no activa servicios ni instala paquetes. La instalación real crea el venv del visor con `requirements-viewer.txt`; no usa pip global. Los argumentos del instalador no conceden permisos de documentos ni crean una suscripción de eventos.
2. En una actualización, identifica el layout y la revisión instalados. Usa `sudo bash Tools/PrivateMcpDot/install-reference --update --native-package PAQUETE_EXTRAIDO` del mismo candidato revisado. Para instalaciones legacy añade `--previous-source CHECKOUT_ANTERIOR`; no crees un manifiesto basándote ciegamente en archivos instalados. El comando prepara dependencias, migra la identidad existente, respalda en frío, activa el conjunto y verifica los procesos. Conserva las personalizaciones; si hay conflicto detente sin sustituirlas. No copies otro entorno ni regeneres claves, permisos, OAuth o Authenticator.
3. Configura las cuentas de servicio y los archivos de entorno según la guía. Descubre los perfiles y conversaciones de esta instalación mediante MCP. Las suscripciones verificadas aportan sus propios filtros; no copies nombres, números, IDs ni callbacks de otra instalación. Genera los secretos en el servidor con permisos restringidos y conserva los existentes al actualizar. Usa mi dominio para el conector OAuth. Deja el MCP nativo y el gateway en loopback y publica mediante Nginx con TLS solo las rutas previstas por la referencia, incluidos el autorizador de adjuntos y los endpoints internos de sesión humana. Esta topología usa HTTPS directo, sin túnel. El navegador mantiene la protección SSRF y permite navegación y lectura por defecto sin lista blanca de sitios.
4. El arranque inicial provisiona sólo las skills empaquetadas ausentes, antes de que el navegador abra el almacén. El actualizador reemplaza assets originales conocidos con el navegador detenido y conserva archivos propios; una guía editada produce un conflicto explícito antes de parar servicios. No escribas el almacén cacheado, no concedas administración ni uses `save_skill` para instalar esta versión. Verifica las skills por MCP después del arranque. Conserva el puente `open_tab_review`, incluido `nativeSurface`, que reutiliza el servicio y la sesión humana existentes.
5. Valida la configuración de Nginx y arranca las unidades documentadas. Si autorizo la lectura de mensajes, agrega `LADYBIRD_DOT_READ_MESSAGES=1` a `connector.env` y refresca las herramientas del plugin. Si el perfil ya está vinculado, reutiliza esa sesión. Cuando haya que vincular una cuenta, deja que yo escanee el QR y confirme Google Authenticator desde el teléfono.

Guarda las claves y los códigos de un solo uso fuera de los logs y del informe. El usuario realiza los pasos de autenticación en su propio dispositivo.

Deja lista la plantilla instalada en `/usr/local/libexec/ladybird-private-ui/DOT-TASK.md` con el dominio y el tema de esta instancia. Yo la activo en mi propio Dot. El MCP debe describir cómo resolver los perfiles y chats y completar `events/subscribe` con el callback de ese cliente. No elijas un destino antiguo ni el último de la cuenta: una selección de chat no identifica al receptor. Cambiar permisos exige A2F; una acción cubierta por un permiso continuo vigente no exige otro código, tampoco por cada archivo. Los perfiles siguen aislados y usan el mismo modelo de permisos.

## Comprobaciones de entrega

- Verifica que el conector responde por HTTPS y rechaza una llamada sin autorización. Confirma en el servidor que el MCP nativo y el gateway escuchan en loopback.
- Comprueba que conector, gateway y reenviador cargan el mismo origen y operador de esta instalación, sin mostrar sus secretos. La validación de `instance_config.py check-env` debe pasar antes del arranque. Una actualización de esta configuración no necesita reiniciar Ladybird/pantalla ni modificar sesiones o permisos; activa solo los servicios actualizados cuando no haya revisiones ni trabajos en curso.
- Para incorporar SSE de recursos, actualiza el navegador nativo y todos los módulos del transporte del mismo candidato; conserva la identidad y los adaptadores locales. Sigue `RESOURCE-STREAMS.md`: verifica la capacidad negociada, la convivencia con consumidores legacy y una invalidación real sin sondeo. No la confundas con una suscripción de mensajes ni cambies permisos para hacer pasar la prueba. Un backend antiguo conserva las herramientas y lectura existentes, sin anunciar SSE nuevo.
- Comprueba que `open_tab_review` normal usa el visor existente de una sola pestaña y exige la sesión humana, y que los errores de configuración/ámbito/vencimiento/upstream son útiles sin exponer argumentos o secretos. Una prueba con fixture no autoriza efectos reales ni otras operaciones.
- Comprueba `list_whatsapp_profiles` y las skills `whatsapp-chats-native` y `whatsapp-files-native` para cada perfil autorizado. Limita la verificación al esquema y al conteo. Comprueba que un ID de chat de un perfil se rechaza en otro.
- Si habilité la lectura de mensajes, verifica que Dot ve `read_whatsapp_messages`. Para probar texto, usa solo el chat de prueba que yo indique. La herramienta consulta WhatsApp Web en el momento, devuelve hasta diez mensajes ya cargados y evita crear un historial de mensajes en Ladybird. Abrir el chat puede marcar mensajes como leídos.
- Si habilité los PDFs, prueba primero el sidecar con un PDF sintético. Comprueba que el permiso de documentos se concede por perfil y página con A2F, persiste al reiniciar y no requiere otro código por archivo. Usa un archivo real solo si lo indico.
- Si se configuraron eventos, exige una suscripción real del cliente, verificación de su callback, filtros de perfil/chat aplicados en el servidor y escucha aplicada antes de confirmar. Prueba mensaje y PDF nuevos autorizados: el primer evento del PDF debe contener su enlace válido y el cliente debe procesarlo sin duplicados. No reenvíes eventos manualmente. Comprueba también rechazo de otro perfil/chat y cancelación. Distingue las pruebas simuladas, el HTTP aceptado y el turno real de Dot. La adquisición debe ser push nativo, sin polling, cron ni escaneos periódicos.

Si una actualización falla, restaura únicamente los ejecutables y archivos de despliegue reemplazados y comprueba que la versión anterior responde. No restaures una copia antigua de sesiones, política, OAuth ni Authenticator sobre cambios posteriores del usuario. Al terminar, indica el commit, el endpoint HTTPS del conector, los servicios activos, qué pruebas completaste y qué pasos de autenticación humana quedan pendientes. Usa resultados sintéticos o conteos en el informe.
