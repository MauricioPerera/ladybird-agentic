# Contratos y evidencia de la integración

Esta matriz distingue pruebas de código, pruebas de componentes y una entrega
observada por el cliente. Un callback simulado, un HTTP 2xx o una selección de
chat no acreditan que Dot haya recibido y procesado el evento.

| Contrato                                                                           | Base original y extensión                                                                                                                                   | Prueba correspondiente                                                                                                                                      |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| El agente descubre todas las herramientas y guías del navegador                    | Catálogo nativo MCP y extensión Skills; el proxy conserva esquemas, recursos y resultados                                                                   | `native-tools.test.mjs`, catálogo y Skills del servidor original                                                                                            |
| Suscribir incluye verificar el callback y aplicar la escucha                       | MCP Events + `mcp-events.ts`; identidad por cuenta, cliente, URL y argumentos canónicos                                                                     | `event-routing.test.mjs`, `event-protocol-contract.test.mjs`                                                                                                |
| Cada destino recibe solo su perfil y conversación                                  | Unión física de selecciones; filtro y permisos actuales antes de cada envío, incluidos envíos directos y enlaces                                            | `event-routing.test.mjs`, `published-attachment.test.mjs`                                                                                                   |
| Recibir no abre la conversación ni marca leídos                                    | Observadores de la sesión existente y recepción Signal existente, con notificación al MCP                                                                   | `selected-chats.test.mjs`, `self-signal-push.test.mjs` y fixture del forwarder                                                                              |
| No se adquieren mensajes por polling                                               | Suscripción SSE nativa antes de la reconciliación inicial; invalidaciones de pestañas/consola y cambios explícitos de control                               | `native-resource-events.test.mjs`, `test/fixtures/push-forwarder.mjs`                                                                                       |
| Un reintento procesa trabajo conocido                                              | Cola cifrada, identificadores estables y recibos por destinatario; no vuelve a consultar el observador por reloj                                            | Fixture del forwarder y pruebas de entrega                                                                                                                  |
| El primer evento de un archivo listo contiene su enlace                            | Productor de adjuntos existente extendido por perfil y manifiesto; enlace y HEAD verificados antes de encolar                                               | `attachment-push-contract.test.mjs`, pruebas de PDF                                                                                                         |
| GET/HEAD revalidan acceso a cada archivo                                           | Firma Nginx + manifiesto privado con cuenta, perfil, chat, canal y vencimiento                                                                              | `published-attachment.test.mjs`; comprobación adicional con Nginx real aislado                                                                              |
| El instalador no copia secretos de otro usuario ni concede permisos                | Clave nueva por instalación, secretos 0600 y publicación con grupo web separado; configuración A2F inicial sin concesiones                                  | `test_install_reference.py`                                                                                                                                 |
| Instalar y actualizar mantienen la misma identidad entre componentes               | `instance.env` obligatorio y validación previa al arranque; migración legacy de solo origen/operador, sin reiniciar el navegador ni regenerar datos         | `test_install_reference.py`, `test_instance_config.py`: instalación propia, conflictos, idempotencia, conservación de estado sintético y fallo de escritura |
| La primera alta usa la identidad A2F del servicio                                  | Usuario de la unidad y `LADYBIRD_IDENTITY_DB`; referencia exacta y ventana de 300 segundos, sin matricular una clave ni emitir tokens                       | `onboarding-doc.test.mjs`: ejecuta el ejemplo del README con HTTP real y bases separadas                                                                    |
| Una sesión humana no equivale a OAuth o a un ticket del visor                      | Authenticator existente, cookie Secure/HttpOnly/SameSite y solo hash en SQLite; revocación SSE sin sondeo                                                   | `human-session-auth.test.mjs`, `oauth.test.mjs`                                                                                                             |
| Leer cuerpos de red no requiere abrir DevTools                                     | Observador MCP en el pipeline Fetch original, conservando validación de documento, origen y taint                                                           | `TestRendererResponseBodyClaims.cpp`                                                                                                                        |
| La inicialización del historial respeta el orden de comandos y eventos del usuario | Espera acotada en `PageClient`, sin modificar `HistoryExecutor`                                                                                             | `TestClientScriptHistory.cpp` y suites originales de input, ViewSource y Picture-in-Picture                                                                 |
| Cerrar una vista previa no concede escritura                                       | Autorización de ciclo de vida distinta de mutación; conserva pausa, bloqueo y techo WebMCPOnly                                                              | `TestMCPNativeQAFixes.cpp`                                                                                                                                  |
| Un popup autorizado conserva perfil y techo sin heredar concesiones de otro sitio  | Hub crea la vista hija con metadata del opener nativo antes de inicializarla; `opener_tab_id` es de solo salida y las invalidaciones usan `ladybird://tabs` | `TestMCPNativeQAFixes.cpp`: modos/pin/techo, pausa, taint, bloqueo, cuota y perfil privado; prueba GUI/Hub aislada adicional                                |

## Límites que deben conservarse

Las causas de error seguras y la adaptación de recursos SSE al MCP Events del
host se documentan en `NATIVE-ERRORS.md` y `RESOURCE-STREAMS.md`.
`native-tool-errors.test.mjs` usa el SDK real y un socket nativo de prueba.
`resource-webhook-http.test.mjs` comprueba HTTP/SSE y callback firmado, con
adquisición y autenticación ficticias declaradas; `resource-webhook.test.mjs`
cubre aislamiento, baja independiente, pausa antes de firmar, recuperación,
IDs estables y rechazo de IDs de pestaña reutilizados. La matriz no convierte
esos fixtures en evidencia de recepción por Dot: se exige observar aparte su
registro real, evento de navegador, recibo y turno de procesamiento.

