---
type: 'Task Contract'
title: 'Correspondencia de fuentes por servicio'
description: 'Resolver el origen de cada archivo por servicio antes de parametrizar la instalación.'
tags: ['kdd', 'servicios', 'ladybird']
task: ladybird_services
intent: 'Resolver el origen de cada archivo por servicio antes de parametrizar la instalación.'
target: knowledge/data_models/servicios.md
signature: 'sources.json[servicio][destino] → [origen, SHA-256]'
test_command: 'python -B -m unittest discover -s .kdd/tests -p test_services.py'
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: .kdd/tests/test_services.py
tests_sha256: '376e285840f671f09625759c590e8c13b453360241e1e663860c659f6c4813d6'
touch_only: ['knowledge/data_models/servicios.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Resolver el origen de cada archivo por servicio antes de parametrizar la instalación. Consultá [el nodo de referencia](../data_models/servicios.md).

## Interface

sources.json[servicio][destino] → [origen, SHA-256]

## Invariants

Cada destino remite a la ruta exacta del manifiesto y sus bytes deben coincidir con la huella declarada.

## Examples

- El reenviador usa su variante específica de `personal.mjs`.
- Una plantilla `.in` se verifica antes de sustituir datos de la instancia.

## Do / Don't

Conservar las rutas de origen. Documentar las divergencias. Evitar cambios de implementación dentro de esta tarea documental.

## Tests

`python -B -m unittest discover -s .kdd/tests -p test_services.py`

La prueba lee un archivo Git de la revisión del servicio. Excluye secretos, estado de ejecución y transformaciones externas.

## Constraints

PARAR y reportar si falta una revisión, la prueba cambia sin revisión o el comportamiento observado difiere del documentado. Seguir el [procedimiento de validación](../validacion.md).
