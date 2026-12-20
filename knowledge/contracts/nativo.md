---
type: 'Task Contract'
title: 'Operaciones del navegador y del host'
description: 'Conservar los requisitos de sesión, autorización, persistencia y alcance de los efectos del navegador.'
tags: ['kdd', 'nativo', 'ladybird']
task: ladybird_native
intent: 'Conservar los requisitos de sesión, autorización, persistencia y alcance de los efectos del navegador.'
target: knowledge/architecture/navegador.md
signature: 'acción solicitada → guardas, estado compartido y resultado comprobable'
test_command: 'python -m unittest knowledge/checks/test_native.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_native.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_native.py
tests_sha256: '4016f5ba22835fbfa28ebc29dd20008f46e9c3b29ff028df0b847f7b90a3109f'
touch_only: ['knowledge/architecture/navegador.md', 'knowledge/architecture/automatizacion.md', 'knowledge/architecture/artefactos.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib', 'Node 24']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Conservar los requisitos de sesión, autorización, persistencia y alcance de los efectos del navegador. Consultá [navegador](../architecture/navegador.md) y [automatizacion](../architecture/automatizacion.md) y [artefactos](../architecture/artefactos.md).

## Interface

acción solicitada → guardas, estado compartido y resultado comprobable

## Invariants

El cambio de página no garantiza autenticación. Una acción sobre estado compartido puede afectar a más de un lector. Los permisos se revalidan sobre el perfil y el documento efectivos.

## Examples

- Un borrado de artefactos sin ID puede vaciar toda la colección.
- El flujo entrega una referencia inicial y su desenlace se consulta por separado.
- La instalación de una extensión deja pendiente su habilitación.

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_native.py`

Compara afirmaciones y rangos de código de las operaciones descritas en este contrato. Examina filtros, transporte HTTP y SSE, negociación de protocolo, uso de credenciales, migración, borrado, validación de aplicaciones y ciclo de automatizaciones. También ejecuta los casos JavaScript de aprobación de WebMCP en Node con un contexto de prueba. La interfaz nativa, el servidor del usuario y la publicación real en GitHub quedan fuera de esa ejecución. Las condiciones de exposición se cotejan también en el [contrato del catálogo](./catalogo.md).

Los enlaces al motor de descargas, la segmentación, la persistencia de cuentas y la grabación multimedia son puntos de entrada. Este contrato no reproduce esos ciclos ni ejecuta las pruebas compiladas de esas bibliotecas. Para verificar cambios en ellos usá las pruebas nativas citadas en cada nodo.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
