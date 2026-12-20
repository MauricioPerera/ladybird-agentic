---
type: 'Task Contract'
title: 'Persistencia de sesiones y almacenes'
description: 'Documentar las condiciones verificables de persistencia y aislamiento.'
tags: ['kdd', 'ladybird', 'persistencia']
task: ladybird_persistence
intent: 'Documentar las condiciones verificables de persistencia y aislamiento.'
target: knowledge/architecture/persistencia.md
signature: 'sesión y configuración → almacén, persistencia y límites'
test_command: 'python -m unittest knowledge/checks/test_persistence.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_persistence.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_persistence.py
tests_sha256: '9b2cb541605562cec4d29925a4d8ecacbc51d10db807b975ca236d79c961536e'
touch_only: ['knowledge/architecture/persistencia.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Describir las condiciones en [persistencia](../architecture/persistencia.md) con fuentes fijadas.

## Interface

Una sesión y su configuración determinan la selección del almacén. El resultado no garantiza autenticación remota ni restauración de pestañas.

## Invariants

Separar perfil principal, contenedor ordinario, efímero y sesión privada. Distinguir IndexedDB, cookies y estado de pestañas. Documentar limpieza, fallos y límites de evidencia.

## Examples

- Una ejecución headless usa IndexedDB en memoria en el perfil principal.
- Un contenedor ordinario solo conecta IndexedDB persistente cuando se permite persistir sesiones y se abre la base.

## Do / Don't

Conservar las citas de la revisión y evitar afirmaciones sobre una cuenta o instalación particular.

## Tests

`python -m unittest knowledge/checks/test_persistence.py`

El control extrae SQL de Git y lo ejecuta en SQLite en memoria y archivos temporales. Comprueba reapertura, rollback, selección temporal, borrado por clave, migraciones y expiración de cookies. Verifica citas y pruebas nativas sin ejecutar el navegador.

## Constraints

PARAR y reportar si faltan las fuentes o aparece contradicción. Seguir [validación](../validacion.md).
