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
tests_sha256: '9453eaa4e0c92e14e36d72a9b796bc533022aae8026f84c68e18e2a883af6bd2'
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

La evidencia de aceptación exige perfil, ruta de captura, productor y generación, suscripción individual y generación e ID de evento. Cada hecho se compara en una revisión y ventana declaradas. La vigencia al intento se conserva separada de la vigencia al corte. Para una entrega compartida, el canal de origen y el receptor tienen identidades distintas. La suscripción, la aceptación individual, el turno de Dot y el efecto persistido se acreditan con evidencia independiente. Un turno agrupado acredita solo los IDs vinculados. Un faltante requiere evidencia de una omisión en el alcance cotejado. El silencio, el mismo contenido, una marca de tiempo o un acuse interno dejan abierta la aceptación.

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
| Dos rutas comparten origen o se renueva el productor | La generación del canal y la ruta delimitan qué hechos pueden atribuirse a cada fila. | `test_shared_channel_and_capture_route_do_not_cross` |
| Las observaciones exceden la ventana o pertenecen a otra revisión | La consulta incluye el inicio y excluye el fin. Distingue la vigencia al intento y al corte. | `test_revision_window_and_permission_at_attempt_are_independent` |
| Una etapa carece de una clave válida | Rechaza vínculos vacíos y nunca asigna una evidencia al conjunto de filas sin evento. | `test_incomplete_or_incompatible_evidence_never_supplies_a_missing_key` |
| Se renueva el receptor, rota la firma o cambia el registro mientras se verifica | Compara las generaciones, la ventana de firma anterior y el vencimiento original. | `test_original_renewal_generation_and_secret_rotation` |
| El broker vuelve a abrir la base y se revoca un destinatario | Conserva el presupuesto de intentos y borra solo los datos del destinatario revocado en las tablas ensayadas. | `test_original_attempt_budget_and_revocation_survive_reopen` |
| El canal cambia de generación con trabajo en cola | Tras reabrir la base, el trabajo anterior queda suspendido y puede caducar sin reasignarse. | `test_original_generation_change_suspends_old_queue_across_reopen` |

## Do / Don't

Usá evidencia local autorizada y alias estables. Conservá el comportamiento de Ladybird. Mantené cada conclusión dentro de la ventana, revisión y permisos de la evidencia.

## Tests

`python -m unittest knowledge/checks/test_tracking.py`

Los casos usan datos de prueba y ejercitan el constructor, el publicador de bandeja y la admisión del publicador de adjuntos extraídos por Git de la revisión fijada. Para las decisiones del observador y del broker, consultá también el [contrato de rutas](./eventos.md) y las pruebas originales de [chat elegido](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/selected-chats.test.mjs#L38), [medios](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/attachment-push-contract.test.mjs#L137) y [entrega](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/test/event-delivery.test.mjs#L330). Las pruebas del ciclo de vida ejecutan funciones o bloques originales con dependencias locales controladas y bases SQLite temporales. La reapertura verifica persistencia a través de conexiones distintas a la misma base. No se reinicia el VPS, se contacta a un cliente real ni se accede a una cuenta.

## Constraints

PARAR y reportar si falta la revisión fijada, cambia la prueba sin revisión o se contradice el código. Seguí el [procedimiento de validación](../validacion.md).
