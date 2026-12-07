---
name: whatsapp-chats-native
description: "Lista las conversaciones y grupos existentes en WhatsApp Web del perfil solicitado."
enabled: true
matches:
  - "https://web.whatsapp.com/*"
---

Selecciona el perfil y la pestaña exactos mediante list_containers y list_tabs. Inspecciona la lista lateral con get_page_snapshot. Para un catálogo completo, eval_js puede consultar WAWebCollections.Chat.getModelsArray() en esa misma pestaña y devolver únicamente ID, nombre y tipo. En grupos verifica pertenencia actual en groupMetadata.participants, comparando con la identidad propia de WAWebUserPrefsMeUser. Evita incluir grupos abandonados. Conserva container_id en cada resultado. La petición de listado excluye texto de mensajes y vistas previas. Las suscripciones siguen gestionadas por set_whatsapp_chat_subscription y sus eventos existentes. Para resolver un chatId opaco de suscripción, llama set_whatsapp_chat_subscription con action resolve, el mismo containerId y el remoteId obtenido en la pestaña. La resolución devuelve el identificador de selección y el estado de suscripción. Solo subscribe o unsubscribe cambian la suscripción.
