# Superficies humanas nativas

Se extienden `open_tab_review`, el canal humano nativo y el visor existentes.
No se añade un navegador, receptor público, autenticador, permiso MCP o sondeo.
El acceso sigue exigiendo la cookie humana, su actor y SSE vivos, con
revalidación de sesión antes de cada entrada. Un enlace o bearer del agente
no autoriza píxeles ni entrada. Las credenciales nativas permanecen privadas.

## Modos y decisiones

| Solicitud                        | Superficie original                   | Acción después de `native_review_ready`                           |
| -------------------------------- | ------------------------------------- | ----------------------------------------------------------------- |
| `approvalFor`                    | QMessageBox de la próxima herramienta | Ejecutar una sola vez esa herramienta y argumentos                |
| `nativeSurface: "notifications"` | PermissionPromptPopover pendiente     | Decidir en sus botones originales; no repetir la acción de página |
| `nativeSurface: "vault"`         | WebUI original `about:vault`          | Introducir o editar allí las credenciales; no enviarlas por MCP   |

Los tres modos registran el descriptor devuelto y reciben el enlace por
`native_review_available`. Son mutuamente excluyentes. Vault ciego sigue usando
`list_credentials`, `fill_credential` y `login_with_credential`; los dos últimos
se enlazan al diálogo de aprobación original por `approvalFor`. La revisión
humana no amplía las capacidades del agente.

El cierre, vencimiento o fallo de preparación publica `native_review_closed`
únicamente al destinatario de esa operación. Contiene sólo identidad de ámbito
y un motivo acotado, sin URL, argumentos, intención o campos. El cliente puede
conciliar una vez el estado permitido (por ejemplo, `list_credentials` después
de cerrar Vault); no hace falta una consulta periódica de estado. El cierre o
una decisión aprobada no afirman que una herramienta haya terminado con éxito.

## Diálogos grandes

QMessageBox conserva texto, argumentos, advertencias y callback originales.
Cuando los detalles no caben en una etiqueta legible se usa un QPlainTextEdit
sólo de lectura, WrapAnywhere, sin HTML ni enlaces. Previous/Next recorren el
documento sin saltar contenido. Perfil y origen nativos permanecen visibles;
la URL completa y las advertencias siguen en el documento. Approve permanece
deshabilitado hasta alcanzar el final, o se habilita si todo cabe en una página.
Esto acredita accesibilidad del contenido, no que una persona lo haya leído.

Sólo Qt clasifica sus dos botones de navegación. El ACK de navegación permite
otra entrada únicamente con un frame nativo posterior; una decisión consume
la capacidad de decisión completa. Una entrada incierta nunca se reintenta.
El límite original de 60 segundos de la decisión no cambia.

Antes de publicar una imagen se entregan los eventos de layout y actualización
que Qt ya tenga encolados para ese árbol de widgets. La señal de reposo no basta
por sí sola: puede preceder a eventos de menor prioridad. Si cambian el layout
o la pintura, el filtro original invalida la candidata y espera otra captura
nativa. Se mantienen el serial exacto, el rechazo de imágenes antiguas y el
consumo único; no se sondea ni se reintenta el clic.

## Notificaciones

Se muestra únicamente la solicitud de notificaciones actualmente pendiente,
identificada por su `prompt_id` nativo, perfil y documento. No se buscan
ventanas por título ni se concede un permiso mediante un setter alternativo.
Allow/Never allow resuelven el callback y PermissionStore originales. No se
controlan los avisos de permisos del sistema operativo. Cambiar documento,
cancelar, vencer o perder la sesión invalida la revisión; una respuesta tardía
no puede resolver otra solicitud con el mismo origen.

La decisión del sitio es distinta de los permisos MCP de documentos, eventos
y escritura. Este modo no modifica esos permisos. Los avisos posteriores se
consumen con las herramientas y recursos nativos de notificaciones y el
adaptador MCP Events ya existente, respetando sus propios permisos.

## Vault

La página nativa se aloja en un WebContentView owned, bloqueado para MCP,
dentro de un único diálogo. Hub liga ese owned view una sola vez a la lease
humana vigente y al documento de origen. El fragmento/DOM no determina el
alcance. La WebUI relee la validez nativa antes de listar o cambiar datos.

El canvas compone únicamente el árbol del diálogo y los píxeles del owned view,
obtenidos mediante la captura original de WebContentView (incluido su readback
GPU). No se publica un panel vacío mientras se espera el primer frame. Las
actualizaciones parten de los avisos de pintura nativos; no se consulta la
página por temporizador. Cada imagen conserva la comprobación de ámbito y
serial antes de habilitar entrada.

