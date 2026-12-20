---
type: 'Architecture'
title: 'Archivos, audio y puente de Folio'
description: 'Separación de la descarga, el archivo privado, el contexto y la publicación de resultados.'
tags: ['audio', 'folio', 'adjuntos']
---

# Archivos, audio y puente de Folio

## Adjuntos y acceso temporal

El [observador de medios](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/whatsapp-attachment-events.js) informa archivos dentro de la página. El [publicador](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-attachment-forwarding.mjs) trabaja con documentos, imágenes, video, audio, notas de voz y stickers. El ciclo del reenviador separa [adquisición y entrega](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-dot-forwarder/dot-forwarder.mjs#L1234-L1235). El archivo listo se anuncia con datos de acceso temporal. Si supera el límite o sigue indisponible al alcanzar el plazo de treinta minutos, el publicador intenta informar la indisponibilidad.

El [control de acceso](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/published-attachment-access.mjs) y la [ruta HTTP](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/published-attachment-router.ts) protegen la lectura. Un enlace firmado tiene caducidad. El [archivo del navegador](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/attachment_archive.py), la [aprobación de documentos](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/dot-document-approval.ts) y la [ruta específica de PDF propio](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/dot-self-pdf-forwarder.mjs) son operaciones diferentes. Para revisar la extracción de PDF consultá el [trabajador aislado](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/unkernel-pdf/worker.py) y la [adaptación del resultado](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/pdf-tool-result.mjs).

## Recorrido del texto y del audio

1. [personal.py](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-folio-bridge/personal.py#L16-L41) valida la cuenta y los campos, deriva una identidad del chat y mensaje y utiliza inserción idempotente en la cola local. Guarda dirección, remitente y alcance. Solo admite un clip si el tipo es `audio`, hay datos y se cumplen los límites de tamaño y espacio libre.
2. [process](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/sources/ladybird-folio-bridge/personal.py#L42-L78) toma pendientes vencidos. Si hay clip, crea una entrada temporal, invoca la transcripción y limpia el temporal. Conserva el texto, elimina el clip de la cola y deja la escritura para la fase siguiente.
3. Para escribir consulta `contract`, prepara el aporte de `whatsapp-personal`, envía `propose_text` y coteja `read_text` con el cuerpo. Después de verificarlo marca la fila terminada y limpia contenido y metadatos. Un fallo agenda otro intento con un límite de espera de 900 segundos.
4. Un OGG recibido como documento sigue la ruta de documento. Para verificar una nota, comprobá primero la clasificación en el [observador](./whatsapp.md). El respaldo de los bytes por sí solo no demuestra que hubo transcripción.

## Límites entre sistemas

Este código acredita una integración directa del VPS con el destino configurado para Folio. La conducta del agente ante un aviso, la elección de Google Drive, la deduplicación en la nube y la visualización de un cuaderno pertenecen a las instalaciones y reglas respectivas. Para acreditar una copia se necesita evidencia del almacenamiento y del enlace registrado.

Pruebas existentes de [aviso de adjunto](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/test/attachment-push-contract.test.mjs), [lectura publicada](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/test/published-attachment.test.mjs), [archivo](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/test/test_archive.py) y [PDF](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/test/test_pdf_worker.py). Consultá también el [contrato de eventos](../contracts/eventos.md).
