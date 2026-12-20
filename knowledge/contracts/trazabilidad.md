---
type: 'Task Contract'
title: 'Integridad del mapa de conocimiento'
description: 'Mantener accesibles los nodos y comprobar que las referencias técnicas existen en las revisiones citadas.'
tags: ['kdd', 'trazabilidad', 'ladybird']
task: ladybird_sources
intent: 'Mantener accesibles los nodos y comprobar que las referencias técnicas existen en las revisiones citadas.'
target: knowledge/index.md
signature: 'nodo OKF → revisión Git, ruta y rango de líneas'
test_command: 'python -B -m unittest discover -s .kdd/tests -p test_sources.py'
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: .kdd/tests/test_sources.py
tests_sha256: '13823e7c95255e8922cff6c0b7291994db58d13893ec62cd5e95c41aa8799950'
touch_only: ['knowledge/index.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Mantener accesibles los nodos y comprobar que las referencias técnicas existen en las revisiones citadas. Consultá [el nodo de referencia](../index.md).

## Interface

nodo OKF → revisión Git, ruta y rango de líneas

## Invariants

El índice enlaza todos los nodos. Cada referencia de código fijada a Ladybird debe existir en su árbol.

## Examples

- Un cambio de nombre de nodo exige actualizar el índice.
- Una cita que excede el final del archivo falla la prueba.

## Do / Don't

Conservar las rutas de origen. Documentar las divergencias. Evitar cambios de implementación dentro de esta tarea documental.

## Tests

`python -B -m unittest discover -s .kdd/tests -p test_sources.py`

La existencia de una ruta no acredita su semántica. Leer el archivo antes de cambiar una afirmación.

## Constraints

PARAR y reportar si falta una revisión, la prueba cambia sin revisión o el comportamiento observado difiere del documentado. Seguir el [procedimiento de validación](../validacion.md).
