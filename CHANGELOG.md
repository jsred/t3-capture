# Cambios

## [0.5.2] - 2026-12-23

### Agregado

- En **Focused Work**, usá el lápiz para editar el texto de un mensaje pendiente sin perder las capturas, su lugar en la cola ni el borrador que estás escribiendo.
- Usá la papelera para eliminar un solo mensaje con confirmación. Mientras editás o decidís si eliminarlo, ese mensaje espera y los anteriores pueden seguir enviándose.

## [0.5.1] - 2026-12-22

### Cambiado

- Los desplegables del compositor y de Ajustes abren un menú con el estilo de la extensión, en claro y en oscuro. Se manejan con el mouse o el teclado, y podés escribir las primeras letras para saltar a una opción.
- Los proyectos del compositor aparecen en orden alfabético. Se sigue recordando el último que usaste.

## [0.5.0] - 2026-12-13

### Agregado

- Abrí **Focused Work** en una ventana independiente y elegí un hilo nuevo o existente. Enviá mensajes y capturas al mismo hilo sin volver a elegir el destino.
- Sumá capturas al borrador desde el navegador. Alterná entre **Escribir** y **Vista previa** para revisar el mensaje completo y usá **Abrir en T3** para consultar el hilo sin cerrar el editor.
- Pausá la cola y ordená los mensajes pendientes arrastrándolos o con las flechas. Al volver al mismo hilo, se conservan el orden y la pausa.

## [0.4.0] - 2026-12-10

### Agregado

- Reuní varios elementos, áreas o vistas, incluso de distintas pestañas, en un solo mensaje de T3.
- Prepará una cola de mensajes con instrucciones y capturas propias para un hilo existente. Los mensajes con imágenes esperan a que el hilo quede libre.
- Consultá el avance, reintentá el envío o cancelá los pendientes desde **Colas de T3** después de cerrar el compositor.

## [0.3.1] - 2026-12-09

### Agregado

- Filtrá los hilos existentes por **No settled**, **Settled** o **Todos**. El selector muestra **No settled** por defecto.
- Elegí **En cola** o **Steer** al enviar un mensaje sin imágenes a un hilo existente. Con imágenes, T3 decide la entrega automáticamente.

## [0.3.0] - 2026-11-25

### Agregado

- Creá una tarjeta en una lista de Trello o una página en una base de datos de Notion desde el compositor. Podés incluir la descripción, las imágenes y el contexto que elijas.
- Conectá cada servicio desde Ajustes y abrí el ticket desde el compositor después de crearlo.
- Retomá los adjuntos pendientes de Trello sobre la misma tarjeta al reabrir el compositor. Si la descripción supera el límite de Trello, el texto completo va en un adjunto.
- Recuperá el enlace de una página que Notion guardó aun cuando el servidor devolvió un error al responder.

### Corregido

- Un límite de captura en cero omite la sección correspondiente de interacciones, consola o red.

En Firefox, la actualización declara el uso de credenciales para conectar los servicios.

## [0.2.2] - 2026-11-16

### Agregado

- Enviá capturas y contexto de la página a un hilo existente desde el compositor.
- Buscá hilos por título y proyecto, cargá más resultados o incluí todos los proyectos y Scratch.
- Conservá el modelo, los permisos y el workspace del hilo elegido. Este envío requiere conexión directa a su dispositivo.

### Corregido

- Un error al guardar preferencias después de un envío exitoso ya no permite reenviar la misma captura por accidente.
- Cambiar entre hilo nuevo y existente conserva los errores de conexión y mantiene deshabilitados los destinos sin cargar.

[0.5.2]: https://github.com/jsred/t3-capture/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/jsred/t3-capture/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/jsred/t3-capture/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/jsred/t3-capture/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/jsred/t3-capture/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/jsred/t3-capture/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/jsred/t3-capture/compare/v0.2.1...v0.2.2
