---
type: 'Task Contract'
title: 'Transferencias y grabación nativas'
description: 'Documentar descargas, reanudación, segmentación y grabación de pestaña.'
tags: ['kdd', 'ladybird', 'transferencias']
task: ladybird_transfers
intent: 'Documentar los estados, límites y fallos de las transferencias y de la grabación nativa.'
target: knowledge/architecture/transferencias.md
signature: 'descarga o grabación solicitada → condiciones, estado y efectos verificables'
test_command: 'python -m unittest knowledge/checks/test_transfers.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_transfers.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_transfers.py
tests_sha256: 'dd1c558a26c9f9f1f4918224cc05c5438ac9b83e71d434caa4a3ff6286aa093a'
touch_only: ['knowledge/architecture/transferencias.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Documentar la revisión nativa fijada en [transferencias](../architecture/transferencias.md), sin modificar el producto.

## Interface

Una descarga o grabación solicitada tiene condiciones, estado y efectos verificables. La restauración de un registro no acredita que la transferencia termine.

## Invariants

Distinguir temporal y destino, cancelación y fallo, validador y segmentación, restauración pausada y reanudación, y grabación de pestaña frente a descarga. Citar código y pruebas nativas fijadas. Indicar límites de plataforma y de cobertura.

## Examples

- Un temporal restaurado válido queda pausado y retrocede hasta 1 MiB por segmento al reanudar desde disco.
- La grabación nativa de pestaña solo inicia en Windows. La configuración predeterminada divide en lotes de 300 segundos.

## Do / Don't

No prometer ejecución extremo a extremo ni comportamiento de una instalación concreta. No alterar la lógica nativa, credenciales ni fuentes remotas.

## Tests

`python -m unittest knowledge/checks/test_transfers.py`

La prueba inspecciona objetos Git fijados y ejecuta las migraciones originales en SQLite temporal con reapertura y borrado. Comprueba límites, casos nativos citados y rangos de enlaces. No ejecuta navegador, red, grabación ni pruebas nativas compiladas.

## Constraints

PARAR y reportar si faltan fuentes o hay contradicción. Seguir [validación](../validacion.md).
