# Ladybird Agentic · Conocimiento del proyecto

El punto de partida es la pregunta que querés resolver. Cada enlace al código fija una revisión. Para seguir un incidente de WhatsApp empezá por la fila que corresponde al mensaje y comprobá las etapas en orden.

| Pregunta | Entrada |
| --- | --- |
| ¿Qué componente controla el navegador y qué permisos necesita? | [Navegador y control del agente](./architecture/navegador.md) |
| ¿Qué métodos y sesiones admite cada variante? | [Protocolo por revisión](./architecture/variantes.md) |
| ¿Ya hay una herramienta para esta acción? | [Catálogo MCP, herramientas y métodos](./architecture/catalogo.md) |
| ¿Qué acepta y qué puede cambiar cada operación? | [Argumentos, permisos, efectos y errores](./architecture/operaciones.md) |
| ¿Puedo reutilizar un flujo, una habilidad o una aplicación? | [Automatización y extensiones](./architecture/automatizacion.md) |
| ¿Qué permanece al cerrar una pestaña o reiniciar? | [Perfiles, cookies e IndexedDB](./architecture/persistencia.md) |
| ¿Dónde termina una descarga y cómo pasa a otro proceso? | [Artefactos, medios y ejecución aislada](./architecture/artefactos.md) |
| ¿Cómo se reanuda una descarga o termina una grabación? | [Descargas, segmentos y grabación](./architecture/transferencias.md) |
| ¿Quién autoriza, suscribe y entrega a Dot? | [Conector y suscripciones](./architecture/dot.md) |
| ¿Qué acceso sigue vigente y qué debe aprobar una persona? | [OAuth, segundo factor y aprobación](./architecture/identidad.md) |
| ¿Qué pasó entre recibir un mensaje y la actividad de Dot? | [Ruta por origen, tipo y evidencia](./architecture/whatsapp.md) |
| ¿Llegó cada mensaje a la suscripción correcta? | [Cotejo de origen, recibo, actividad y efecto](./architecture/seguimiento.md) |
| ¿Por qué un audio puede estar guardado sin transcripción? | [Archivos, audio y Folio](./architecture/archivos.md) |
| ¿Qué revisión y qué servicio estoy mirando? | [Despliegue y límites con Pioneros](./architecture/hostinger.md) |
| ¿Qué archivo se instala en cada proceso? | [Mapa de 269 asignaciones](./data_models/servicios.md) |
| ¿Cómo valido un cambio? | [Procedimiento y límites de prueba](./validacion.md) |

## Contratos KDD

- [Catálogo y modos](./contracts/catalogo.md)
- [Evidencia por mensaje y generación](./contracts/seguimiento.md)
- [Identidad y autorización humana](./contracts/identidad.md)
- [Transferencias nativas](./contracts/transferencias.md)
- [Persistencia y aislamiento](./contracts/persistencia.md)
- [Variantes de MCP](./contracts/variantes.md)
- [Operaciones individuales](./contracts/operaciones.md)
- [Operaciones del navegador y del host](./contracts/nativo.md)
- [Rutas de eventos](./contracts/eventos.md)
- [Entrega, archivos y recuperación](./contracts/entrega.md)
- [Archivos de servicio](./contracts/servicios.md)
- [Integridad de las fuentes](./contracts/trazabilidad.md)
- [Inventario independiente de obligaciones](./contracts/verificacion.md)

El alcance de este mapa es la funcionalidad del fork Agentic y su integración privada. La documentación del motor de Ladybird se enlaza desde los nodos correspondientes. El conocimiento de una revisión no implica que esté desplegada en una cuenta concreta.
