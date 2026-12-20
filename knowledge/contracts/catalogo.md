---
type: 'Task Contract'
title: 'Catálogo y modos MCP'
description: 'Rastrear cada esquema y cada método nativo hasta su declaración y comprobar el filtro y el despacho.'
tags: ['kdd', 'catalogo', 'ladybird']
task: ladybird_catalog
intent: 'Rastrear cada esquema y cada método nativo hasta su declaración y comprobar el filtro y el despacho.'
target: knowledge/architecture/catalogo.md
signature: 'build_tool_definitions(webmcp_only, unkernel_desktop_controls) → JsonArray'
test_command: 'python -m unittest knowledge/checks/test_catalog.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_catalog.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_catalog.py
tests_sha256: '40957a6e46ccb0cb89075632708ac69282115fbdc1445c0917864d9aabb10437'
touch_only: ['knowledge/architecture/catalogo.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Rastrear cada esquema y cada método nativo hasta su declaración y comprobar el filtro y el despacho. Consultá [catalogo](../architecture/catalogo.md).

## Interface

build_tool_definitions(webmcp_only, unkernel_desktop_controls) → JsonArray

## Invariants

Los modos general, WebMCP y WebMCP con control de huésped ofrecen respectivamente 71, 4 y 8 herramientas. El control del huésped requiere los prerrequisitos del delegado. La visibilidad se comprueba por separado del despacho.

## Examples

- `list_tabs` permanece disponible con WebMCP restringido.
- `get_guest_screen` pertenece a la sección de huésped y su enlace apunta al esquema de ese nombre.

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_catalog.py`

La prueba extrae el filtro del C++ fijado y compara nombres, grupos y ubicación de cada esquema y método. Contrasta las funciones de `HEAD` y del árbol de trabajo por separado. La prueba de los esquemas individuales verifica el nombre, la sección, el símbolo enlazado y su presencia en el despachador o en la ruta del huésped. No invoca cada herramienta ni prueba el resultado de cada argumento. Para acreditar la ejecución nativa hace falta una prueba del binario. Para los parámetros y efectos, consultá el [contrato de operaciones](./operaciones.md) y su comprobación desde el constructor nativo.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
