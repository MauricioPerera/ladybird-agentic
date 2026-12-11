# Recursos nativos por SSE

## Entrega a hosts sin cliente SSE de recursos

`events/list` anuncia también `ladybird.resource.updated` si el backend ofrece
streams nativos con propietario. Se registra por el MCP Events ya existente, con
el callback HTTPS verificado del host y estos argumentos:

```json
{ "topic": "ladybird.resources", "containerId": "<perfil descubierto>", "resourceUri": "ladybird://tabs" }
```

`containerId` es obligatorio y el servidor filtra el snapshot antes de comparar
cambios. No se retransmite actividad de otro perfil. El evento contiene solo
`source:ladybird`, `tipo:native_resource_updated`, `containerId`, `resourceUri` y
correlación con su destinatario; no incluye títulos, URLs ni contenido. El host
puede leer entonces el recurso autorizado o llamar a las herramientas nativas.
Esto adapta SSE a MCP Events, no hace pasar webhooks por SSE directo del host.

Se reutilizan `ResourceSession`, el socket privado y el stream original; no hay
lecturas periódicas. El alta verifica el callback antes de abrir su escucha,
suscribe antes del snapshot y solo confirma al quedar conectado. Consola y
notificaciones por pestaña y descargas por perfil conservan sus permisos actuales.
Las pestañas son metadata autorizada por lectura, como `list_tabs`.

La tabla aditiva `mcp_resource_event_state` conserva el ámbito, época nativa,
digest e ID pendiente. Los recibos existentes acreditan la entrega: una
reconciliación del mismo estado confirmado no genera otro aviso; una entrega
incierta conserva su ID en el reintento. No se promete historial ni exactamente
una vez tras un fallo remoto. El EOF dispara recuperación de conexión acotada,
no un escaneo. Los plazos de entrega y vencimiento no adquieren páginas.

El cambio de época invalida las URIs ligadas a IDs de pestaña; el registro falla
con `resource_scope_changed` hasta cancelar y redescubrir. La metadata por perfil
puede reconciliar sin heredar IDs de otro navegador. Un registro fallido no
impide que otros destinos válidos se recuperen. La baja o el vencimiento cancelan
solo los trabajos de ese destinatario. OAuth, permisos y pausa nativa se
recomprueban antes de entregar y después de esperas, incluido DNS antes de firmar.

`resource-webhook-http.test.mjs` usa HTTP/SSE y un callback HTTP firmado reales,
con navegador y autenticación explícitamente ficticios. `resource-webhook.test.mjs`
controla carreras, reinicio, permisos y reconexión con dobles declarados. Ninguna
de estas pruebas sustituye la recepción y procesamiento observados en Dot.

El conector conserva `resources/list`, `resources/templates/list` y
`resources/read`. También publica `resources.subscribe: true` cuando el navegador
activo anuncia la extensión nativa `io.ladybird/resource-streams` versión 1 y el
puente privado está disponible. Con un navegador anterior mantiene la ruta
original de herramientas y recursos de lectura, sin anunciar suscripciones que
no puede entregar.

## Cliente MCP

1. Inicializa el MCP con OAuth y conserva el `Mcp-Session-Id` devuelto.
2. Abre `GET /mcp` con ese ID, el mismo cliente OAuth y `Accept:
text/event-stream`.
3. Usa `resources/subscribe` con una URI descubierta. La confirmación acredita
   el interés nativo y una lectura inicial autorizada. Después consulta
   `resources/read`; no obtienes contenido de página en la notificación.
4. `notifications/resources/updated` indica que debes volver a leer esa URI.
   Una invalidación durante una lectura conserva otro trabajo pendiente. No se
   adquieren recursos por reloj, cron ni consultas periódicas.
5. `resources/unsubscribe` elimina solo ese interés. `DELETE /mcp` cierra solo
   la sesión pública de ese cliente, sin cerrar sesiones del navegador.

Las comprobaciones posteriores a una espera asíncrona conservan la conexión,
generación e interés exactos. Un EOF durante el alta o su reconciliación no puede
confirmar una escucha desconectada; una autorización tardía no inicia una lectura
o entrega de la generación cancelada. La baja no puede retirar los bytes de una
entrega que ya se hubiera iniciado antes de observarla.

Los recursos de consola/notificaciones de pestaña quedan vinculados a su perfil y origen iniciales. Una
migración no traslada la suscripción a otra cuenta. Se comprueban OAuth, la
lectura nativa y los permisos actuales de eventos de perfil/página antes de
entregar. `ladybird://tabs` es metadata de navegación y sigue la autorización
nativa de lectura, como `list_tabs`: descubrir una URL nueva no exige conceder
eventos a ese sitio. Los recursos de contenido globales exigen permiso de eventos en todo su ámbito actual;
si necesitas un ámbito menor, usa la plantilla de pestaña, origen o contenedor.
La ausencia de permiso devuelve un error; nunca concede facultades ni ejecuta
Authenticator por cuenta del usuario.
Si se revoca o cambia el ámbito de un recurso ya suscrito, se elimina ese
interés sin interrumpir otros recursos autorizados de la misma sesión. Una
revocación de OAuth sí corta la conexión completa. Una lectura tardía de una
generación anterior no puede cerrar una suscripción que la haya reemplazado.

