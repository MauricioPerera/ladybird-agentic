---
name: linkedin-newsletter-metrics-native
description: "Consulta vistas, apertura e interacciones de las ediciones de una newsletter."
enabled: true
matches:
  - "https://www.linkedin.com/*"
container_ids:
  - "personal"
---

En Personal abre el panel de la newsletter que indique el usuario siguiendo los enlaces visibles del perfil o del feed. Usa get_page_snapshot para localizar las ediciones y sus controles de estadísticas. Abre las estadísticas de cada edición solicitada y lee sus valores con get_page_markdown. Conserva título, URL del artículo, vistas, apertura y desglose de interacciones. Un dato ausente queda sin dato. Usa el enlace de cada artículo en las referencias. Regresa al listado sin modificar publicaciones.
