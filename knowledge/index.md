# Ladybird Agentic · Conocimiento del proyecto

El punto de partida es la pregunta que querés resolver. Cada enlace al código fija una revisión. Para seguir un incidente de WhatsApp empezá por la fila que corresponde al mensaje y comprobá las etapas en orden.

| Pregunta | Entrada |
| --- | --- |
| ¿Qué componente controla el navegador y qué permisos necesita? | [Navegador y control del agente](./architecture/navegador.md) |
| ¿Ya hay una herramienta para esta acción? | [Catálogo MCP, herramientas y métodos](./architecture/catalogo.md) |
| ¿Puedo reutilizar un flujo, una habilidad o una aplicación? | [Automatización y extensiones](./architecture/automatizacion.md) |
| ¿Dónde termina una descarga y cómo pasa a otro proceso? | [Artefactos, medios y ejecución aislada](./architecture/artefactos.md) |
| ¿Quién autoriza, suscribe y entrega a Dot? | [Conector y suscripciones](./architecture/dot.md) |
| ¿Qué pasó entre recibir un mensaje y la actividad de Dot? | [Ruta por origen, tipo y evidencia](./architecture/whatsapp.md) |
| ¿Por qué un audio puede estar guardado sin transcripción? | [Archivos, audio y Folio](./architecture/archivos.md) |
| ¿Qué revisión y qué servicio estoy mirando? | [Despliegue y límites con Pioneros](./architecture/hostinger.md) |
| ¿Qué archivo se instala en cada proceso? | [Mapa de 269 asignaciones](./data_models/servicios.md) |
| ¿Cómo valido un cambio? | [Procedimiento y límites de prueba](./validacion.md) |

## Contratos KDD

- [Catálogo y modos](./contracts/catalogo.md)
- [Operaciones del navegador y del host](./contracts/nativo.md)
- [Rutas de eventos](./contracts/eventos.md)
- [Entrega, archivos y recuperación](./contracts/entrega.md)
- [Archivos de servicio](./contracts/servicios.md)
- [Integridad de las fuentes](./contracts/trazabilidad.md)
- [Inventario independiente de obligaciones](./contracts/verificacion.md)

El alcance de este mapa es la funcionalidad del fork Agentic y su integración privada. La documentación del motor de Ladybird se enlaza desde los nodos correspondientes. El conocimiento de una revisión no implica que esté desplegada en una cuenta concreta.
