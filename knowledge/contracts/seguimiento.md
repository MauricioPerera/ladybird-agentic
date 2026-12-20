---
type: 'Task Contract'
title: 'Seguimiento por mensaje de WhatsApp hasta Dot'
description: 'Cotejar evidencia por origen, evento, destinatario vigente y efecto verificado.'
tags: ['kdd', 'whatsapp', 'dot', 'eventos']
task: ladybird_tracking
intent: 'Cotejar evidencia por origen, evento, destinatario vigente y efecto verificado.'
target: knowledge/architecture/seguimiento.md
signature: 'origen → evento y receptor individual → aceptación, turno y efecto'
test_command: 'python -m unittest knowledge/checks/test_tracking.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_tracking.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_tracking.py
tests_sha256: 'f254a71f5646193b80fd5531cf5e93067d0fdea4f332f79c8f9c7934df62e56b'
touch_only: ['knowledge/architecture/seguimiento.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib', 'Node 24']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Cotejar cada mensaje de origen con su evento, el receptor individual vigente y el efecto observado. Consultá [seguimiento](../architecture/seguimiento.md).

## Interface

origen → evento y receptor individual → aceptación, turno y efecto

`reconcile` cruza evidencia desidentificada en memoria. Devuelve una fila por expectativa, incluso cuando faltan el ID de evento o la prueba de una etapa.

## Invariants

La evidencia de aceptación exige el perfil autorizado, la suscripción individual, su generación y el ID de evento. Para una entrega compartida, el canal de origen y el receptor tienen identidades distintas. La suscripción, la aceptación individual, el turno de Dot y el efecto persistido se acreditan con evidencia independiente. Un turno agrupado acredita solo los IDs vinculados. Un faltante requiere evidencia de una omisión en el alcance cotejado. El silencio, el mismo contenido, una marca de tiempo o un acuse interno dejan abierta la aceptación.

## Examples

- Para un turno que identifica dos avisos, cotejá cada evento con su propio destinatario y generación.
- Para un adjunto cuyo aviso dice que el archivo no está disponible, registrá la aceptación del aviso y dejá el respaldo sin acreditar.

| Condición comprobada | Resultado del cotejo | Caso de prueba |
| --- | --- | --- |
| El cliente vincula dos IDs y omite un tercero | Los primeros comparten turno. El tercero conserva su estado sin turno acreditado. | `test_grouped_turn_and_effects_are_per_event` |
| La evidencia comparte parte de la clave | Los cambios de perfil, destinatario, generación o evento dejan la entrega sin prueba. | `test_wrong_profile_recipient_generation_and_event_do_not_join` |
| Hay un alta, un acuse interno o un cierre ambiguo | El alta queda separada y no basta para acreditar aceptación. Una omisión probada sí identifica un faltante elegible. | `test_registration_local_ack_stops_and_proved_omissions` |
| El puente encuentra su texto por ID | La escritura de Folio queda acreditada por separado. | `test_scope_and_bridge_read_are_independent` |
| El receptor acepta un aviso de adjunto no disponible | El aviso figura aceptado y el archivo sigue sin acreditarse. | `test_unavailable_attachment_and_client_turn_do_not_prove_other_stages` |
| Se repite la prueba y se reenvía el mismo archivo en otro mensaje | La primera aceptación sigue siendo una y el segundo mensaje requiere su propia evidencia. | `test_retries_duplicates_and_a_new_message_with_the_same_file` |
| Las dos rutas de texto propio reconocen el mismo `stanzaId` | El código original genera un ID compartido. La bandeja y el chat seleccionado generan sus propias identidades. | `test_original_event_identifiers` |
| Se ofrece dos veces el mismo adjunto a una selección y una vez a otra | El código original conserva un trabajo por selección elegible y modelo. | `test_original_attachment_keeps_one_job_per_selection_and_model` |

## Do / Don't

Usá evidencia local autorizada y alias estables. Conservá el comportamiento de Ladybird. Mantené cada conclusión dentro de la ventana, revisión y permisos de la evidencia.

## Tests

`python -m unittest knowledge/checks/test_tracking.py`

Los casos usan datos de prueba y ejercitan el constructor, el publicador de bandeja y la admisión del publicador de adjuntos extraídos por Git de la revisión fijada. Para las decisiones del observador y del broker, consultá también el [contrato de rutas](./eventos.md) y las pruebas originales de [chat elegido](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/selected-chats.test.mjs#L38), [medios](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/attachment-push-contract.test.mjs#L137) y [entrega](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/event-delivery.test.mjs#L330). La ejecución local no inicia servicios ni requiere acceso a una cuenta.

## Constraints

PARAR y reportar si falta la revisión fijada, cambia la prueba sin revisión o se contradice el código. Seguí el [procedimiento de validación](../validacion.md).
