---
type: 'Architecture'
title: 'Hostinger y variantes del despliegue'
description: 'Arranque, fuentes verificadas, estado persistente y alcance de los controles de salud.'
tags: ['hostinger', 'despliegue', 'versiones']
---

# Hostinger y variantes del despliegue

## Elegir la revisión correcta

| Revisión de Ladybird Agentic | Función |
| --- | --- |
| [833a4029](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/FORK.md) | Base del navegador documentada al adoptar KDD en `main`. |
| [d990ad9f](https://github.com/MauricioPerera/ladybird-agentic/blob/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb/Tools/PrivateMcpDot/README.md) | Conector privado de referencia con herramientas, servicios, pruebas y documentación de permisos. |
| [3699b5bd](https://github.com/MauricioPerera/ladybird-agentic/commit/3699b5bd7b74c94ec5b5c1fd9c7a2d2f885e1a34) | Conserva variantes específicas y el inventario de archivos nativos. |
| [e40cf58b](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/prepare.py) | Materializa servicios de Hostinger con estado persistente. Es la revisión del servicio estudiada en el [mapa de fuentes](../data_models/servicios.md). |
| [35214717](https://github.com/MauricioPerera/ladybird-agentic/blob/352147177a652172ce835a78b4c9c0ab4ce7ab1e/docker-compose.yaml) | Publica el punto de entrada Compose y separa el alta inicial. Consultá las [instrucciones de Hostinger](https://github.com/MauricioPerera/ladybird-agentic/blob/352147177a652172ce835a78b4c9c0ab4ce7ab1e/Tools/Hostinger/README.md). |

## Arranque

1. [boot.sh](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/boot.sh) bloquea el volumen para impedir dos propietarios simultáneos. Prepara dependencias y activos antes de invocar la preparación.
2. [prepare.py](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/prepare.py#L20-L44) valida el dominio y materializa las variantes. [verify.py](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/PrivateMcpDot/Deployment/verify.py) coteja los bytes de origen y valida las plantillas antes de sustituir los valores de la instancia. Leer el primer archivo homónimo encontrado en el árbol puede llevar a la variante equivocada.
3. [state.sh](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/state.sh) organiza la persistencia y [tls.sh](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/tls.sh) prepara TLS. Las credenciales, perfiles y sesiones son datos de la instalación y quedan fuera del conocimiento versionado.
4. [serve.py](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/serve.py) inicia procesos con sus usuarios y sockets, espera dependencias, gestiona el alta cuando corresponde y vigila que sigan activos. La renovación de certificados de este supervisor es independiente de las suscripciones del cliente.
5. [health.sh](https://github.com/MauricioPerera/ladybird-agentic/blob/e40cf58bdb1b48a66489eab264e4bd42834ebc66/Tools/Hostinger/health.sh) comprueba disponibilidad local, sockets, token, puertos y el rechazo HTTP 401 de una solicitud sin autenticación. Estos controles no demuestran una entrega a Dot.

## Límite con Pioneros

La [receta de Pioneros estudiada](https://github.com/MauricioPerera/pioneros-ia/blob/04e39cddc91a8561c06c5094e38ae14946e94824/soporte/docker-compose.yaml#L29-L52) selecciona `e40cf58b` y añade pasos de preparación. [Álbumes](https://github.com/MauricioPerera/pioneros-ia/blob/04e39cddc91a8561c06c5094e38ae14946e94824/soporte/album.py) y [avisos](https://github.com/MauricioPerera/pioneros-ia/blob/04e39cddc91a8561c06c5094e38ae14946e94824/soporte/avisos.py) son modificaciones externas en tiempo de arranque. Entre ellas están comprobaciones de privacidad, recuperación de pestaña, recibos y datos adicionales del sobre. Para analizar una instancia se deben identificar también su receta y versión efectivas.

El [contrato de fuentes](../contracts/servicios.md) cubre el material anterior a esos cambios. El estado de una cuenta, una suscripción en vivo o un archivo remoto no se infiere de ese contrato.