Sólo se muestran y editan credenciales exclusivamente del perfil y origen
elegidos. Las credenciales globales, multiorigen o de otro perfil permanecen
fuera de este panel. Un ID que colisione con una credencial fuera del ámbito
no permite sobrescribirla. Guardar, habilitar, borrar y probar TOTP siguen los
métodos originales del almacén; no se escribe directamente su base de datos.
Los contenedores, pestañas y auditoría también se filtran. No se expone la
ruta de almacenamiento o la política global a esta WebUI limitada.

La entrada sólo se despacha al widget owned exacto: clic, texto, teclas sin
Ctrl/Alt/Meta y desplazamiento. No hay teclado del escritorio, lectura del
portapapeles, drag ni navegación del chrome. El frame debe haber sido entregado
al cliente. Las teclas rápidas pueden quedar en una cola limitada a 64 intenciones
del mismo canvas; cada una requiere una nueva capacidad nativa y sesión válida,
en orden y una sola vez. Una respuesta incierta descarta toda la cola. No se
reintenta una acción del sitio ni se cambia de widget, lease o documento.

Una tecla de un frame recién entregado tampoco puede adelantarse a las ya
aceptadas. Durante la validación humana y el envío nativo se reserva un único
despachador. Si cruza un repintado antes del envío, se conserva la intención a
la cabeza hasta la siguiente imagen vigente; un POST incierto nunca se repite.
Lo mismo ocurre si el guard nativo devuelve exactamente HTTP 409 con
`Stale or invalid human frame/input`: el guard del broker la rechazó antes de
`ui_command`, o Qt confirmó explícitamente que su propio guard de frame la
rechazó antes de enviar un evento de tecla. Se exige una nueva imagen con serial
mayor. Un rechazo sin esa prueba, otro cuerpo o estado, texto pegado, un clic de
decisión o una respuesta incierta nunca recibe este tratamiento.
Un frame neutral transitorio no habilita clics, pero conserva únicamente la
continuación de teclado Vault ya vinculada. Revocar o vencer la lease elimina
esa continuación. El desborde cierra la vista en lugar de truncar lo escrito.

La entrada Vault dispone de un máximo de cinco minutos, acotado también por
la sesión humana y la preparación; no renueva una lease vencida. Este plazo
es específico de la edición de credenciales, no de los diálogos de aprobación.
Cerrar o revocar durante la presentación también retira el owned widget y
una respuesta UI tardía no declara una superficie activa.
Una operación ya vencida al registrarse se cierra como `expired`, sin programar
un intervalo negativo. Si su callback nativo negativo cruza el temporizador de
vencimiento, se informa `expired`, no `decision-denied`. No se amplía el plazo
ni se convierte un rechazo en aprobación.

## Evidencia exigida

El visor distingue la preparación (todavía no hay diálogo), la actualización
de la imagen y la revisión activa. Recibe esos estados por el SSE de la misma
vista, a partir del binding y la caché nativos ya validados. Muestra el tiempo
restante del plazo nativo mediante un reloj local de presentación: no consulta
periódicamente al servidor, no amplía la lease y no decide ni reintenta acciones.
Los cambios de página consumen el mismo plazo; que el visor siga conectado no
significa que continúe la preparación. El resultado de la herramienta, no el
cierre del canvas ni el contador, acredita el eco exacto.

Los tests de Qt cubren widgets reales y los del broker/relay declaran sus dobles.
No equivalen a una prueba de extremo a extremo. Antes de activar se necesitan
compilación, controles de la PR exacta, pruebas del navegador y una validación
de la instancia desechable con credenciales, mensajes y archivos ficticios.
La autorización de un ensayo no se traslada a producción. Los perfiles,
sesiones y permisos Personal/Work no forman parte de esta batería.

La prueba reproducible con Qt, Hub, renderer y formulario ficticio es:

```sh
python3 -I -B Tools/PrivateMcpDot/test/fixtures/native-browser-smoke.py \
  --app-run /ruta/al/paquete/AppRun --human-surfaces --human-surface all \
  --output /ruta/privada/receipt.json
```

Usa un perfil y un Xvfb propios y el OAuth/TOTP original con una identidad
ficticia. Verifica imágenes propias, guardar en Vault, relleno ciego, cuarentena,
login contra el servidor ficticio, Allow del popover, cancelar y recorrer/aprobar
un diálogo largo con resultado exacto. El recibo distingue `dot_tested:false`:
este ensayo no sustituye la validación del cliente Dot remoto.

La actualización usa `install-reference --update` y el manifiesto de la misma
revisión, según [README.md](README.md#actualizar-una-instalación-de-referencia).
Los contratos de recuperación se ejecutan con
`python3 -B -m unittest discover -s Tools/PrivateMcpDot/test -p test_reference_update.py`.
El fixture `test/fixtures/reference-update-overlay.py`, ejecutado como root en
un namespace de montajes desechable, comprueba OverlayFS real y fallo parcial
con backend de servicios simulado; no se presenta como una prueba de systemd.
