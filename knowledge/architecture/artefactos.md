---
type: 'Architecture'
title: 'Descargas, artefactos y ejecución aislada'
description: 'Persistencia de descargas, transporte de resultados, grabación y verificaciones de entrega.'
tags: ['artefactos', 'unkernel', 'multimedia']
---

# Descargas, artefactos y ejecución aislada

## Recorrido de un archivo

[FileDownloader](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/FileDownloader.cpp) y [DownloadStore](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/DownloadStore.cpp) separan la transferencia y su registro. [DownloadSegmentation](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/DownloadSegmentation.cpp) contiene la lógica de segmentación. El cliente puede esperar una descarga, consultar su estado y capturarla al terminar. Hay pruebas del [almacenamiento](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestDownloadStore.cpp) y la [segmentación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestDownloadSegmentation.cpp).

El [catálogo](./catalogo.md) también permite producir artefactos de pestaña desde texto, Markdown, una herramienta de página o una captura. La referencia permite pasarlos entre operaciones. El [cliente del bus](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tools/ArtifactBus/client.mjs) comprueba identidad, huella y sensibilidad. El [contrato de transporte](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tools/ArtifactBus/README.md) fija hasta 8 MiB por artefacto montado y 3 MiB para una salida publicada por el entorno aislado. Consultá [linaje](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tools/ArtifactBus/lineage.mjs) para relacionar entradas y resultados.

[Unkernel](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tools/UnkernelSandboxMCP/README.md) y [Win32](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tools/Win32SandboxMCP/README.md) tienen sus propios adaptadores, aprovisionamiento y ciclo de ejecución. `open_artifact_preview` permite inspeccionar el resultado. El ciclo de vida del artefacto local es independiente del [respaldo de adjuntos](./archivos.md).

## Medios y plataformas

La [arquitectura multimedia](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/MediaPipelineDesign.md) describe el procesamiento de medios. [TabRecorder](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/UI/Qt/TabRecorder.cpp) implementa la grabación de pestaña y [TestTabRecorder](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/UI/Qt/TestTabRecorder.cpp) recoge los casos de prueba. Para soporte de plataforma consultá [capacidades del fork](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/Capabilities.es.md), [Android](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/AndroidApps.md), [JSPI experimental](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/ExperimentalWasmJspi.es.md) y [WebDriver](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/WebDriver.md).

## Antes de integrar

[Local Actions](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tools/LocalActions/README.md) lee el [manifiesto del repositorio](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/.ladybird/workflows.json). La verificación del manifiesto usa el archivo del commit y el entorno aislado. La conciliación procesa datos de prueba en perfiles temporales. Cada veredicto corresponde a un SHA. La publicación de resultados se hace desde el mismo entorno que ejecutó las pruebas.

La [guía de compilación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/BuildInstructionsLadybird.md), las [pruebas del motor](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/Testing.md) y el [empaquetado de Linux](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/.github/workflows/fork-linux-build.yml) cubren otros niveles. Los contratos KDD de esta adopción validan trazabilidad y estructura. Las pruebas funcionales conservan sus propias condiciones de ejecución.
