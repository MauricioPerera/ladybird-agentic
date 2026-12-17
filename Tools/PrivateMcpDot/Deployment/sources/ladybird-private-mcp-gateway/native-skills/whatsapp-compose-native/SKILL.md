---
name: whatsapp-compose-native
description: "Escribe un borrador en el chat propio y entrega la revisión en vivo al usuario."
enabled: true
matches:
  - "https://web.whatsapp.com/*"
---

Selecciona el perfil solicitado y una sola pestaña WhatsApp con list_tabs. Localiza el chat propio mediante las señales de la interfaz y verifica la cuenta. Abre ese chat con click. Revisa si el cuadro ya contiene un borrador y conserva cualquier texto distinto. Escribe el texto pedido con type_text y verifica su contenido con get_page_snapshot. Usa open_tab_review con container_id y tab_id para entregar el enlace privado de esa sola pestaña. La escritura del borrador termina con la vista previa lista. El usuario edita y pulsa Enviar en el visor.

En approval usa type_text directamente con ref del textbox del chat propio. No uses eval_js, Enter ni botones: el usuario realiza el envio en open_tab_review. En full solo envia si el usuario lo ha solicitado.
