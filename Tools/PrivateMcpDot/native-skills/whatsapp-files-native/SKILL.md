---
name: whatsapp-files-native
description: "Busca nombres de archivos compartidos de una conversación usando WhatsApp Web."
enabled: true
matches:
  - "https://web.whatsapp.com/*"
---

Resuelve el perfil indicado con list_containers y selecciona su pestaña de WhatsApp mediante list_tabs. Busca el chat por su nombre visible y resuelve ambigüedades antes de abrirlo. Abrirlo puede marcar mensajes como leídos. Abre la información del chat y su sección de documentos usando get_page_snapshot y click. Busca por nombre completo, parcial o extensión, recorriendo el listado con scroll cuando haga falta. Devuelve los nombres y extensiones encontrados. La búsqueda de nombres termina antes de abrir o descargar el documento. Para leer un PDF o archivarlo usa las herramientas de procesamiento y su aprobación vigente para ese perfil.
