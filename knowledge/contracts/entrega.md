---
type: 'Task Contract'
title: 'Destino, archivos y recuperación'
description: 'Distinguir una suscripción registrada de su productor, el envío efectivo y la persistencia del resultado.'
tags: ['kdd', 'entrega', 'ladybird']
task: ladybird_delivery
intent: 'Distinguir una suscripción registrada de su productor, el envío efectivo y la persistencia del resultado.'
target: knowledge/architecture/dot.md
signature: 'alta → activación → encolado → recibo → verificación independiente del resultado'
test_command: 'python -m unittest knowledge/checks/test_delivery.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_delivery.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_delivery.py
tests_sha256: 'a6b41c797b46cfec849912a2a1b196e10f24314b40d022de78ad4362f39d59da'
touch_only: ['knowledge/architecture/dot.md', 'knowledge/architecture/archivos.md', 'knowledge/architecture/hostinger.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Distinguir una suscripción registrada de su productor, el envío efectivo y la persistencia del resultado. Consultá [dot](../architecture/dot.md) y [archivos](../architecture/archivos.md) y [hostinger](../architecture/hostinger.md).

## Interface

alta → activación → encolado → recibo → verificación independiente del resultado

## Invariants

La autorización para seleccionar mensajes, el permiso para documentos y el permiso para escribir en el proyecto son controles distintos. La presencia en una cola o el estado saludable del contenedor no acredita entrega.

## Examples

- Una fila cerrada con carga nula ya no espera envío.
- Un OGG de tipo documento puede conservarse sin transcripción.
- Una coincidencia con el historial requiere todavía comprobar el archivo y la referencia.

## Do / Don't

Documentá únicamente las rutas y los estados comprobados. Conservá el comportamiento de la aplicación y evitá exponer información de cuentas.

## Tests

`python -m unittest knowledge/checks/test_delivery.py`

Coteja los servicios elegidos por el manifiesto, la huella de cada fuente usada, los límites de las sesiones y el formato de alta y la revisión separada de Pioneros. Ejecuta la aceptación y deduplicación del puente en SQLite en memoria. Comprueba guardas y estados por lectura de las otras fuentes. No conecta con cuentas, servicios de transcripción ni almacenamiento remoto.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
