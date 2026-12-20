---
type: 'Task Contract'
title: 'Inventario independiente de obligaciones'
description: 'Detectar el retiro de un contrato, prueba o nodo aun cuando desaparezca también del índice.'
tags: ['kdd', 'verificacion', 'ladybird']
task: ladybird_inventory
intent: 'Detectar el retiro de un contrato, prueba o nodo aun cuando desaparezca también del índice.'
target: knowledge/validacion.md
signature: 'registro revisado → contratos, tareas, alcance permitido, módulo y casos obligatorios'
test_command: 'python -m unittest knowledge/checks/test_inventory.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_inventory.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_inventory.py
tests_sha256: 'b2307754eeab80f48136f64724f6c2870a610b30c9e4aed3a976d01da9b524ab'
touch_only: ['knowledge/validacion.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Detectar el retiro de un contrato, prueba o nodo aun cuando desaparezca también del índice. Consultá [validacion](../validacion.md).

## Interface

registro revisado → contratos, tareas, alcance permitido, módulo y casos obligatorios

## Invariants

Cada obligación conserva su identificador, módulo, conjunto de pruebas, archivos objetivo y restricciones. Tanto el comando como la lista de pruebas apuntan al único módulo sellado. La sección normativa de cada contrato coincide con el texto revisado. Una huella comprueba su integridad. Para decidir si el contenido es correcto hay que cotejarlo con las pruebas y el código.

## Examples

- Eliminar un contrato junto con la entrada del índice deja incompleto el registro.
- Un módulo sustituido, vacío u omitido impide aprobar la comprobación completa.

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_inventory.py`

Se ejecuta directamente antes de descubrir contratos y también mediante el corredor oficial de KDD. Para retirar una obligación hay que revisar el registro, los casos asociados y justificar el retiro. El comprobante de ejecución permite cotejar los identificadores efectivos.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
