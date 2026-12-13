# Causas seguras de errores nativos

Las respuestas correctas, imágenes, esquemas y envelopes originales se conservan.
Las denegaciones de control conocidas se convierten en errores de protocolo MCP:
el host actual descartaba el texto de `isError:true` y mostraba únicamente
`INVALID_ARGUMENT`. Cada error expone `reason`, `next_action` y `retryable:false`.

| Causa                                                                                                               | Código MCP | Acción siguiente                                             |
| ------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------ |
| `documents_permission_required`                                                                                     | -32020     | Solicitar el enlace A2F del perfil/página                    |
| `write_permission_required`                                                                                         | -32020     | Consultar y solicitar su permiso de escritura                |
| `administration_permission_required`                                                                                | -32020     | Solicitar la concesión de administración                     |
| `page_blocked`, `policy_unavailable`, `permission_changed`                                                          | -32020     | Revisar política/estado; no repetir una escritura incierta   |
| `target_unavailable`                                                                                                | -32021     | Descubrir las pestañas accesibles de ese perfil              |
| `agent_paused`                                                                                                      | -32022     | El operador reanuda desde el navegador                       |
| `network_capture_unavailable`                                                                                       | -32027     | Consultar peticiones/cuerpos terminados del documento actual |
| `native_invalid_arguments`                                                                                          | -32602     | Consultar el esquema actual en `tools/list`                  |
| `native_operation_rejected`                                                                                         | -32023     | Comprobar estado antes de repetir una acción                 |
| `native_transport_unavailable`, `native_protocol_rejected`, `native_response_invalid`, `native_response_incomplete` | -32024     | Comprobar la conexión nativa                                 |

La lista corresponde exactamente a mensajes de control del código nativo actual.
No clasifica texto de páginas ni adivina permisos. Una pestaña inexistente o
fuera del acceso autorizado comparte `target_unavailable`, para no revelar su
existencia. El fallback nunca refleja argumentos, URLs, contenido, rutas locales,
credenciales ni objetos arbitrarios del backend. Un código nuevo desconocido
requiere ampliar esta tabla con su contrato y pruebas; no se concede acceso.

`native-tool-errors.test.mjs` verifica el error recibido por el SDK real y la
ausencia de reflejo de secretos en errores del socket original. Esto no acredita
por sí solo su representación en Dot; esa observación se registra aparte.
