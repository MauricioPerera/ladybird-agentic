---
type: 'Architecture'
title: 'Navegador y control del agente'
description: 'Procesos, ciclo de una llamada, aislamiento de perfiles y decisiones de seguridad.'
tags: ['mcp', 'seguridad', 'navegador']
---

# Navegador y control del agente

## Desde el arranque hasta la página

[Application.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp) procesa la configuración y decide si arranca MCP. La [arquitectura de procesos](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/ProcessArchitecture.md) separa interfaz, vista del contenido, peticiones y servicios especializados. El proceso de interfaz coordina pestañas y políticas. [WebContentClient](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/WebContentClient.cpp) enlaza el navegador con el proceso de contenido. [Del documento a la pintura](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/LibWebFromLoadingToPainting.md) detalla la carga, el árbol de estilo, el diseño y el pintado. Para tareas y eventos consultá el [bucle de eventos](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Documentation/EventLoop.md).

1. [MCPServer](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp) recibe HTTP local. Autenticación, host, origen y sesión delimitan el transporte. `initialize` negocia las capacidades. El [catálogo](./catalogo.md) fija los esquemas disponibles.
2. [tools/call](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPServer.cpp#L2139-L2164) valida los parámetros iniciales. El despachador elige la herramienta y delega mediante [MCPDelegate](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/MCPDelegate.h). La aplicación comprueba la vista y los permisos que siguen vigentes.
3. Una lectura puede producir referencias de elementos, texto, píxeles o un artefacto. Las referencias del documento anterior pueden perder validez al navegar. Una mutación puede requerir aprobación. [El control de salida](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L5812-L5859) vuelve a comprobar el origen tras la decisión humana.
4. El resultado vuelve a la sesión. Las suscripciones SSE permiten avisos asíncronos. Para clientes remotos seguí la [capa de Dot](./dot.md).

## Dónde se aplica cada restricción

| Frontera | Código | Qué verificar |
| --- | --- | --- |
| Perfil y pestaña | [ContainerStore](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/ContainerStore.cpp) y [ViewImplementation](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/ViewImplementation.cpp) | Contenedor efectivo, persistencia, migración y techo de permisos de la vista. Una pestaña efímera y un perfil conservado tienen ciclos distintos. |
| Acceso MCP | [Aplicación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp) y [guía de políticas](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibMCP/README.md) | Modos bloqueado, lectura, mismo origen, WebMCP y completo. Revisar también restricciones del proceso, permiso de evaluación y captura, y pausa del agente. |
| Contenido no confiable | [MCPContentShield](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/MCPContentShield.cpp) | Saneamiento, límites de respuesta y señales de riesgo. El contenido web sigue siendo un dato externo. |
| Credenciales | [VaultStore](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Vault/VaultStore.cpp) y [uso por la aplicación](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L17061-L17099) | La operación usa una referencia, con comprobación de documento, origen y contenedor. El acceso posterior está sujeto al estado de la vista tras usar secretos. |
| Carga de archivos | [MCPUploadAuthorization](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/MCPUploadAuthorization.h) | Control elegido, archivo autorizado y límites del directorio configurado. |
| Interfaz humana | [AgentUI](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/WebUI/AgentUI.cpp) y [MCPBanner](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/UI/Qt/MCPBanner.cpp) | Estado y control del agente en el navegador. La revisión del conector remoto tiene además su propia identidad y vigencia. |

## Fuentes para modificar una capacidad

Antes de agregar una herramienta verificá la [lista de esquemas](./catalogo.md), el delegado y [TestMCPAutomation](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestMCPAutomation.cpp). Para perfiles existe [TestContainers](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestContainers.cpp). Para automatización y almacenamiento consultá [flujos y aplicaciones](./automatizacion.md).
