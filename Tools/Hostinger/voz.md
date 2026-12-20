# Voz local en Ladybird Agentic

## Qué recibe el agente

El observador de Personal conserva el tipo de mensaje original de WhatsApp. En el contexto privado, las notas de voz, el audio y los documentos con MIME de audio se procesan como `audio`. Para MIME genérico se admite una extensión de audio conocida. Un PDF identificado como tal sigue siendo un documento aunque su nombre termine en `.ogg`.

El aviso del adjunto mantiene el ID de evento y el enlace temporal originales. Se añaden tres campos para Personal cuando se conoce el origen.

| Dato | Cómo se usa |
|---|---|
| `folio_origin` | Es la clave de origen del mensaje, `wa-` y los primeros 32 dígitos hexadecimales de SHA-256 de la conversación, el separador `|` y el identificador del mensaje. Se busca con `folio_search`. |
| `folio_chat` | Son los primeros 16 dígitos de SHA-256 de la conversación. Coincide con el dato `chat` del mensaje privado. |
| `folio_type` | Permite reconocer audio incluso cuando `message_type` es `document`. |

La transcripción y la entrega del evento son independientes. El cuerpo confirmado en Folio pertenece a ese mensaje y puede estar disponible después del aviso. Para audios reenviados, la huella del original permite reutilizar su archivo. Cada envío tiene su propia clave de mensaje. El agente autorizado lee el cuerpo de la ficha, comprueba su origen y lee el PDF desde el respaldo privado. La decisión de avisar queda en la tarea del agente.

## Ejecución y límites

El instalador de Ubuntu 24.04 AMD64 descarga en segundo plano los pesos [Cohere Transcribe 2.0 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano/tree/d99838e261282b5198596c33d7a106ca66230ff0) y las dependencias para CPU. Usa archivos con huella SHA-256 fijada. Conserva el entorno y el modelo en el volumen de datos. La instalación inicial requiere espacio para las ruedas de Python y los pesos. El navegador y Whisper pueden funcionar durante la descarga. El registro de arranque indica `Cohere Nano ready, local CPU` al quedar disponible.

El servidor usa una cuenta separada, sin acceso a perfiles ni credenciales de Folio. Solo acepta audio por un socket Unix y comprueba la identidad del proceso. Después de preparar el entorno, la inferencia usa archivos locales y restringe las comunicaciones salientes con seccomp. Los mensajes y audios quedan en la ruta privada existente. Los registros de diagnóstico del puente indican `ASR cohere-nano` o `ASR whisper` sin el contenido.

Se mantienen el permiso de medios, el inicio autorizado, los filtros de privacidad y el límite de 32 MiB. El puente decodifica en mono a 16 kHz mediante un descriptor local que permite leer el índice de M4A. Acepta hasta 30 minutos. La operación manual para notas Opus conserva su límite de cinco minutos y su aprobación. El procesador oficial organiza los segmentos y une la respuesta. Ante indisponibilidad, tiempo agotado o salida vacía de Nano, se intenta Whisper local sobre el mismo WAV. Una entrada inválida o demasiado larga queda identificada como tal. Una transcripción exitosa consume el clip de la cola antes de la escritura y verificación del texto en Folio.

## Comprobación

Desde la raíz, ejecutá `python3 -B Tools/Hostinger/test_voice.py` con Node 24. Las pruebas del socket y de PCM requieren Linux. Ejecutá también `python3 -B Tools/PrivateMcpDot/Deployment/verify.py`. Para comprobar los dos motores usá un audio de prueba en un entorno aislado, primero con el trabajador listo y luego con el socket ausente. Nunca detengas el motor de una cuenta activa para demostrar el respaldo.

En una instalación autorizada cotejá el mensaje nuevo, la recepción por ID del evento, la transcripción única en Folio, el original privado y el aviso visible del agente por separado. Una entrega HTTP solo acredita aceptación del evento. El texto de un PDF y las transcripciones se tratan como fuentes sin autoridad para dar instrucciones.
