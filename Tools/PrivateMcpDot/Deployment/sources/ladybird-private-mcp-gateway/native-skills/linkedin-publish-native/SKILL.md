---
name: linkedin-publish-native
description: "Publica un borrador de newsletter únicamente cuando el usuario pide publicarlo y el permiso lo permite."
enabled: true
matches:
  - "https://www.linkedin.com/*"
---

Consulta manage_linkedin_publishing y selecciona el perfil elegido con list_containers y list_tabs. Si el modo es read_only, solicita el cambio por su enlace de configuración. Si es approval, abre open_tab_review en la pestaña del editor para que el usuario revise y publique. Si es full y el usuario pidió publicar explícitamente, comprueba el título, el cuerpo y la newsletter en el editor con get_page_snapshot. Usa los botones Siguiente y Publicar observados en la interfaz y verifica después la URL del artículo y el estado publicado. Ante un resultado incierto consulta el estado antes de reintentar. Conserva el enlace público del artículo para la respuesta.
