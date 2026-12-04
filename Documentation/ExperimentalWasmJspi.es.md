# JSPI experimental y Unkernel en Ladybird Agentic

Validación local del 4 de diciembre de 2026 en la rama `feature/wasm-jspi-main`, sobre `main` en `c71c821e1baab255d2adf0cfaa346f1e63b025a3`. La compilación probada es Windows x86-64 Release.

## Qué está implementado

LibWeb expone `WebAssembly.Suspending` para marcar una importación de JavaScript que puede devolver una promesa. `WebAssembly.promising` envuelve una exportación Wasm y devuelve una promesa con su resultado. Cuando la importación devuelve una promesa pendiente, LibWasm conserva la pila de esa invocación y reanuda sus marcos cuando la promesa se resuelve. Si se rechaza, la razón se propaga como una excepción. El intérprete conserva las referencias de las pilas suspendidas durante la recolección de basura y el cierre del Worker cancela sus ejecuciones pendientes.

La opción está desactivada por defecto. Al iniciar Ladybird con `LADYBIRD_EXPERIMENTAL_JSPI=1`, cada almacén Wasm usa el intérprete para permitir la suspensión.

## Resultados verificados

| Comprobación | Resultado en Ladybird |
| --- | --- |
| Suspensión y concurrencia | Dos invocaciones intercaladas del mismo módulo se suspendieron dos veces cada una. Conservaron el estado de su propia ejecución y devolvieron `42` y `62`. La página y el Worker siguieron respondiendo mientras ambas llamadas estaban suspendidas. |
| Resultado inmediato y manejo de errores | Una importación marcada que devolvió un valor inmediato produjo `42` al llamarla mediante una exportación envuelta. La exportación directa lanzó `WebAssembly.SuspendError` y el rechazo asíncrono llegó al llamador. |
| Cierre del Worker | Se cerró el Worker con una invocación suspendida antes de que se completara. |
| Arranque de Unkernel | La versión fijada `0.2.0-261127-3b71fa5` arrancó en un Worker de una pestaña visible con la imagen base, un CPU virtual y 256 MiB de memoria. La pestaña cargó el módulo y el kernel desde `127.0.0.1`. El invitado imprimió `ladybird-jspi-fixture` y el comando y el navegador terminaron con código `0`. |
| Salida gráfica | El invitado escribió datos ficticios en `/dev/fb0`. La página presentó el fotograma de 64 × 64 en un canvas y se verificaron sus 4096 píxeles RGBA. |

También pasaron 105 pruebas del motor, JIT y módulo de LibWasm, 133 de LibGC y la comprobación de que las dos API permanecen desactivadas con la configuración por defecto. La verificación se ejecutó localmente, con un gasto de `$0` en GitHub Actions.

El alcance de la prueba gráfica es el framebuffer 2D del invitado base. Las operaciones del lado MCP, incluidos el acceso al bus de artefactos y la ejecución de comandos a través de MCP, están descritas en la [documentación del sidecar Unkernel Sandbox MCP](../Tools/UnkernelSandboxMCP/README.md).

## Reproducción local

Usa una [compilación nativa de Windows con Clang-CL](BuildInstructionsLadybird.md#windows) que incluya los objetivos `ladybird` y `WebContent`. Desde la raíz del repositorio, en PowerShell, ajusta la ruta al binario si usaste otro directorio de compilación. Para la segunda prueba, instala las dependencias de Unkernel con Node.js 24 o posterior. `npm ci` resuelve la versión del [lockfile del sidecar](../Tools/UnkernelSandboxMCP/package-lock.json).

```powershell
$jspiBrowser = '.\Build\release\bin\Ladybird.exe'
$jspiProbe = '.\Tests\LibWeb\JSPI\run-worker-probe.py'

py -3 $jspiProbe $jspiBrowser --experimental-jspi --timeout 45

npm ci --prefix .\Tools\UnkernelSandboxMCP
py -3 $jspiProbe $jspiBrowser --gui --experimental-jspi --timeout 180 `
    --unkernel .\Tools\UnkernelSandboxMCP\node_modules\unkernel `
    --frame-output .\Build\release\unkernel-jspi.png
```

El [lanzador](../Tests/LibWeb/JSPI/run-worker-probe.py) abre un perfil temporal y sirve las pruebas en `127.0.0.1` con aislamiento entre orígenes mediante COOP y COEP. Cada prueba emite un resultado JSON. La de Unkernel verifica el título de la pestaña en la ventana nativa, registra los archivos servidos por loopback y guarda el PNG con su SHA-256. Ambas usan datos ficticios.
