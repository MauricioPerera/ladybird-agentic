---
name: whatsapp-chats-native
description: "Lista las conversaciones y grupos existentes en WhatsApp Web del perfil solicitado."
enabled: true
matches:
  - "https://web.whatsapp.com/*"
---

Selecciona el perfil exacto con list_containers o list_whatsapp_profiles. Para buscar el catálogo sin abrir chats ni usar JavaScript, llama set_whatsapp_chat_subscription con action=resolve, containerId y query con el nombre; sin query devuelve hasta 100 conversaciones. Solo devuelve nombres, tipos, chatId y estado de suscripción, nunca mensajes. Si hay varios candidatos, pide al usuario que elija; no adivines. Con el chatId llama action=subscribe o unsubscribe. Lectura y permiso de eventos son suficientes para suscribir y recibir el texto de los mensajes nuevos; no pidas IDs de mensajes ni permiso completo. Si falta autorización de eventos, registra primero la suscripción MCP con event del resultado permission_required y después presenta settings_url para aprobarla una vez con A2F. El evento whatsapp_subscription_authorized permite retomar la operación sin otra indicación del usuario. Conserva perfil y chatId al continuar.

Las herramientas nativas siguen disponibles: selecciona la pestaña con list_tabs y usa get_page_snapshot para leer la lista visible. Cuando ya esté autorizado JavaScript, eval_js puede consultar WAWebCollections.Chat.getModelsArray() y devolver únicamente ID, nombre y tipo, verificando pertenencia actual en grupos. El remoteId puede resolverse con la misma herramienta de suscripción, pero no es obligatorio ni debe pedirse al usuario. No abras conversaciones ni marques mensajes como leídos para resolver una suscripción.

Si subscribe devuelve status=event_subscription_required, registra desde el Dot actual el evento y arguments devueltos en event usando su suscripción MCP, y vuelve a llamar subscribe. No anuncies escucha activa hasta status=active. El destino HTTPS se verifica y queda asociado a la cuenta autenticada y al tema de esta instalación; un Dot nuevo sustituye al anterior sin conservar su callback. Los permisos A2F y la selección de chats siguen perteneciendo a la instalación y al perfil, no a un identificador fijo de Dot.

Para el chat consigo mismo usa resolve con self=true en el perfil elegido; el resultado isSelf proviene de la sesión autenticada y evita adivinar nombres, números o IDs.

Antes de presentar un enlace A2F, deja registrada la suscripción MCP al evento y filtro devueltos, o descubre su filtro exacto con events/list. Así el evento al guardar el permiso puede continuar sin intervención del usuario. Ante source=ladybird, tipo=whatsapp_subscription_authorized y authorization=standing_permission, repite set_whatsapp_chat_subscription con tool_args del evento y verifica status=active antes de confirmar. Conserva perfil y chatId. Si events/list da un filtro fijo, úsalo tal cual: es el canal de la instalación, no un nombre de conversación.

Para listar todas las conversaciones sin mensajes ni JavaScript, usa resolve sin query y recorre offset=nextOffset hasta que nextOffset sea null; total indica la cobertura del catálogo. Para el chat consigo mismo usa self=true, sin asumir su nombre o número.
