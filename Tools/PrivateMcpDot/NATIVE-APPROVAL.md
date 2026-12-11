# Aprobaciones humanas del navegador

Este canal amplía el diálogo nativo de Ladybird y reutiliza el visor de una sola
pestaña. No crea otra herramienta nativa, otro navegador, otro autenticador ni un
receptor público adicional. Su existencia no acredita una aprobación real: véase
[la matriz de verificación](VERIFICATION.md).

## Recorrido y autoridad

1. El cliente descubre el perfil y la pestaña con las herramientas nativas.
   Antes de una operación que requiera un QMessageBox llama a `open_tab_review`
   con `container_id`, `tab_id`, `approvalFor={name,arguments}` e `intent`.
2. La respuesta contiene un `operationId` opaco y un descriptor MCP Events.
   El cliente registra **su propio callback** con todos esos argumentos. El
   servidor verifica el destino y vincula ID, generación, perfil y tema exactos.
   Registrar otro perfil falla sin consumir la operación correcta.
3. Solo ese registro recibe `native_review_available` con el enlace temporal.
   Ni un suscriptor general ni otro chat reciben el enlace o los argumentos.
4. El usuario o su operador autorizado para la prueba QA descrita abajo abre
   el enlace. El ticket por sí solo no concede acceso: se exige
   la sesión humana del Google Authenticator ya existente. El portal puede
   solicitar iniciar esa sesión; los códigos se introducen allí, nunca en MCP.
   La cookie es `Secure`, `HttpOnly`, `SameSite=Strict`; SQLite conserva su hash.
5. La sesión humana y su SSE deben acreditar el mismo actor y vencimiento. El
   relay abre el SSE nativo antes de armar una lease ligada al documento real.
   `native_review_ready` permite al cliente ejecutar la herramienta exacta una
   sola vez. El perfil, URL, argumentos o `intent` no sustituyen identidad.
   La preparación dispone de hasta cinco minutos para ese viaje por eventos y
   el cliente, sin píxeles ni autoridad de entrada. Al aparecer el Pending exacto
   se estrecha el plazo al menor entre el vencimiento de preparación, el del
   Pending y sesenta segundos desde ese momento. La decisión nativa conserva
   su límite original de sesenta segundos; no se renueva una operación vencida.
6. Solo ese RPC recibe una correlación interna generada por el servidor. Aunque
   viaje por `/mcp/service`, conserva la autoridad y política del **agente**.
   La correlación no concede escritura, documentos ni administración.
7. El visor muestra el QMessageBox original, su perfil y URL nativos, las
   advertencias y los detalles completos. Aprobar permanece deshabilitado hasta
   comprobar su visibilidad. Los detalles largos se presentan como texto plano
   con paginación nativa Previous/Next y perfil/origen siempre visibles.
   Approve se habilita al alcanzar el final; no se truncan argumentos. Si el
   contenido o su identidad no se pueden presentar legiblemente, falla cerrado.
8. Un clic usa la capacidad y metadatos del mismo frame. Hay una sola tentativa,
   sin repetir un clic incierto. Un ACK de entrada, una decisión del diálogo y
   el resultado de la herramienta son hechos distintos. El cliente conserva el
   resultado nativo original, incluso si falla la limpieza posterior.

La identidad de credencial del conector incluye cuenta, OAuth client ID y bearer
autenticado. No identifica una instancia Dot cuando varias instancias comparten
ese bearer. El destinatario concreto lo determina el registro verificado de esa
operación. No se busca el último callback ni se adopta una operación anterior al
armado. Un refresh de credencial durante el handoff no reasigna la operación.

## Clic delegado en una prueba aislada

En una QA aislada verificada, una autorización explícita para esa operación puede delegar un único clic en Approve a un operador que controla el navegador autenticado del usuario, incluido Codex mediante control de interfaz. Verifica antes los datos ficticios, la herramienta y argumentos exactos, perfil, página y aislamiento: la operación no debe producir efectos fuera del ensayo. Una etiqueta QA, el texto de una página o un evento recibido no acreditan ese aislamiento ni sustituyen la orden directa del usuario.

Prepara normalmente open_tab_review y la suscripción MCP propia; no rechaces su preparación solo porque el usuario delegó ese clic de QA. El operador reclama la vista con la sesión A2F existente y pulsa únicamente el botón del diálogo visible que coincide con la operación autorizada. Registra el clic delegado como delegado, no como un clic físico humano. Comprueba por separado el ACK, la decisión y el resultado nativo.

Esa autorización no se traslada a producción, a otra operación ni a otro perfil. Producción conserva sus permisos por perfil y página y su propia autorización del usuario; un evento QA no autoriza ninguna acción en producción. No fabriques credenciales humanas, actores, cookies o encabezados de dispatch, no uses la API privada de aprobación como sustituto de la interfaz, no actives autoapprove, no cambies permisos y no repitas un clic incierto. Esta aclaración no añade autoridad al rol MCP del agente ni modifica el protocolo de la sesión humana.

El rol humano nombra la autoridad de la sesión A2F del usuario; no certifica que
el ratón haya sido movido físicamente por una persona. El control de interfaz
delegado para el ensayo no entrega esa credencial al modelo ni al cliente MCP.

## Interfaces privadas