La prueba optativa del navegador original en `RESOURCE-STREAMS.md` añade
OAuth/TOTP reales de una identidad ficticia, firmas y recibo HTTP del evento
producido por el renderer; sigue sin acreditar un turno de Dot.
`resource-client-auth.test.mjs` exige que el autorizador de eventos coincida con
el proveedor OAuth original en sus segundos Unix, vencimiento y revocación.

`onboarding-doc.test.mjs` arranca el conector original en otro proceso con una
identidad ficticia separada de los eventos. Ejecuta el cuerpo Python documentado:
la preparación de alta responde 403 antes de la aprobación y 200 después. La
cuenta permanece sin matricular. Este caso no prueba una app Authenticator en
un teléfono ni la conexión del host Dot.

El visor normal y SSE de recursos tienen contratos adicionales en
`RESOURCE-STREAMS.md` y `NATIVE-APPROVAL.md`. `test_review_gateway_http.py` y
`tab-review-http.test.mjs` prueban la ruta y errores HTTP; los casos de
`test_generic_tab_review.py` declaran sus dobles de navegador/sesión.
`mcp_owned_resource_streams_preserve_legacy_and_other_consumers` usa TCP nativo
real con un delegate fixture. `resource-http.test.mjs` usa el SDK y HTTP reales;
`resource-relay.test.mjs` usa HTTP/socket reales con un servidor de navegador
fixture. Ninguno equivale por sí solo a una recepción de Dot.

`test_display_readiness.py` arranca Xvfb real con una Xauthority temporal y recibe
el aviso del `systemd-notify` real por su socket, incluido el barrier. Una única
conexión `xdpyinfo` posterior confirma que la pantalla ya acepta clientes. Los
casos negativos declaran su servidor ficticio; EOF o pantalla equivocada no
notifican disponibilidad. Este contrato de arranque no equivale a una prueba del
gestor systemd completo ni concede permisos del navegador.

La prueba optativa `test/fixtures/native-browser-smoke.py` ejecuta el paquete real
Qt/renderer con un perfil desechable, OAuth/TOTP y una página ficticia. Comprueba
la preparación normal por MCP, el gate de sesión humana y la entrega de un clic
acotado por SSE público, conservando su política de prueba. Su recibo declara
`dot_tested:false` y `production_accessed:false`: no sustituye la aprobación ni
la recepción real del usuario en producción.

- La cola de reintentos no es un historial. El payload vence como máximo a los
  30 minutos desde su inserción, o antes por vencimiento del destino o agotamiento
  de cinco intentos privados reservados antes del envío. La suspensión legacy
  comprobada no consume un intento, pero conserva su deadline. Un proceso apagado
  limpia lo ya vencido al arrancar; borrar el payload no promete borrado físico
  del soporte. `general-retry-retention-contract.test.mjs` y
  `legacy-retention-contract.test.mjs` comprueban también una caída del broker.
- Los tests Signal usan la fuente real del observador y vectores criptográficos
  independientes, pero sus módulos de WhatsApp/protobuf son dobles. No prueban
  todos los ratchets, grupos ni una nueva sesión real por sí solos.
- Los buffers de la página son acotados. No se promete un historial completo ni
  recuperación ilimitada de mensajes durante una desconexión.
- No se promete entrega exactamente una vez frente a un crash ocurrido después
  del POST y antes de registrar su recibo. El cliente también deduplica por ID.
- Los permisos continuos de documentos/eventos se comprueban por perfil y página.
  Cambiar permisos exige A2F; usar una acción ya autorizada no exige otro código.
  La sesión humana del visor no concede permisos de escritura ni administración.
- Un cambio de destino no prueba autorización para reasignar eventos anteriores.
  Las suscripciones antiguas sin alcance verificable necesitan una migración
  comprobada; no se infiere consentimiento de una selección global mutable.

## Cierre de la verificación

El ensayo `test/totp-onboarding-automation.test.mjs` automatiza la primera alta
mediante HTTP real al conector original, con reloj controlado y bases temporales
en un proceso de fixture. Su autenticador independiente pasa los seis vectores
SHA1 de RFC 6238 y suministra códigos al formulario original. Incluye referencia
incorrecta, aprobación vencida, códigos incorrectos/vencidos/reutilizados,
activación, sesión humana, intercambio PKCE, inicialización MCP y reconexión.
No instala una identidad en la VPS ni prueba el cliente Dot, la cámara/QR o la
aplicación Google Authenticator. El reloj controlado existe solo en el fixture.

Antes de declarar un despliegue verificado deben pasar la compilación y las
suites nativas originales, los controles Local Actions y la CI. Después se
requiere una prueba desde el cliente real: alta propia, mensaje/archivo nuevo
capturado automáticamente, procesamiento observado, rechazo de otro perfil/chat
y cancelación, sin reenvíos manuales.

La aprobación remota de diálogos Qt requiere además conectar el canal humano al
visor original y comprobar una decisión humana y el resultado de la herramienta.
Las pruebas con superficies o servidores simulados no sustituyen esa prueba.
