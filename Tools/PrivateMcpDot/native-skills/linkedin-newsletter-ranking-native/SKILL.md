---
name: linkedin-newsletter-ranking-native
description: "Recorre las ediciones de una newsletter y compara sus estadísticas con cobertura comprobada."
enabled: true
matches:
  - "https://www.linkedin.com/*"
container_ids:
  - "personal"
---

Consulta con read_skill la skill linkedin-newsletter-metrics-native. Recorre el catálogo de ediciones con scroll, click y get_page_snapshot, incluyendo Ver más o páginas siguientes cuando existan. Deduplica por URL de artículo. Consulta las estadísticas de cada edición y ordena por vistas. Informa cuántas ediciones examinaste y si quedó parte del catálogo pendiente. Para un top 10 incluye apertura, interacciones y enlace de artículo de cada resultado. Mantén el perfil Personal durante todo el recorrido.
