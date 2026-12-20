---
type: 'Concept'
title: 'Validación y mantenimiento de KDD'
description: 'Reproducir los controles sin iniciar servicios ni acceder a datos de usuarios.'
tags: ['kdd', 'validacion']
---

# Validación y mantenimiento de KDD

El [modo 2 de KDD](https://github.com/MauricioPerera/KDD/blob/efd4a04f24264d510b2cca09373e52e4abed0cb5/README.md#L126-L149) permite documentar un proyecto existente. Este mapa usa el validador oficial de la revisión enlazada. Las pruebas caracterizan esa implementación, incluidas sus limitaciones. El [índice](./index.md) distingue los trece contratos.

## Preparación desde la raíz

Usá Git, Python 3.11 y Node 24. En un clon de desarrollo de Ladybird que tenga el mapa, descargá una vez las revisiones que faltan. Los directorios nuevos deben estar libres. Si ya tenés esos repositorios y objetos, reutilizalos. Para otras ubicaciones, `KDD_REFERENCE` y `KDD_PIONEROS` admiten rutas absolutas a sus repositorios locales. Si cambia la ubicación del validador, ajustá también su ruta en los comandos.

```sh
git fetch --no-tags https://github.com/MauricioPerera/ladybird-agentic.git 833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb 3699b5bd7b74c94ec5b5c1fd9c7a2d2f885e1a34 e40cf58bdb1b48a66489eab264e4bd42834ebc66 352147177a652172ce835a78b4c9c0ab4ce7ab1e
git clone --no-checkout https://github.com/MauricioPerera/KDD.git ../KDD-validator
git -C ../KDD-validator checkout --detach efd4a04f24264d510b2cca09373e52e4abed0cb5
git init ../pioneros-ia
git -C ../pioneros-ia fetch --no-tags --depth=1 https://github.com/MauricioPerera/pioneros-ia.git 04e39cddc91a8561c06c5094e38ae14946e94824
```

## Controles locales

Ejecutá en orden y detenete ante el primer código distinto de cero. Para cada ejecución elegí un nombre de comprobante nuevo en los últimos dos comandos. El validador evita sobrescribir evidencia anterior.

```sh
python -B -m knowledge.checks.test_inventory --preflight all
python -B -m unittest knowledge/checks/test_inventory.py
python ../KDD-validator/scripts/validate_contracts.py knowledge/contracts
python ../KDD-validator/scripts/validate_okf.py knowledge
python ../KDD-validator/scripts/validate_test_commands.py knowledge/contracts . --oracle-receipt ../kdd-casos.json
python -B knowledge/checks/test_inventory.py --receipt ../kdd-casos.json
```

El [inventario](./contracts/verificacion.md) es una lista revisada independiente de los contratos encontrados. Revisa las páginas, la correspondencia entre tarea, prueba y alcance, las huellas y los métodos obligatorios. El ejecutor oficial `python-unittest` recibe el módulo explícito de cada contrato y rechaza archivos ausentes, omitidos o con cero casos. El último comando coteja los identificadores efectivos por contrato. La huella de método del comprobante identifica la ejecución. La aprobación del contenido de la prueba se revisa en Git y por su sello.

La comprobación ordinaria compara los objetos nativos enlazados contra `HEAD` y el contenido local de los archivos presentes. Normaliza CRLF solo al cotejar copias de trabajo. Admite un árbol disperso. No detecta en el árbol sin confirmar la ausencia de un archivo que podría estar sin materializar. El diff entre commits detecta su eliminación. Cada contrato conserva una huella independiente del texto de `Invariants` y las fichas de operaciones tienen controles de fuente y de integridad. Un cambio deliberado exige leer primero la implementación y decidir si cambió la obligación. Después de esa revisión se pueden actualizar las pruebas y sus sellos en el mismo cambio.

La comprobación local `--preflight all` exige los cinco commits de Ladybird, uno de Pioneros y el de KDD. Lee los objetos con `git cat-file` sin descargar datos. Si falta un objeto, informa el repositorio y el SHA que falta. El control prueba la disponibilidad de esos commits. Los archivos y los rangos de líneas se comprueban en el contrato de trazabilidad.

El flujo manual **KDD Ladybird** configura y comprueba Python 3.11 también en el paso inicial. Descarga explícitamente los cinco commits de Ladybird y el de Pioneros. Usa `--preflight projects` antes del inventario para comprobar esos seis objetos. A continuación la acción oficial [obtiene y verifica la revisión de KDD](https://github.com/MauricioPerera/KDD/blob/efd4a04f24264d510b2cca09373e52e4abed0cb5/.github/actions/validate-contracts/action.yml#L141-L172) en un directorio temporal y [pasa la ubicación mediante `KDD_TOOLING_ROOT`](https://github.com/MauricioPerera/KDD/blob/efd4a04f24264d510b2cca09373e52e4abed0cb5/.github/actions/validate-contracts/action.yml#L349-L355) al ejecutar los contratos. El comprobante detallado se genera con los comandos locales. El flujo se lanza a demanda. Los cambios en otras ramas no lo activan automáticamente.

Las pruebas usan objetos Git, Node y SQLite en memoria o en archivos temporales. Ejecutan partes concretas de las variantes fijadas con entradas de prueba. No arrancan el navegador, acceden a una cuenta ni envían mensajes. Para verificar una instalación se requiere evidencia separada del despliegue, el receptor y la acción del agente. Consultá [la cadena de entrega](./architecture/whatsapp.md).

## Qué comprobar según el cambio

| Cambio | Qué falla si hay deriva | Evidencia que requiere otro entorno |
| --- | --- | --- |
| [Catálogo](./contracts/catalogo.md) y [navegador](./contracts/nativo.md) | Identidad de herramientas, filtros y despacho, resultados y límites verificados en las fuentes, casos JavaScript de aprobación. | El comportamiento del binario, la UI y una sesión real en el sitio de destino. |
| [Operaciones](./contracts/operaciones.md) y [variantes](./contracts/variantes.md) | Parámetros, modos, resultados revisados, sesión, alcance y cambios de protocolo. | [Exportación desde el constructor](./architecture/operaciones.md#cómo-reproducir-el-listado) y efectos en una pestaña real. |
| [Persistencia](./contracts/persistencia.md) y [transferencias](./contracts/transferencias.md) | Separación de directorios, esquemas y migraciones, reapertura de bases, límites de descarga y grabación. | Restaurar un perfil en una máquina, transferir datos por la red y grabar medios. |
| [Identidad](./contracts/identidad.md) y [seguimiento](./contracts/seguimiento.md) | Renovación, revocación, aprobación, recibo por destinatario, generación y mensaje. | Verificar la interacción humana y el turno del cliente en un entorno desplegado. |
| [WhatsApp](./contracts/eventos.md) y [entrega](./contracts/entrega.md) | Decisiones de observadores y colas, límites y permisos, aceptación, lógica de recibos y reglas de recuperación. | La entrega a una suscripción en uso, actividad efectiva de Dot, lectura remota de Folio o copia en Drive. |
| [Servicios](./contracts/servicios.md) y [citas](./contracts/trazabilidad.md) | Digest y asignaciones por servicio, referencias inválidas y cambios de versión fuera del mapa. | Los valores instalados después de sustituir plantillas, las transformaciones externas y los perfiles activos. |

Las pruebas detectan condiciones concretas. Una afirmación nueva o una rama que el contrato no ejercita requiere revisión frente a la fuente y, si es relevante para la operación, un caso propio. No incluyas datos de usuarios en las pruebas.

## Entrar desde una rama de despliegue o del conector

El punto de entrada común está en `main` del fork `MauricioPerera/ladybird-agentic`. Si la rama operativa carece de este directorio, verificá que `origin` sea ese fork, actualizá `origin/main` y leé el índice sin cambiar de rama. Anotá la revisión candidata antes de pasar al checkout de desarrollo.

```sh
git rev-parse HEAD
git fetch --no-tags origin main:refs/remotes/origin/main
git show origin/main:knowledge/index.md
git show origin/main:knowledge/validacion.md
```

Desde el checkout de desarrollo con el índice actualizado, importá el commit candidato si falta y usá su SHA completo en lugar de `SHA_CANDIDATO`. Elegí una sola fila según el componente y la revisión del [mapa de despliegue](./architecture/hostinger.md).

| Componente | Base | Comando |
| --- | --- | --- |
| Bibliotecas, herramientas, pruebas, ejemplos y configuración de Ladybird | `833a4029` | `python -B knowledge/checks/test_sources.py --compare native SHA_CANDIDATO` |
| Conector de referencia | `d990ad9f` | `python -B knowledge/checks/test_sources.py --compare private SHA_CANDIDATO` |
| Variantes del conector | `3699b5bd` | `python -B knowledge/checks/test_sources.py --compare variants SHA_CANDIDATO` |
| Conector y herramientas de Hostinger | `e40cf58b` | `python -B knowledge/checks/test_sources.py --compare services SHA_CANDIDATO` |
| Los anteriores más la entrada Compose | `35214717` | `python -B knowledge/checks/test_sources.py --compare compose SHA_CANDIDATO` |

El comando compara objetos de Git en las rutas indicadas. Devuelve 0 si son iguales y 1 con las rutas diferentes si hay deriva. Una revisión ausente o una lectura fallida también detiene el proceso. Los cambios locales sin confirmar quedan fuera de esta comparación. La comprobación ordinaria incluye también las copias de las fuentes nativas citadas cuando están presentes en el árbol de trabajo. Compará por separado cualquier transformación de Pioneros o del proveedor que se aplique a esos objetos.

## Mantener el mapa

1. Ubicá el nodo, el contrato y las rutas efectivas. Leé el código de la revisión candidata. Cuando el comportamiento cambie, documentá su efecto y revisá los casos que deben distinguir el antes y el después.
2. Usá enlaces Markdown en línea, con ruta relativa a un nodo y ancla de título simple, o GitHub con propietario, repositorio aprobado, tipo `blob`, `tree` o `commit` y SHA completo. Para líneas de código usá `#L10` o `#L10-L20`. El control comprueba destinos y rangos. La correspondencia con símbolos se comprueba en el catálogo y en los casos que cotejan fragmentos de fuente. Revisá manualmente la semántica de las demás citas.
3. Mantené `knowledge/checks/test_inventory.py` bajo revisión independiente. Para retirar una obligación identificá qué requisito se retira y por qué. Revisá los casos relacionados, sus metas y `touch_only` antes de aprobar un cambio del registro. Un cambio coordinado de pruebas, registro y sellos requiere revisión humana del diff.
4. Tras revisar una prueba cambiada, calculá la huella con `python ../KDD-validator/scripts/validate_contracts.py --hash RUTA` y actualizá su contrato. Ejecutá todos los controles desde el principio. Un cambio funcional requiere también las pruebas propias del componente.
5. Al informar un incidente indicá revisión, etapa, resultado y límite de la evidencia. Excluí contenido privado, secretos y enlaces firmados.
