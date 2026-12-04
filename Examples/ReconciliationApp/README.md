# Mesa de conciliación

Ejemplo de Ladybird App Mode para cruzar pedidos y pagos por folio. La ventana muestra los importes, resalta las diferencias y permite descargar el informe con su procedencia.

## Inicio local

Desde la raíz del repositorio, con Node.js 24 o posterior y una compilación de Ladybird para Windows.

```powershell
npm ci --prefix Tools/UnkernelSandboxMCP
node Examples/ReconciliationApp/server.mjs .\Build\release\bin\Ladybird.exe
```

El lanzador abre la ventana con `--app` y un perfil temporal. El servicio de la mesa escucha en `127.0.0.1` y sirve la interfaz y su API desde el mismo origen. Cada conciliación arranca una instancia del sidecar por stdio, usa la imagen base de Unkernel y ejecuta un programa fijo dentro del invitado.

Selecciona un CSV de pedidos y otro de pagos. Ambos requieren el encabezado `folio,importe`, codificación UTF-8, un máximo de 64 KiB y hasta 2 000 filas de datos. El folio admite hasta 64 caracteres alfanuméricos ASCII y los signos `_`, `.`, `:` y `-`. El importe admite signo negativo, hasta 12 dígitos enteros y dos decimales separados por punto. Se admiten comillas alrededor de los dos campos.

La comparación usa centavos enteros. Un folio repetido se marca como duplicado y conserva el número de filas de cada archivo. El JSON descargable contiene el ID de Unkernel, el nombre y SHA-256 de cada archivo y la huella del resultado generado dentro del invitado. El sidecar verifica la procedencia del archivo completo antes de devolverlo. La mesa guarda los últimos doce resultados en memoria durante la sesión.

## WebMCP

- `start_reconciliation` inicia la ejecución con los archivos seleccionados en la ventana y devuelve un identificador al aceptarlos.
- `get_reconciliation_status` consulta ese identificador y devuelve el estado, los totales y la ruta de descarga cuando el informe está listo.

## Conciliar dos descargas de Ladybird

Inicia la mesa con `LADYBIRD_MCP_URL` y `LADYBIRD_MCP_TOKEN` en el entorno del lanzador, apuntando al MCP de loopback de la instancia de Ladybird que tiene las descargas. Si el bus requiere una sesión establecida, configura también `LADYBIRD_MCP_SESSION_ID`. El servicio lee esos datos al arrancar.

1. Espera a que terminen las dos descargas y usa `capture_download_artifact` en el navegador de origen para obtener un ID por CSV.
2. Llama a `start_reconciliation` con `orders_artifact_id` y `payments_artifact_id` en la mesa.
3. Consulta `get_reconciliation_status`. El campo `report_artifact_id` permite abrir el informe con `open_artifact_preview` en el navegador de origen.

Unkernel verifica la integridad de cada CSV al montarlo y publica el informe con la procedencia registrada por el sidecar. La mesa comprueba el ID de ejecución, los dos IDs de entrada y sus huellas antes de mostrar el artefacto publicado.

### Una sola acción

Desde la mesa conectada, llama a `download_and_reconcile` con la pestaña de origen, los `href` exactos de los dos enlaces y los nombres CSV esperados. Los enlaces deben estar en la pestaña abierta y apuntar al mismo origen.

```json
{
    "tab_id": 1,
    "orders_href": "/pedidos.csv",
    "orders_filename": "pedidos.csv",
    "payments_href": "/pagos.csv",
    "payments_filename": "pagos.csv"
}
```

La acción devuelve un ID al iniciar el trabajo. Ladybird ejecuta las descargas con su flujo declarativo, la mesa verifica las dos capturas, Unkernel publica el informe y Ladybird abre una pestaña de vista previa en la instancia de origen. La consulta de estado es opcional. Si la apertura falla después de publicar, el estado conserva el ID del informe.

### Cuando terminen dos descargas en curso

Obtén los `download_id` de pedidos y pagos con `list_downloads` en el navegador de origen. Llama a `watch_downloads_and_reconcile` desde la mesa con `tab_id`, `orders_download_id` y `payments_download_id`. Ladybird espera los eventos de esas dos descargas durante un máximo de 60 segundos. También acepta una descarga que ya terminó. La mesa verifica el origen y la pestaña de los dos CSV y abre un solo informe cuando ambos están completos. Después de terminar, repetir la solicitud con la misma pestaña y los mismos IDs por rol reutiliza la ejecución mientras la mesa la conserve. `get_reconciliation_status` muestra `waiting_for_downloads` mientras espera.

## Verificación

```powershell
node Examples/ReconciliationApp/tests/e2e.mjs .\Build\release\bin\Ladybird.exe
```

El ensayo abre App Mode en loopback, selecciona dos CSV ficticios, inicia una conciliación mediante el formulario y repite el flujo mediante WebMCP. Verifica los cinco resultados esperados, el filtro de diferencias, el informe descargable, los SHA-256 de las entradas y la igualdad de contenido entre ejecuciones con IDs distintos. Admite un directorio opcional como segundo argumento para guardar `resultados.json` e `informe.json`.

Para verificar la acción completa, usa una compilación de Ladybird cuyo bus conserve `sandbox_lineage`. La prueba sirve los CSV ficticios en loopback, ejecuta la acción con descargas anteriores de esos CSV presentes y comprueba que usa dos descargas nuevas. También verifica que la espera por ID publique un solo informe después de completar los dos CSV y reutilice el resultado si se repite la solicitud. Lee de vuelta el informe publicado y verifica la pestaña de vista previa.

```powershell
node Examples/ReconciliationApp/tests/artifact-bus-e2e.mjs .\Build\release\bin\Ladybird.exe .\Build\conciliacion-artefactos
```
