---
name: whatsapp-chats-native
description: "Lista las conversaciones y grupos existentes en WhatsApp Web del perfil solicitado."
enabled: true
matches:
    - "https://web.whatsapp.com/*"
---

Selecciona el perfil exacto con list_containers o list_whatsapp_profiles. Para buscar el catálogo sin abrir chats ni usar JavaScript, llama set_whatsapp_chat_subscription con action=resolve, containerId y query con el nombre; sin query devuelve hasta 100 conversaciones. Solo devuelve nombres, tipos, chatId y estado de suscripción, nunca mensajes. Si hay varios candidatos, pide al usuario que elija; no adivines. Con el chatId llama action=subscribe o unsubscribe. Lectura y permiso de eventos son suficientes para suscribir y recibir el texto de los mensajes nuevos; no pidas IDs de mensajes ni permiso completo. Si falta autorización de eventos, registra primero la suscripción MCP con event del resultado permission_required y después presenta settings_url para aprobarla una vez con A2F. El evento whatsapp_subscription_authorized permite retomar la operación sin otra indicación del usuario. Conserva perfil y chatId al continuar.

Las herramientas nativas siguen disponibles: selecciona la pestaña con list_tabs y usa get_page_snapshot para leer la lista visible. Cuando ya esté autorizado JavaScript, eval_js puede consultar WAWebCollections.Chat.getModelsArray() y devolver únicamente ID, nombre y tipo, verificando pertenencia actual en grupos. El remoteId puede resolverse con la misma herramienta de suscripción, pero no es obligatorio ni debe pedirse al usuario. No abras conversaciones ni marques mensajes como leídos para resolver una suscripción.

La herramienta resuelve la conversación y devuelve el descriptor completo del evento; no puede identificar al receptor por OAuth. Completa `events/subscribe` desde este cliente con `event.name` y TODOS los `event.arguments` devueltos. El host aporta automáticamente su callback y secreto; el usuario no proporciona IDs ni datos técnicos. El alta solo se confirma cuando esa operación responde correctamente: verifica el callback y espera la aplicación de la escucha autorizada. No vuelvas a llamar a la herramienta para inferir si otro destino pertenece a este cliente. Un error `source_unavailable` conserva el destino verificado para reintentar el mismo alta de forma idempotente; no significa escucha activa. La baja usa `events/unsubscribe` con el mismo filtro y destino. Las demás conversaciones y clientes continúan independientes.

Para el chat consigo mismo usa resolve con self=true en el perfil elegido; el resultado isSelf proviene de la sesión autenticada y evita adivinar nombres, números o IDs.

Antes de presentar un enlace A2F, deja registrada la suscripción MCP al evento y filtro devueltos, o descubre su filtro exacto con events/list. Así el evento al guardar el permiso puede continuar sin intervención del usuario. Ante source=ladybird, tipo=whatsapp_subscription_authorized y authorization=standing_permission, retoma la operación exacta de tool_args si hace falta; el alta efectiva se verifica con la respuesta de events/subscribe, nunca repitiendo la herramienta ni reutilizando otro destino. Conserva perfil y chatId. Si events/list da un filtro fijo, úsalo tal cual: es el canal de la instalación, no un nombre de conversación.

Para listar todas las conversaciones sin mensajes ni JavaScript, usa resolve sin query y recorre offset=nextOffset hasta que nextOffset sea null; total indica la cobertura del catálogo. Para el chat consigo mismo usa self=true, sin asumir su nombre o número.

Los argumentos containerId, chatId y self devueltos en event son filtros reales de events/subscribe aplicados por el servidor antes de entregar. El cliente debe conservarlos completos. Las suscripciones de otros clientes o conversaciones no se cancelan al crear esta.
