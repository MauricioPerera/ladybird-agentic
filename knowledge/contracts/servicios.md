---
type: 'Task Contract'
title: 'Correspondencia de fuentes por servicio'
description: 'Resolver el origen de cada archivo por servicio antes de parametrizar la instalación.'
tags: ['kdd', 'servicios', 'ladybird']
task: ladybird_services
intent: 'Resolver el origen de cada archivo por servicio antes de parametrizar la instalación.'
target: knowledge/data_models/servicios.md
signature: 'sources.json → servicio, destino, origen y SHA-256'
test_command: 'python -m unittest knowledge/checks/test_services.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_services.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_services.py
tests_sha256: 'a535bcaf5d82b8da93c658b1dd0fd770964302cde06dc3363706083f93876736'
touch_only: ['knowledge/data_models/servicios.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Resolver el origen de cada archivo por servicio antes de parametrizar la instalación. Consultá [servicios](../data_models/servicios.md).

## Interface

sources.json → servicio, destino, origen y SHA-256

## Invariants

Cada uno de los cinco títulos aparece una vez. Cada asignación de destino a fuente debe estar dentro de su servicio y los bytes deben tener la huella declarada.

## Examples

- El reenviador usa su variante específica de `personal.mjs`.
- Una plantilla `.in` se verifica antes de sustituir datos de la instancia.

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_services.py`

Compara las 269 asignaciones por sección con el manifiesto y verifica el contenido mediante un archivo Git en memoria. El resultado excluye secretos y sustituciones de instancia.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
