# Código de la instalación verificada

Esta revisión conserva las variantes de código que leen el navegador, el conector MCP, el receptor de eventos, el proceso de entrega a Dot y el puente de Folio. Cada servicio puede ver archivos distintos en una misma ruta. El índice `sources.json` contiene las rutas relativas a `Tools/PrivateMcpDot` y el SHA-256 de cada fuente o plantilla. Los archivos originales que coinciden se reutilizan en su ubicación actual.

El navegador corresponde a la [revisión nativa 2e336a5](https://github.com/MauricioPerera/ladybird-agentic/commit/2e336a5080a523b1054aa110aad3c4120c99a985). El conector parte de [d990ad9](https://github.com/MauricioPerera/ladybird-agentic/commit/d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb). El inventario `native.json` contiene los SHA-256 de los archivos y el destino de cada enlace simbólico. El SHA-256 del paquete nativo privado comprobado es `0beec327710e56dc19fd7948f33a1bc0adcbd70f637eedad1420172dd2b3469e`.

## Comprobación de solo lectura

Con Python 3.11 o posterior, desde esta carpeta, ejecuta `python3 verify.py` para comprobar las fuentes o `python3 verify.py --native /ruta/al/paquete/extraido` para incluir también el navegador.

Para cotejar un servicio, ejecuta `python3 verify.py --service NOMBRE RUTA` en su entorno de ejecución. La ruta debe mostrar los mismos archivos que ve el proceso, incluidos los montajes específicos del servicio. Solo se cotejan las rutas del índice. Las plantillas `.in` usan parámetros privados que el verificador sustituye en memoria. Proporciona solo los correspondientes al servicio mediante el entorno privado con prefijo `LB_COMPARE_` y los nombres de `verify.py`. Evita incluir valores en comandos, archivos versionados o registros.

El verificador compara el contenido de archivos y los destinos de enlaces. No compara permisos del sistema, datos de cuentas, dependencias instaladas, bases de datos ni unidades del servidor. La comprobación de código no sustituye a una restauración probada. Esta revisión conserva el instalador de referencia sin modificar su comportamiento. No incluye el paquete binario, credenciales ni sesiones.
