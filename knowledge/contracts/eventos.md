---
type: 'Task Contract'
title: 'Rutas de evento y prueba de entrega'
description: 'Conservar la distinción entre observación, publicación, aceptación y turno del agente.'
tags: ['kdd', 'eventos', 'ladybird']
task: ladybird_routes
intent: 'Conservar la distinción entre observación, publicación, aceptación y turno del agente.'
target: knowledge/architecture/whatsapp.md
signature: 'observación → selección → sobre o publicador de medios → receptor'
test_command: 'python -m unittest knowledge/checks/test_routes.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_routes.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_routes.py
tests_sha256: 'ce98332562da8771a2d1628f42f80d7411b66e866060bbcdc648eb294296b588'
touch_only: ['knowledge/architecture/whatsapp.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib', 'Node 24']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Conservar la distinción entre observación, publicación, aceptación y turno del agente. Consultá [whatsapp](../architecture/whatsapp.md).

## Interface

observación → selección → sobre o publicador de medios → receptor

## Invariants

La aceptación local precede a la publicación de la bandeja. La ruta de medios exige su propia selección. Un 2xx interno puede corresponder a un rechazo definitivo. Para acreditar aceptación hace falta el recibo de esa suscripción, generación y evento o su callback correlacionado. Un turno y sus efectos requieren evidencia del cliente.

El [cotejo por mensaje](./seguimiento.md) conserva por separado las evidencias de origen, recepción, ejecución y efecto.

## Examples

- Una selección inactiva impide que se encole el mensaje del chat.
- Un adjunto saliente puede quedar sin aviso aunque se permitan documentos.

| Caso | Condición | Resultado observado en prueba local | Caso de prueba |
| --- | --- | --- | --- |
| Identidad propia | Señal y colección con el mismo `stanzaId` en Personal | Mismo ID `wa_` | `test_selected_identity_and_cutoffs` |
| Selección inactiva | El directorio dejó de ofrecer el chat | Cero mensajes encolados | `test_selected_identity_and_cutoffs` |
| Observación anticipada | Milisegundo anterior a `watch.since` o segundo anterior a su piso | El constructor devuelve vacío | `test_selected_identity_and_cutoffs` |
| Foto saliente | Solo otro chat elegido, publicador activo, permiso de documentos y acuse positivo | Cero avisos de mensaje y de adjunto | `test_attachment_selection_and_ack` |
| Foto en dos selecciones | Bandeja y chat activos, dirección saliente y acuse positivo | Prevalece el ID de bandeja | `test_attachment_selection_and_ack` |
| Foto sin acuse | Bandeja activa y saliente con `ack = 0` | El observador no ofrece el adjunto | `test_attachment_selection_and_ack` |
| Rechazo del socket | El envío local falla | Se aplaza sin publicar ni confirmar | `test_bridge_order_and_permission_boundary` |
| Umbral de autorización | Selección y arranque anteriores al permiso, segundos −1, 0 y +1 | Puente admite los tres, publicación admite 0 y +1 | `test_bridge_order_and_permission_boundary` |
| Archivo OGG | Modelo con tipo `document` | Permanece como documento | `test_inbox_models` |
| Destinatario ajeno | Otro chat o filtro sin autorización | Sin recibo del destinatario | `test_recipient_and_receipts` |
| Sobre excesivo | Los metadatos solos exceden el límite | No cabe el sobre. Si alcanza al broker, queda terminal sin recibo | `test_recipient_and_receipts` |
| Callback | Aceptación 202, repetición y cambio de generación | Un recibo por suscripción, generación y evento aceptado | `test_recipient_and_receipts` |

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_routes.py`

Ejecuta funciones y bloques de las variantes seleccionadas por el manifiesto, con entradas locales y dependencias de prueba en memoria. También contrasta altas, lecturas repetidas y descartes bajo ráfaga. Para el puente invoca los manejadores aislados con credenciales de proceso ficticias, un flujo HTTP en memoria y SQLite en memoria. Los casos no establecen la actividad de una cuenta. Compará también las pruebas propias de Ladybird sobre [observación](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/selected-chats.test.mjs#L38), [adjuntos de chats elegidos](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/attachment-push-contract.test.mjs#L137), [enrutamiento por cliente](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/event-routing.test.mjs#L49) y [baja de receptor](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/event-delivery.test.mjs#L330). Esas suites de integración se consultan como referencia, su ejecución es independiente.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
