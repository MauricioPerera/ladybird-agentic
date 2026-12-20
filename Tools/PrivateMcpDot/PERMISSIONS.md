# Permisos del agente y administración con A2F

Contrato e implementacion de permisos, 7 de diciembre de 2026.

## Navegación y lectura por defecto

Ladybird Agentic es el navegador del agente. El agente puede abrir y consultar
webs nuevas con las herramientas nativas. No necesita que el operador incorpore
cada dominio a una lista blanca ni que introduzca un código A2F por visita.

El permiso inicial para una página sin regla específica es **navegación y
lectura**. Incluye abrir una pestaña, navegar, volver, avanzar, recargar,
inspeccionar y leer su contenido. Mantiene el aislamiento de sesiones por
perfil. Abrir una página no concede escritura, envío, publicación, carga de
archivos ni cambios en la configuración del agente.

La apertura de una URL no equivale a autorizar que se transfieran a ella datos
privados de otra página. Las reglas de egreso y de transferencia de archivos
deben distinguir la navegación permitida de esas operaciones adicionales.

## A2F para administrar permisos

OAuth identifica a la cuenta vinculada al MCP. Google Authenticator confirma
que es el operador quien cambia las facultades del agente.

El agente puede consultar los permisos y solicitar un enlace privado para
administrarlos. El formulario muestra el perfil, la página o ámbito, el permiso
vigente y el cambio que se propone. El operador elige el cambio y lo confirma
con A2F. El código se introduce en ese formulario, fuera del chat del agente.

Una llamada MCP, una skill, un Flow, un script de una página o un evento no
pueden guardar ni ampliar permisos por su cuenta. Tampoco pueden modificar la
configuración protegida mediante una herramienta alternativa.

El permiso aprobado se guarda de forma persistente. Reiniciar el conector o
el navegador no exige volver a concederlo. Cada ejecución comprueba el permiso
vigente, de modo que los cambios y revocaciones alcanzan las llamadas directas,
los Flows y las operaciones pendientes.

## Ámbito y capacidades

Las reglas se aplican al perfil y a la página correspondiente. Un permiso para
LinkedIn en Personal no concede ese permiso en Work, ni en otra web de
Personal. Los ámbitos por origen sirven para asignar facultades, sin convertir
la navegación en una lista de dominios admitidos.

El operador puede autorizar, según el caso:

- Navegación y lectura.
- Preparación de contenido con revisión humana antes de enviarlo o publicarlo.
- Escritura, envío y publicación dentro del ámbito concedido.
- Acceso a archivos, procesamiento, archivo o transferencia de adjuntos.
- Observación y entrega automática de eventos dentro de los ámbitos concedidos.
- Operaciones de administración del navegador que requieran facultades propias.

Las capacidades ya concedidas se usan sin nuevos códigos A2F en cada acción.
Elegir un chat, buscar un archivo o ejecutar un Flow dentro de esas facultades
no constituye por sí mismo una ampliación de permisos. Si la operación necesita
una facultad adicional, se solicita el cambio correspondiente mediante A2F.

Las autorizaciones continuas existentes para los PDFs automáticos siguen siendo
continuas. No deben transformarse en aprobaciones por archivo. Las sesiones de
Personal y Work conservan su aislamiento y las mismas reglas funcionales.

## Revisión humana y autenticación

La revisión en vivo de una sola pestaña continúa siendo el mecanismo para que
el usuario vea, edite y envíe o publique el contenido preparado. La aprobación
humana de ese contenido es distinta de cambiar las facultades del agente.
Revisar y publicar desde una vista autorizada no exige introducir A2F de nuevo
por cada clic.

En el modo de preparación con revisión, el agente no puede sustituir el clic
humano final mediante `click`, `press_key`, `eval_js`, un Flow, WebMCP u otra
ruta equivalente. La implementación debe imponer esa separación; indicarla
en el texto de una skill no basta.

El catálogo conserva las herramientas nativas de Ladybird. La autorización se
resuelve al ejecutar, respetando las guardias nativas y los permisos del
operador. Mostrar una herramienta no concede autorización para usarla.

## Requisitos de implementación y verificación

1. Una web pública nueva puede abrirse y leerse sin editar dominios ni usar A2F.
2. Esa misma página no recibe escritura por el hecho de haberse abierto.
3. Ninguna ruta MCP puede cambiar permisos sin una confirmación A2F válida.
4. El formulario protege el ámbito y la revisión del permiso frente a cambios
   concurrentes, reutilización y sustitución del destinatario del cambio.
5. Un permiso aprobado sobrevive a reinicios y se aplica a las llamadas
   directas, no solo a las skills o herramientas especializadas.
6. Una revocación se revalida antes de actuar, incluidas operaciones pendientes
   y pasos de Flows. Un permiso de otro perfil o página no la reemplaza.
7. El modo de revisión permite preparar el contenido y deja el envío final
   bajo control humano, sin una ruta nativa alternativa que lo evite.
8. Los eventos y PDFs con autorización continua conservan esa autorización,
   deduplicación y aislamiento, sin pedir aprobación por cada archivo.
9. Las herramientas de JavaScript y automatización no se consideran de lectura
   basándose en su nombre o en lo que el agente diga que hará. Se aplica la
   capacidad efectiva y las restricciones correspondientes.

## Implementacion

El archivo de politica se guarda fuera del perfil y del estado del trabajador
Codex. Solo el servicio `ladybird-auth` puede escribirlo. El navegador y los
adaptadores lo leen; las claves A2F se guardan en identity.sqlite privado del
servicio de autenticacion, manteniendo el alta existente de Authenticator.
El trabajador Codex conserva otro usuario de servicio.

Las herramientas mantienen sus esquemas originales. LibMCP autoriza cada
llamada y LibWebView revalida comandos pendientes y cada paso de Flow. El canal
interno de integraciones usa una credencial distinta, no expuesta por el MCP
HTTPS. El modo lectura solo sigue enlaces HTTP(S) en click; no ejecuta los
manejadores JavaScript de botones o formularios. La preparacion protegida usa
refs de campos editables de LinkedIn y del chat propio de WhatsApp. Las paginas
restantes pueden recibir escritura completa mediante el formulario A2F.

JavaScript arbitrario implica autoridad sobre todo el origen, incluso APIs del
sitio. Por eso full se concede al sitio y no puede convivir con restricciones de
rutas del mismo origen. Las reglas de lectura/preparacion pueden delimitar rutas.
Los accesos de red privada y protocolos peligrosos siguen protegidos; no son
una lista blanca de webs publicas.

Las autorizaciones continuas de PDFs automaticos se conservan con su fecha de
inicio original. Revocar eventos detiene la escucha y los enlaces temporales;
al reautorizar, events_since impide reproducir el intervalo deshabilitado.