## Transporte y límites

Se reutilizan `StreamableHTTPServerTransport` del SDK, el socket privado existente
y el SSE nativo de Ladybird. El proceso que ya posee la credencial ordinaria del
navegador conserva esa credencial. No se entrega al frontend, cliente o modelo;
no se usa el rol humano o de servicio para suscribirse.

La extensión nativa recibe un identificador aleatorio privado mediante
`X-Ladybird-Resource-Consumer`. Vincula los intereses a una conexión SSE viva.
Las bajas y el cierre eliminan exclusivamente esos intereses. El conjunto legacy
se conserva separado para consumidores directos y el reenviador existente; el
conector público nunca ejecuta un DELETE global nativo. Los streams nuevos no
reciben los logs globales del canal legacy. La lectura nativa se revalida antes
de una invalidación y el conector comprueba de nuevo sus propios permisos antes
de transmitirla.

Hay un máximo de 64 sesiones públicas, cuatro canales del puente y 128 recursos
por stream. La reserva de sesión precede a las esperas de inicialización; un
probe abortado libera su reserva. Un GET sin intereses no ocupa un canal nativo;
la primera suscripción lo abre y la última baja lo libera. Las invalidaciones coalescen por URI sin crear
un waiter por cada evento. El receptor lento se desconecta en vez de acumular
una cola ilimitada; el stream se renueva después de 128 notificaciones. Los
heartbeats mantienen el transporte y no leen páginas ni generan actividad.

Al perder GET se cierra su interés físico y se conserva la selección en esa
sesión MCP. Un GET posterior vuelve a suscribir antes de reconciliar y emite una
invalidación de cada recurso autorizado, porque la última entrega anterior al
EOF puede ser incierta. No hay reconexión por sondeo en el
servidor. Las sesiones vencen con su plazo de autenticación y pueden necesitar
una nueva inicialización después del reinicio del conector. Si cambia la generación
del navegador se cierra la sesión de recursos: el cliente vuelve a descubrir las
URIs y no hereda IDs de pestaña de otro navegador o cuenta. OAuth y los permisos
persistentes no se reinician por ello. No se promete replay
durable, historial ni entrega exactamente una vez. Esto es independiente de
MCP Events y sus webhooks verificados, cuya persistencia y recibos no cambian.

## Instalación y verificación

El instalador incluye los módulos de visor y transporte y desactiva buffering y
caché en `/mcp`. Para actualizar, prepara navegador, conector y reenviador del
mismo candidato, ejecuta la migración de identidad y conserva las configuraciones
y bases existentes. No sustituyas permisos, OAuth, TOTP, claves, perfiles ni
suscripciones por archivos de una instalación nueva. No actives una versión
mezclada de frontend nuevo y navegador antiguo esperando SSE: la capacidad queda
ausente hasta que el backend compatible esté disponible.

Pruebas deterministas: `TestMCPAutomation.cpp` ejercita conexiones TCP del servidor
nativo y convivencia legacy; `resource-http.test.mjs` usa el SDK HTTP real;
`resource-relay.test.mjs` usa HTTP y socket privados reales con un backend fixture;
`resource-session.test.mjs` controla las carreras con dobles declarados. Las
suites habituales no acreditan por sí solas un renderer ni un turno de Dot.

La prueba optativa siguiente arranca **otro proceso de prueba del navegador
original**, con Xvfb y un perfil temporal sin cuentas. Requiere Node 24.2+, las
dependencias de este directorio, el venv del visor, websockify y noVNC del host.
Falla si el puerto privado de prueba está ocupado; no detiene un servicio ajeno.
Ejecuta OAuth/Authenticator con una identidad ficticia, prepara la revisión normal
por MCP, rechaza el claim sin sesión humana, captura el renderer, ejecuta un clic
acotado sobre el botón ficticio y recibe su evento por el MCP público. También
suscribe el adaptador MCP Events, provoca un cambio de pestaña mediante el
navegador real y verifica firma, procesamiento y recibo del callback HTTP de
prueba. Comprueba causas distintas para una pestaña inaccesible y la captura sin
permiso de documentos. El transporte del callback loopback es exclusivamente
del fixture; el firmante y validación DNS/HTTPS de producción no se sustituyen:

```sh
viewer-venv/bin/python -I -B Tools/PrivateMcpDot/test/fixtures/native-browser-smoke.py \
  --app-run /ruta/al/paquete/squashfs-root/AppRun \
  --output /ruta/privada/browser-resource-smoke.json
```

El recibo solo contiene marcadores, hashes y resultados; no guarda tokens, cookies
ni semillas. El clic de este test llama al backend de la superficie con su sesión
ficticia validada: no acredita un clic CUA, una aprobación Qt ni un turno de Dot.
No abre DevTools ni conecta cuentas, perfiles o servicios de producción.
