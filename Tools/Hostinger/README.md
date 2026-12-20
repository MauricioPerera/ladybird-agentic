# Ladybird Agentic en Hostinger

## Para el alumno

En un VPS nuevo, elige la plantilla **Ubuntu 24.04 with Docker**. Conecta Hostinger a tu agente y pídele lo siguiente.

> Despliega Ladybird Agentic en mi VPS usando solo Hostinger MCP. Sigue https://github.com/MauricioPerera/ladybird-agentic/blob/deploy/hostinger-verified/Tools/Hostinger/README.md

Al terminar, añade a Dot la dirección HTTPS que te dé el agente. Para el primer acceso, comparte con tu agente únicamente la referencia de alta que aparece en el formulario. Completa la vinculación y el segundo factor en el navegador. Conserva en privado el QR, la clave de configuración y los códigos.

## Instrucciones para el agente

Usa únicamente Hostinger MCP para administrar el VPS. No reinstales el sistema operativo, no restaures copias y no cambies las claves de acceso. Si el cliente no puede ejecutar las operaciones indicadas, detente y explica el motivo.

1. Busca las operaciones con `search`. Usa `vps_virtual-machines_list` y selecciona el VPS activo. Si hay varios destinos posibles, pide al usuario que elija uno. Verifica que tiene Docker Manager con `vps_docker_list`. Si devuelve `VPS:2044`, detente. Si ya existe un proyecto llamado `ladybird-agentic`, inspecciona su estado sin reemplazarlo. El proyecto necesita los puertos 80 y 443 libres y Linux x86_64.
2. Usa el nombre de host público del VPS que devuelve Hostinger. Comprueba que DNS apunta a ese servidor. Usa solo el nombre sin protocolo ni rutas en `LB_DOMAIN`. Si no tiene DNS válido, detente. El arranque solicita un certificado público de Let's Encrypt y acepta sus condiciones. Confirma que el propietario lo permite.
3. Ejecuta `vps_docker_create` con el identificador del VPS en `virtualMachineId`, `project_name` igual a `ladybird-agentic`, `content` igual a `https://github.com/MauricioPerera/ladybird-agentic` y `environment` igual a una línea `LB_DOMAIN=nombre.publico.del.vps` con el valor real. El enlace directo al [Compose de esta rama](https://raw.githubusercontent.com/MauricioPerera/ladybird-agentic/deploy/hostinger-verified/docker-compose.yaml) también es válido como contenido. Si existe un origen HTTPS de Folio autorizado, puedes añadir una segunda línea `LB_FOLIO` con ese origen, sin ruta. No uses credenciales en el Compose.
4. Consulta `vps_actions_get`, `vps_docker_containers` y `vps_docker_logs`. Espera la instalación de dependencias y la señal de salud del contenedor. Si la lista está vacía o hay reinicios, diagnostica antes de hacer cambios. Un resultado exitoso de la acción por sí solo no confirma que Ladybird esté listo.
5. Devuelve al alumno `https://<nombre-del-vps>/mcp`. El endpoint exige autorización. Una solicitud sin credenciales debe devolver 401. La autorización de la cuenta es personal.

## Primera vinculación

Cuando el propietario tenga abierto el formulario y te dé la referencia actual de 16 caracteres hexadecimales, usa `vps_docker_create` con el mismo VPS y un proyecto **distinto**, llamado `ladybird-alta`. Envía como `content` la URL `https://raw.githubusercontent.com/MauricioPerera/ladybird-agentic/deploy/hostinger-verified/Tools/Hostinger/pair.yaml` y como `environment` la línea `LB_PAIRING=referencia` con el valor real. El volumen externo por defecto es `ladybird-agentic_data`. Verifica el nombre antes de ejecutar. El auxiliar se ejecuta una vez sin red, aprueba esa referencia durante cinco minutos y termina con código 0. Comprueba el mensaje de aprobación en sus registros. No reinicies el navegador. El alumno debe volver al mismo formulario y completar la vinculación. No solicites el QR, el secreto, el código ni la contraseña.

## Alcance y recuperación

La [transcripción local](voz.md) usa Cohere Nano para las notas de voz y los audios enviados como documento, con Whisper de respaldo. El agente puede relacionar las fuentes por su mensaje y conversación.

El [inventario del código](../PrivateMcpDot/Deployment/README.md) identifica las fuentes de cada servicio. El instalador verifica las descargas mediante SHA-256. La imagen base es Ubuntu 24.04 para AMD64 y la primera ejecución descarga dependencias, navegador, Whisper y modelo de voz. Los datos privados, la identidad, el perfil y el certificado se guardan en el volumen `data`. El volumen `keys` se regenera con credenciales montadas en modo de solo lectura para el navegador.

Este Compose está pensado para instalaciones nuevas. Protege el volumen de datos como una copia privada. Antes de una migración, conserva una copia recuperable independiente del VPS. No elimines volúmenes de un proyecto existente. El Compose no importa automáticamente una instalación nativa ni las cuentas del instructor. Folio, WhatsApp, Drive y Dot requieren autorizaciones propias. La configuración de LinkedIn se deja sin personalizar.

En el laboratorio se usó Podman Compose, un certificado de prueba y una red sin puertos públicos. La recuperación de archivos del servidor original se comprobó sin red. La validación de Docker Manager en Hostinger y la emisión del certificado público requieren un VPS compatible.