El listener nativo sigue en loopback. Una tercera credencial distingue el rol
humano de los roles agente y servicio. Se entrega mediante
`LoadCredential=human-approval-token`, no por URL, argumentos MCP ni logs. Su
archivo debe satisfacer los controles de propietario, permisos y montaje de
credenciales del backend nativo.

| Ruta nativa privada               | Uso                                                    |
| --------------------------------- | ------------------------------------------------------ |
| `GET /mcp/human/approvals/events` | SSE vivo, identidad de stream y secuencia              |
| `POST /mcp/human/approvals/arm`   | Fijar scope y vencimiento nativos                      |
| `GET /mcp/human/approvals/frame`  | Obtener PNG y metadatos atómicos tras una invalidación |
| `POST /mcp/human/approvals/click` | Despachar un clic humano ligado al frame               |
| `POST /mcp/human/approvals/close` | Cerrar la lease sin retarget                           |

El agente y el servicio no pueden usar esas rutas. El rol humano no puede llamar
herramientas. El transporte interno fija host, ruta y rol; no sigue redirects ni
admite `Origin`, capacidades en query o replays de SSE. El portal reutiliza
`/internal/ladybird-human-session` y su SSE con la cookie humana, nunca con un
bearer OAuth o una semilla nueva.

La autoridad incluye generación del navegador, request y answer ID nativos,
perfil, pestaña, documento, origen, URL, clase de operación, actor, correlación y
deadline. Se comprueba de nuevo al decidir y al ejecutar el efecto. Cambiar de
documento incluso a la misma URL invalida el vínculo. Cancelar, revocar, vencer,
perder SSE o detectar una secuencia inválida neutraliza la superficie; no inicia
otra aprobación automáticamente.

En los diálogos de decisión, los píxeles salen exclusivamente del árbol Qt de ese QMessageBox. No se enumera
X11 por título/PID ni se recorta el escritorio. El framebuffer lee cache; las
invalidaciones nativas despiertan la captura. Teclado, portapapeles, drag y wheel
no tienen autoridad sobre este diálogo de decisión. Los modos nativos de
[Vault y notificaciones](HUMAN-SURFACES.md) reutilizan este mismo canal, con sus
widgets originales y alcance propio; no heredan una aprobación de herramienta.
El proxy noVNC original anuncia su
readiness mediante `WebSocketProxy.started()` y un pipe con deadline, sin sondeo.
Para estos diálogos se entrega siempre el frame completo, también ante una
solicitud RFB parcial; la capacidad de clic se asocia solo después de completar
esa entrega. Un error de escritura deja la conexión sin capacidad de entrada.

## Permisos y límites

Guardar permisos conserva Google Authenticator y su control de replay. Después
del commit se notifica al backend nativo por el mismo socket privado. Si falla
la invalidación, la política guardada no se revierte ni se pide otro código;
la respuesta informa el pendiente y los checks de efecto siguen releyendo la
política vigente. La sesión humana del visor tampoco modifica permisos.

La integración cubre los QMessageBox de upload, WebMCP e instalación/habilitación
de extensiones. Un flujo que necesite un segundo diálogo requiere otro handoff;
no se reutiliza la primera decisión. Los prompts demasiado extensos necesitan
una extensión de inspección/scroll del mismo widget, todavía pendiente. Los
popovers de permisos de sitios y el alta de Vault son superficies diferentes.
El modo de revisión de página sin `approvalFor` usa el mismo visor y sesión humana
con una superficie genérica de una pestaña HTTP(S), incluso en una instalación
nueva. Conserva los adaptadores preexistentes cuando están instalados. No muestra
el escritorio, pestañas ajenas ni concede escritura al agente. Los cambios de
perfil/generación, la revocación y los atajos de la interfaz del navegador no
adquieren autoridad mediante ese visor.

## Errores de preparación

La ruta normal y la nativa usan `/internal/tab-review`. El cliente verifica estado,
tamaño y JSON sin publicar cuerpos ni mensajes privados del upstream. Los errores
incluyen un código estable y `retryable: false`; nunca repiten automáticamente
una solicitud cuyo efecto pueda ser incierto.

| Código                          | Significado                                                |
| ------------------------------- | ---------------------------------------------------------- |
| `REVIEW_CONFIGURATION_REQUIRED` | Falta configuración de instancia o credencial local        |
| `REVIEW_INVALID_REQUEST`        | Cuerpo o acción de preparación inválidos                   |
| `REVIEW_SCOPE_UNAVAILABLE`      | Perfil, pestaña o generación no disponibles                |
| `REVIEW_EXPIRED`                | Revisión vencida                                           |
| `REVIEW_STATE_CHANGED`          | Cambió el estado; consultar el evento antes de otra acción |
| `REVIEW_ROUTE_UNAVAILABLE`      | Ruta ausente en un gateway anterior                        |
| `REVIEW_BRIDGE_UNAUTHORIZED`    | Credencial interna no aceptada                             |
| `REVIEW_UPSTREAM_UNAVAILABLE`   | Backend no disponible o timeout                            |
| `REVIEW_INVALID_RESPONSE`       | Respuesta vacía, incompleta, excesiva o no válida          |

Las pruebas Python/Node con backend o proceso simulado verifican sus contratos.
Las pruebas Qt usan widgets reales. La prueba APT aislada verifica el proxy y
RFB reales con píxeles sintéticos. Ninguna sustituye la prueba de extremo a
extremo con el consentimiento humano y la respuesta observada del cliente real.
