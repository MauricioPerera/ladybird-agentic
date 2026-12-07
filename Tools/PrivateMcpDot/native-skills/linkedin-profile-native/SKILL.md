---
name: linkedin-profile-native
description: "Consulta perfiles de LinkedIn a partir del enlace del usuario."
enabled: true
matches:
  - "https://www.linkedin.com/*"
container_ids:
  - "personal"
---

Usa list_tabs y el perfil Personal. Para el perfil propio sigue el enlace del menú de LinkedIn. Para otro perfil usa la URL indicada por el usuario en navigate o open_tab. Verifica perfil, origen y URL tras navegar. Lee con get_page_markdown o get_page_snapshot. LinkedIn puede registrar la visita. La consulta es de lectura.
