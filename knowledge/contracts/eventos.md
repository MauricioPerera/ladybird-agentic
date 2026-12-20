---
type: 'Task Contract'
title: 'Rutas de evento y prueba de entrega'
description: 'Conservar la distinción entre observación, publicación, aceptación y turno del agente.'
tags: ['kdd', 'eventos', 'ladybird']
task: ladybird_routes
intent: 'Conservar la distinción entre observación, publicación, aceptación y turno del agente.'
target: knowledge/architecture/whatsapp.md
signature: 'observación → selección → sobre o publicador de medios → receptor'
test_command: 'python -B -m unittest discover -s .kdd/tests -p test_routes.py'
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: .kdd/tests/test_routes.py
tests_sha256: 'ca16d54e59f0a1bc991e5444cf7dfc24963b4d11713290ddeaeddf3ffb992b81'
touch_only: ['knowledge/architecture/whatsapp.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Conservar la distinción entre observación, publicación, aceptación y turno del agente. Consultá [el nodo de referencia](../architecture/whatsapp.md).

## Interface

observación → selección → sobre o publicador de medios → receptor

## Invariants

El chat propio y la bandeja conservan ámbitos distintos. La aceptación del puente local precede a la publicación general. La respuesta del receptor tiene un alcance de prueba limitado.

## Examples

- Un texto del chat propio comparte identidad entre observadores compatibles.
- Con permiso de documentos y publicador activo, un medio sale por el aviso de adjunto.

## Do / Don't

Conservar las rutas de origen. Documentar las divergencias. Evitar cambios de implementación dentro de esta tarea documental.

## Tests

`python -B -m unittest discover -s .kdd/tests -p test_routes.py`

Se comparan guardas y orden de llamadas de las revisiones de referencia y Hostinger. Para acreditar un turno real se necesita evidencia del cliente.

## Constraints

PARAR y reportar si falta una revisión, la prueba cambia sin revisión o el comportamiento observado difiere del documentado. Seguir el [procedimiento de validación](../validacion.md).
