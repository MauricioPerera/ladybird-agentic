---
type: 'Architecture'
title: 'WhatsApp desde la captura hasta la entrega'
description: 'Rutas de chat propio, grupos, conversaciones individuales y archivos. Qué acredita cada etapa.'
tags: ['whatsapp', 'dot', 'eventos']
---

# WhatsApp desde la captura hasta la entrega

Para investigar un mensaje, identificá el perfil, el chat, la dirección del mensaje, su tipo y la hora de origen. Buscá el ID de evento en la [cola y en el receptor](./dot.md). La existencia de un texto en Folio por sí sola deja abierta la pregunta de si Dot recibió el aviso.

## Observadores del navegador

Ladybird actúa dentro de la pestaña de WhatsApp Web. En esta revisión el capturador accede a `WAWebCollections` y registra observadores en `Msg`. La [colección de chats elegidos](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/whatsapp-selected-chats.js#L105-L109) observa altas y cambios de tipo, cuerpo y acuse. La [ruta de señales del chat propio](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/whatsapp-self-signal.js#L423-L424) observa altas y cambios de tipo. Hay observadores separados para [cambios de conversación](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/whatsapp-chat-events.js) y [archivos](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/whatsapp-attachment-events.js). El [reenvío](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L1080-L1128) recoge lo observado. Los [eventos nativos de recursos](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/native-resource-events.mjs) sirven para despertar el trabajo.

Los puntos de entrada inspeccionados usan la sesión de WhatsApp Web. El [manifiesto de paquetes del conector](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/package.json) y esos observadores no acreditan una dependencia directa de Baileys. El origen histórico del diseño no se deduce de las dependencias.

## Enrutamiento

| Origen | Decisión | Identidad y salida |
| --- | --- | --- |
| Mensaje para ti, texto | [queueVerifiedSelf](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L260-L294) requiere `signal_v3`, ID, tiempo, texto útil y selección propia activa. Reconoce una identidad anterior ya registrada. | [selectedChatEvent](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/selected-chat-event.mjs) usa `ladybird-personal-self-chat` con el identificador de la estrofa. Dos observadores pueden ver el mismo mensaje. |
| Chat seleccionado | [queueWatched](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/dot-forwarder.mjs#L250-L258) deriva el contenido al constructor si corresponde. Este comprueba la vigencia frente a la hora observada y la de origen. | `ladybird-selected-chat` con selección y mensaje. El resultado es `subscribed_message`. |
| Individual o grupo de la bandeja Personal | El [directorio de la variante VPS](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-whatsapp-directory.mjs) identifica la bandeja y la separa del chat propio. [Publicación](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L1067-L1078) exige selección, destino y permiso válidos. | `personal-inbox` con conversación y mensaje. El evento distingue `chat_id` de la suscripción y `conversation_id` de la conversación. |
| Conversación nueva o ingreso a grupo | [queueChatEvent](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L296-L317) comprueba tipo y fecha de inicio y marca la conversación. | `new_conversation` y `group_joined` identifican cambios de chat. No confirman la entrega de un texto. |
| Medio con publicador activo y permiso de documentos | Se omite el aviso ordinario tanto en la [ruta de referencia](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/dot-forwarder.mjs#L250-L258) como en la [bandeja VPS](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L1067-L1076). | El [publicador](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-attachment-forwarding.mjs#L524-L573) intenta emitir `whatsapp_attachment` o `whatsapp_attachment_unavailable`. |

## Orden de operaciones en la bandeja Personal

1. [El observador](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/personal.mjs#L17-L46) descarta mensajes antiguos, estados de protocolo y determinados mensajes temporales o de visualización única. Para los envíos propios exige un acuse positivo. Normaliza `ptt` y `audio` como audio y `document` como documento. La extensión de un archivo por sí sola no altera esa clasificación.
2. [collectPersonal](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/personal.mjs#L100-L154) comprueba permisos y recupera el clip de audio cuando corresponde. Ejecuta `await send(a)` contra el [socket local](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/personal.mjs#L89-L97) del puente. Ese paso acepta trabajo en la máquina. La escritura remota en Folio tiene su propia cola.
3. Tras esa aceptación ejecuta `ctx.publish(a)` para mensajes ajenos al chat propio y después `ack` sobre la observación. Un error aplaza el elemento. La función de publicación puede retornar sin encolar, por ejemplo si falta la suscripción o si el adjunto corresponde al publicador separado.
4. El chat propio queda a cargo de su ruta específica. La [cola de entrega](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L319-L379) llama a `deliverEvent`. Un `2xx` cierra esa fila local. El propio código aclara que ese resultado no confirma un turno del cliente.

## Cómo verificar un caso concreto

| Pregunta | Evidencia necesaria |
| --- | --- |
| ¿Se observó el mensaje? | Tipo, hora y perfil en el observador que corresponde. |
| ¿Se encoló el aviso correcto? | ID en `events`, alcance vigente y tipo de sobre. Para un archivo, estado del publicador. |
| ¿Lo aceptó el receptor? | Intento de entrega vinculado al ID, generación de la suscripción y resultado. |
| ¿Dot lo procesó? | Actividad o ejecución de Dot que pueda relacionarse con ese evento, incluso si una ejecución agrupa varios. |
| ¿Terminó la acción? | Para un archivo, verificar el original, su ID y referencia. Para audio, releer la transcripción en destino. |

Si falta una evidencia, dejá constancia de la última etapa comprobada. El [contrato de rutas](../contracts/eventos.md) caracteriza el código. La [persistencia](./archivos.md) y el [arranque](./hostinger.md) tienen controles independientes.
