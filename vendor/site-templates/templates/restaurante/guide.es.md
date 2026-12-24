## Plantilla Restaurante o café
Secciones, en orden: portada (`top`), nuestra cocina (`about`), menú (`menu`), horario y ubicación (`visit`), galería (`gallery`), reservas y contacto (`contact`).

### Agregar o cambiar un plato
Cada plato es un `<li class="card">` dentro de `<ul class="cards">` en la sección `menu`: nombre en `<h3>`, precio opcional en `<span class="card__price">` (tal como lo escriba el dueño, por ejemplo `₡4 500`) y los ingredientes en `<p>`. Para agregar uno, copie un `<li>` completo. Precios solo los que dé el dueño; si cambian seguido, sugiérale no ponerlos.

### Horario
El horario está en la sección `visit`, en el bloque `ld+json` (`openingHoursSpecification`) y en `/llms.txt`. La etiqueta "Abierto ahora" lo lee del atributo `data-hours` de `<p class="open-now">`: si cambia el horario, actualice los cuatro lugares.
