---
type: 'Task Contract'
title: 'Catálogo y modos MCP'
description: 'Rastrear cada esquema nativo hasta su declaración y comprobar el filtro de visibilidad.'
tags: ['kdd', 'catalogo', 'ladybird']
task: ladybird_catalog
intent: 'Rastrear cada esquema nativo hasta su declaración y comprobar el filtro de visibilidad.'
target: knowledge/architecture/catalogo.md
signature: 'build_tool_definitions(webmcp_only, unkernel_desktop_controls) → JsonArray'
test_command: 'python -B -m unittest discover -s .kdd/tests -p test_catalog.py'
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: .kdd/tests/test_catalog.py
tests_sha256: 'd50b26044f9c0fdd19aaa7830554f2b93f4dab7d1a8858dc5cc74a8ef790470a'
touch_only: ['knowledge/architecture/catalogo.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Rastrear cada esquema nativo hasta su declaración y comprobar el filtro de visibilidad. Consultá [el nodo de referencia](../architecture/catalogo.md).

## Interface

build_tool_definitions(webmcp_only, unkernel_desktop_controls) → JsonArray

## Invariants

Los 71 esquemas generales y los cuatro de control de huésped tienen entradas separadas. Los métodos de protocolo se enumeran aparte.

## Examples

- `list_tabs` se conserva con WebMCP restringido.
- `get_guest_screen` figura en la sección del huésped.

## Do / Don't

Conservar las rutas de origen. Documentar las divergencias. Evitar cambios de implementación dentro de esta tarea documental.

## Tests

`python -B -m unittest discover -s .kdd/tests -p test_catalog.py`

Se inspecciona el fuente C++ del árbol de trabajo. Revisar cada cambio de nombre, filtro o línea de declaración contra su revisión.

## Constraints

PARAR y reportar si falta una revisión, la prueba cambia sin revisión o el comportamiento observado difiere del documentado. Seguir el [procedimiento de validación](../validacion.md).
