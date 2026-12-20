---
type: 'Concept'
title: 'Validación y mantenimiento de KDD'
description: 'Reproducir los controles sin iniciar servicios o acceder a datos de usuarios.'
tags: ['kdd', 'validacion']
---

# Validación y mantenimiento de KDD

Se usa el [modo 2 de KDD](https://github.com/MauricioPerera/KDD/blob/efd4a04f24264d510b2cca09373e52e4abed0cb5/README.md#L126-L149) para proyectos existentes. El validador es externo al navegador. El flujo manual de GitHub Actions **KDD Ladybird** usa la acción oficial de esa revisión. Los controles de integración de Ladybird conservan su propia configuración.

## Preparación desde la raíz

Se requieren Git y Python 3.11. Si el clon ya tiene los objetos indicados en [Hostinger](./architecture/hostinger.md) y un checkout de KDD en la revisión indicada, se puede pasar directamente a los controles. Para un clon nuevo ejecutá una vez estas instrucciones en una carpeta donde `../KDD-validator` esté libre.

```sh
git fetch --no-tags https://github.com/MauricioPerera/ladybird-agentic.git 833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc 352147177a652172ce835a78b4c9c0ab4ce7ab1e
git clone --no-checkout https://github.com/MauricioPerera/KDD.git ../KDD-validator
git -C ../KDD-validator checkout --detach efd4a04f24264d510b2cca09373e52e4abed0cb5
```

## Controles locales

```sh
python ../KDD-validator/scripts/validate_contracts.py knowledge/contracts
python ../KDD-validator/scripts/validate_okf.py knowledge
python ../KDD-validator/scripts/validate_test_commands.py knowledge/contracts .
```

El último comando ejecuta las pruebas selladas de cada contrato. Para ver el detalle de los casos se puede ejecutar `python -B -m unittest discover -s .kdd/tests -v`. Las pruebas leen fuentes y objetos de Git. No inician servicios, abren perfiles ni envían mensajes.

## Cuando cambia una implementación

1. Ubicá el nodo desde el [índice](./index.md) y leé el contrato y la fuente del componente correspondiente. Confirmá qué revisión se usa y si hay modificaciones externas.
2. Contrastá la lógica anterior con la nueva, actualizá los enlaces fijados y documentá las diferencias. Conservá el historial en Git. Si cambió una prueba, revisá su motivo y calculá la huella con `python ../KDD-validator/scripts/validate_contracts.py --hash RUTA`. Registrar la huella sin revisar el cambio invalida el propósito del sello.
3. Ejecutá los tres controles. Para cambios funcionales usá además las pruebas nativas de cada componente. Un informe de estructura válido no prueba el estado de un VPS ni la recepción de un evento real.
4. Para reportar un incidente indicá revisión, etapa, resultado y límites de la evidencia. Omití mensajes, datos personales, secretos, enlaces firmados y contenido del perfil.
