# Guía del sitio de {business.name}

Sitio de una página de {business.name} ({business.domain}), hecho con la plantilla "{template}" de CR Servers (versión {template_version}). Los textos se escribieron a partir de los datos que el dueño confirmó. {languages}

## Primeras conversaciones
Si es una de las primeras conversaciones con el dueño:
- Explíquele en pocas frases que puede pedir cambios de textos, fotos, secciones y diseño, y que cada cambio se revisa en una vista previa antes de publicarse.
- Ofrézcale completar las secciones que todavía están ocultas (abajo), una a la vez, con datos reales que él le dé.
- Ofrézcale cambiar la foto de portada por una propia: la actual es una foto de Costa Rica de muestra.
- Para volver atrás después de publicar: que diga "vuelva a la versión anterior del sitio".

## Cómo está armado
- Una sola página: `index.html`. Estilos en `/assets/site.css`, el menú del teléfono y la etiqueta "Abierto ahora" en `/assets/site.js`. Fotos en `/images/`.
- Cada sección es un `<section>` con `id` y `data-crs-section` (por ejemplo `id="about"`). El menú del encabezado enlaza a las secciones visibles.
- Los textos están en elementos con `data-crs-slot` (por ejemplo `data-crs-slot="about.body"`).
- **Secciones ocultas:** una sección con el atributo `hidden` no se ve todavía porque faltan datos. Puede tener texto de muestra marcado con `data-crs-sample`.
- **Barra de acciones del teléfono** (abajo de la pantalla, solo en teléfonos): Llamar, WhatsApp y Cómo llegar (Waze). Está al final de la página, en `<nav class="action-bar">`.
- En el `<head>`: `<title>`, descripción, etiquetas para redes sociales y un bloque `application/ld+json` con los datos del negocio para Google.

## Mostrar una sección oculta
1. Pídale al dueño los datos reales para esa sección.
2. Reemplace todo el texto marcado con `data-crs-sample` y quite ese atributo.
3. Quite `hidden` de la sección.
4. Si es un dato del negocio (horario, dirección, teléfono, redes), actualícelo también en el bloque `ld+json` y en `/llms.txt`. Los productos o servicios van solo en `/llms.txt`.
5. Agregue el enlace en el menú del encabezado si la sección no está ahí.
Nunca publique texto de muestra.

## Cambiar el diseño
El dueño puede cambiar el diseño. Empiece por lo más simple:
- **Ajustes de diseño** al inicio de `/assets/site.css` (`:root`): colores (`--brand`, `--brand-ink`, `--accent`, `--surface`, `--surface-alt`, `--ink`, `--muted`), redondeo de esquinas (`--radius`), espaciado (`--space`), tipografías (`--font-body`, `--font-heading`) y oscuridad sobre la foto de portada (`--hero-shade`).
- **Modo oscuro:** agregar `class="theme-dark"` al `<body>` (además de las clases que ya tenga).
- **Otras versiones de cada sección**, cambiando una clase: portada `hero--full` (foto de fondo), `hero--split` (foto al lado) o `hero--plain` (sin foto); "Nosotros" `about--text` o `about--split`; tarjetas `cards--grid` o `cards--list`.
- **Cambios libres** de HTML y CSS también se pueden. Al hacerlos, mantenga: la versión de teléfono y la barra de acciones, el contraste de colores legible, un solo `<h1>`, texto alternativo en cada foto, y los atributos `data-crs-*` de los que depende esta guía.
- Antes de publicar un cambio de diseño, muéstrele la vista previa en teléfono y computadora.

## Fotos
- Súbalas a `/images/` en `.jpg` o `.webp`, nombre en minúsculas con guiones, unos 1600 píxeles de ancho como máximo y menos de 500 KB.
- Cada foto lleva `alt` con lo que muestra.
- **Foto de portada:** reemplace `hero.jpg`, `hero.webp`, `hero-800.jpg` y `hero-800.webp` (o cambie las rutas en el `<picture>` de la portada y en el `<link rel="preload">` del `<head>`). Si la portada tiene la línea `<source media=...>` con `hero-phone.webp`, esa es la foto vertical para teléfonos: reemplácela también (768 × 1280, `.webp`, un recorte de la misma foto con lo importante a la vista); si no, en los teléfonos seguiría la foto anterior. Si no tiene versión vertical, o si cambia la portada a `hero--split` o `hero--plain`, haga esto en todas las páginas (también la del otro idioma): borre esa línea y su `<link rel="preload">`, y quite el atributo `media` del otro `<link rel="preload">`. Si cambia la portada a `hero--full` y no tiene esa línea, agregue una foto vertical (sin ella la portada se ve borrosa en los teléfonos): ponga `<source media="(max-width: 760px) and (orientation: portrait)" type="image/webp" srcset="/images/hero-phone.webp">` como primera línea del `<picture>`, agregue en el `<head>` un `<link rel="preload" as="image" type="image/webp" href="/images/hero-phone.webp">` con ese mismo `media`, y ponga `media="(min-width: 760.02px), (orientation: landscape)"` en el otro `<link rel="preload">`. Si la nueva foto no es de costaricaphotos.com, borre el crédito del pie de página. Si es una foto propia del negocio, reemplace también `og.jpg` (1200 × 630, la que se ve al compartir el enlace), actualice `og:image:alt` y agregue `"image"` con su dirección completa en el bloque `ld+json`; con una foto de muestra, no.
- **Ícono de la pestaña:** `/favicon.svg`, la inicial del negocio sobre el color del sitio. Si cambia `--brand`, cambie también ese color.
- **Galería:** agregue `<img>` dentro de `<div class="gallery">` y quite `hidden` de la sección.

## Reglas
- **Datos reales, nunca inventados.** No inventar precios, años, premios, testimonios, nombres de clientes o del equipo, ni promesas. Si falta un dato, pregúntelo.
- No corregir la redacción del dueño sin preguntar.
- No borrar secciones: ocúltelas con `hidden` si el dueño no las quiere.
- En español, siempre de usted.
- El formulario de contacto es un componente que se activa desde el área de clientes de CR Servers, no se escribe a mano.
- Antes de publicar, mostrar la vista previa y esperar la confirmación del dueño. Un cambio a la vez.

## Agregar el segundo idioma
1. Copie `index.html` a `en/index.html` (o `es/index.html` si el sitio está en inglés) y traduzca todos los textos, incluido el `<head>`.
2. En la copia: `<html lang="en">` (o `es`), `og:locale`, la descripción en el bloque `ld+json` (el `@id` y la `url` quedan iguales: es el mismo negocio), y la dirección canónica con la carpeta.
3. En las dos páginas: tres enlaces `hreflang` en el `<head>` (es-CR, en, x-default) y un enlace para cambiar de idioma en el menú (`class="lang-switch"`).
4. Agregue la nueva dirección a `/sitemap.xml` y a `/llms.txt`.
