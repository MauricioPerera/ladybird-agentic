---
type: 'Task Contract'
title: 'Variantes del protocolo MCP nativo'
description: 'Mantener las diferencias de protocolo, permisos y superficies humanas entre las revisiones fijadas.'
tags: ['kdd', 'mcp', 'variantes']
task: ladybird_variants
intent: 'Mantener las diferencias de protocolo, permisos y superficies humanas entre las revisiones fijadas.'
target: knowledge/architecture/variantes.md
signature: 'revisión, ruta y rol → despacho, permisos y respuesta verificable'
test_command: 'python -m unittest knowledge/checks/test_variants.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_variants.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_variants.py
tests_sha256: 'af7613217b687a9c22152128421dc76843dfad85bcb51529e4616e71af7504fc'
touch_only: ['knowledge/architecture/variantes.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Describir el alcance de la base nativa y de cada variante con el [mapa de protocolo](../architecture/variantes.md).

## Interface

La revisión de fuente, la ruta HTTP, el rol y la política vigente determinan el despacho, la entrega de recursos y la forma de la respuesta.

## Invariants

Hay 12 métodos JSON-RPC en la base y 14 en las variantes. El aviso privado de permisos requiere servicio sin correlación. El despacho correlacionado tiene autoridad de agente. Las suscripciones de un consumidor se cierran con su conexión. El cierre global rota el ID y termina todos los canales. La autorización humana verifica la revisión nativa y el fotograma vigente antes de aceptar una entrada.

## Examples

- La notificación privada de permisos omite `id` y devuelve 202 con `{}` tras invocar la revalidación. Con `id` nulo devuelve 400 con `-32600`.
- Una aprobación conserva su alcance mientras coincidan los permisos, el canal y el documento. Al perder el canal se cancela la autorización que le pertenece.
- El objeto Compose fija la revisión de servicios y el arranque selecciona el paquete nativo por separado.

## Do / Don't

Usá el C++ de la revisión para respaldar cada afirmación de protocolo. Identificá el paquete y el proceso efectivo al documentar una instalación. Conservá los límites de autorización y excluí datos de las cuentas.

## Tests

`python -m unittest knowledge/checks/test_variants.py`

El control coteja los objetos Git de las cinco revisiones, compara los esquemas visibles y extrae métodos, guardas, errores, permisos y estado de las conexiones. Comprueba la receta de arranque y las aserciones de los casos originales citados en el nodo. La ejecución se limita a Git y Python local. La validación de los binarios, los sockets, la interfaz Qt y una instalación efectiva corresponde a las pruebas nativas y de despliegue.

## Constraints

PARAR y reportar si faltan objetos Git o una afirmación contradice la fuente. Seguí el [procedimiento de validación](../validacion.md).
