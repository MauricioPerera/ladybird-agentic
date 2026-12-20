---
type: 'Task Contract'
title: 'Identidad, vigencia y aprobación'
description: 'Vincular el consentimiento OAuth, la sesión humana y el despacho de una operación con sus autoridades, vencimientos y resultados.'
tags: ['kdd', 'identidad', 'aprobacion', 'ladybird']
task: ladybird_identity
intent: 'Vincular el consentimiento OAuth, la sesión humana y el despacho de una operación con sus autoridades, vencimientos y resultados.'
target: knowledge/architecture/identidad.md
signature: 'cliente OAuth → consentimiento TOTP → par de tokens y sesión humana → registro de operación → decisión y resultado'
test_command: 'python -m unittest knowledge/checks/test_identity.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_identity.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_identity.py
tests_sha256: '2dd543ff21483cd947dae9b49c23556f3d5e3f3f0c3a0233b8ac758a32e58fbe'
touch_only: ['knowledge/architecture/identidad.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib', 'Node 24']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Vincular el consentimiento OAuth, la sesión humana y el despacho de una operación con sus autoridades, vencimientos y resultados. Consultá [identidad y aprobación](../architecture/identidad.md).

## Interface

cliente OAuth → consentimiento TOTP → par de tokens y sesión humana → registro de operación → decisión y resultado

## Invariants

El alta exige una referencia aprobada vigente. OAuth consume un código por canje y un token de renovación por rotación. La sesión humana queda limitada a su origen, titular, actor y vencimiento. El registro nativo fija destinatario, perfil y generación para la operación de esa credencial. Al despachar se comprueban herramienta, argumentos y pestaña. El resultado original de la herramienta se conserva al limpiar la revisión.

## Examples

- Tras una renovación, un acceso anterior conserva su vencimiento individual. La operación preparada con ese bearer sigue ligada a su credencial original.
- Al cerrar una sesión humana se revoca su autoridad y se informa al canal activo de ese actor.
- Una notificación `native_review_ready` permite continuar con la invocación prevista. La decisión del diálogo y el resultado del RPC tienen evidencia propia.

## Do / Don't

Identificá la revisión, el servicio que selecciona el manifiesto y la unidad de cada plazo. Usá material de prueba en memoria. Mantené los datos de cuenta fuera de las pruebas y de la documentación.

## Tests

`python -m unittest knowledge/checks/test_identity.py`

Ejecuta en Node los proveedores de referencia y de Hostinger, el autenticador, los callbacks de sesión humana y el despacho nativo. Usa SQLite en memoria, un reloj de prueba y dobles locales para Express, el renderizador QR y la operación. Reutiliza los casos originales de persistencia de la sesión y de correlación por RPC. Ejecuta en Python los métodos de vinculación, despacho y validación del diálogo. Comprueba la relación entre las afirmaciones y sus citas de revisión. El middleware PKCE del SDK, el tráfico HTTP real, la aplicación de autenticación, los píxeles del diálogo y los efectos de herramientas requieren evidencia de integración separada.

## Constraints

PARAR y reportar si falta una revisión, si la fuente difiere del manifiesto o si una afirmación contradice al código. Seguí el [procedimiento de validación](../validacion.md).
