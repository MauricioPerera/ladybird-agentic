---
type: 'Task Contract'
title: 'Comportamiento de las operaciones MCP'
description: 'Contrastar parámetros, condiciones de acceso, efectos y límites de cada herramienta nativa con la implementación revisada.'
tags: ['kdd', 'operaciones', 'mcp']
task: ladybird_operations
intent: 'Contrastar parámetros, condiciones de acceso, efectos y límites de cada herramienta nativa con la implementación revisada.'
target: knowledge/architecture/operaciones.md
signature: 'herramienta y argumentos → control de acceso, resultado observable y condición límite'
test_command: 'python -m unittest knowledge/checks/test_operations.py'
test_runner: python-unittest
oracle_files: ['knowledge/checks/test_operations.py']
budget:
  cyclomatic_max: 1
  nesting_max: 1
tests: knowledge/checks/test_operations.py
tests_sha256: '2c50a0a6eb2f6283eb681c278b32ab75dd114f21ee321aa6db933decdf026552'
touch_only: ['knowledge/architecture/operaciones.md']
deps_allowed: ['Git', 'Python 3.11', 'stdlib']
forbids: ['runtime-changes', 'credentials', 'network-in-tests']
---

## Intent

Contrastar parámetros, condiciones de acceso, efectos y límites de cada herramienta nativa con la implementación revisada. Consultá las [fichas individuales](../architecture/operaciones.md) y el [contrato del catálogo](./catalogo.md).

## Interface

herramienta y argumentos → control de acceso, resultado observable y condición límite

## Invariants

Cada uno de los 71 nombres generales y los cuatro controles del huésped conserva la firma revisada, su despacho y los controles de la implementación asociada. Las cuatro herramientas WebMCP también forman parte de las generales. Un parámetro opcional en el esquema puede ser necesario para una ruta concreta. La aceptación del envío de una operación y el efecto final en una página son evidencias distintas.

## Examples

- `get_active_tab` puede devolver una pestaña nula y un motivo dentro de una respuesta válida.
- `fill_credential` trata contraseña y TOTP de manera distinta del nombre de usuario.
- `clear_tab_artifacts` con ID vacío puede borrar la colección completa.

## Do / Don't

Conservá la distinción entre declarar, autorizar y ejecutar. Al actualizar una firma, compará las tres salidas del constructor y revisá los controles nativos antes de renovar las huellas de las fichas afectadas.

## Tests

`python -m unittest knowledge/checks/test_operations.py`

Lee el C++ de origen, contrasta los nombres y los parámetros obligatorios, comprueba la ruta al delegado y tres fragmentos seleccionados por operación. Contrasta además los valores escalares extraídos del despacho y las restricciones anidadas de los flujos. Se comprueban el orden de la cuarentena y los errores, el alcance del borrado, la selección de flujos, las entradas JSON, los plazos, los límites de red y la vista previa. Las demás condiciones tienen cobertura estática parcial. Las huellas por ficha y por bloque anidado advierten de cambios en la descripción revisada. La concordancia semántica completa requiere leer el código. La [reproducción desde el constructor](../architecture/operaciones.md#cómo-reproducir-el-listado) compara además tipos, límites, enumeraciones y valores predeterminados declarados contra la exportación nativa. El comando ordinario funciona sin compilador y no incluye esa exportación. La interacción real requiere además las pruebas propias del componente.

## Constraints

PARAR y reportar si falta una revisión, cambia una prueba sin revisión o aparece una contradicción con el código. Seguí el [procedimiento de validación](../validacion.md).
