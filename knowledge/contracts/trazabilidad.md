---
type: 'Task Contract'
title: 'Integridad del mapa de conocimiento'
description: 'Comprobar los destinos locales y la existencia de las revisiones, rutas y rangos técnicos citados.'
tags: ['kdd', 'trazabilidad', 'ladybird']
task: ladybird_sources
intent: 'Comprobar los destinos locales y la existencia de las revisiones, rutas y rangos técnicos citados.'
target: knowledge/index.md
signature: 'nodo OKF → documento local o revisión Git, ruta y rango de líneas'
test_command: 'python -m unittest knowledge/checks/test_sources.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_sources.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_sources.py
tests_sha256: '23c95bb64449c1c0c26a137db74885c1238dbd3cec89102316ce44ef44eed344'
touch_only: ['knowledge/index.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Comprobar los destinos locales y la existencia de las revisiones, rutas y rangos técnicos citados. Consultá [index](../index.md).

## Interface

nodo OKF → documento local o revisión Git, ruta y rango de líneas

## Invariants

El índice enlaza cada nodo. Los enlaces técnicos usan SHA completos aprobados de Ladybird Agentic, Pioneros o KDD. Toda referencia se clasifica antes de aceptar su forma. Los archivos nativos citados de la revisión base, salvo Markdown y reStructuredText, se comparan con el commit candidato y con sus copias locales presentes. Una diferencia exige revisión explícita.

## Examples

- Mover un nodo obliga a cambiar el índice.
- Una cita a una rama móvil, un commit desconocido o una línea fuera del archivo falla.

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_sources.py`

El control lee los objetos Git sin red. Los símbolos del catálogo y las condiciones operativas tienen comprobaciones específicas en los demás contratos. Un destino válido por sí solo no acredita la conclusión de un párrafo.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
