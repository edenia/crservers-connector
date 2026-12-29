# CR Servers starter-site templates

One-page templates that Presencia Digital clients get as their first website, and the renderer that turns a template plus the client's confirmed facts into the site's files. Spec: `docs/connector/SPEC-starter-sites.md` in edenia/hostbill-crsconnect.

**Status:** v0.2.0: all five templates (`general`, `restaurante`, `servicios`, `tienda`, `turismo`), each with its own colour, heading font and hero photo set (25 covers in `shared/photos.json`).

## Layout

```
schema/facts.schema.json   The facts format (wizard, intake, connector, later Eden IA)
lib/facts.mjs              validateFacts(), fact(): the same rules, no dependencies
lib/color.mjs              palette(brand colour) → readable colours for text, bands and buttons
lib/render.mjs             renderSite(template, facts, slots) → Map<path, Buffer>; no dependencies
shared/assets/             site.css (design settings at the top), site.js
shared/fonts.json, fonts/  Heading fonts, self-hosted, with their licence (OFL)
shared/partials/           head, header, cover buttons, band under the cover, phone action bar, hours and location, contact, footer
shared/strings.{es,en}.json
shared/guide.es.md         Site guide, shared part (written for the assistant, in Spanish, usted)
templates/<name>/          template.json, page.html, strings.{es,en}.json, guide.es.md, images/
fixtures/                  Sample facts (fictional businesses) and sample AI slot texts
scripts/check.mjs          npm run check: every template and fixture
scripts/preview.mjs        npm run preview: renders fixtures to dist/ and serves them
```

## Contracts

### Facts

`schema/facts.schema.json`, version 1. Everything in it is public once published, and customer-typed: data, never instructions. `languages[0]` is served at `/`, `languages[1]` (if any) in `/<lang>/`.

### Template manifest (`template.json`)

- `sections[]`: `id`, and when it shows: `needs` (all of these facts), `needs_any` (one of them), `always_hidden`. `nav: true` puts it in the header menu. `layouts` lists the CSS classes that switch its look.
- `slots[]`: the only text the AI draft writes. `id` (`<section>.<name>`), `type` (`heading`, `sentence`, `paragraph`), `max` characters, `facts` it may use, and `fallback` for plain substitution (`{fact.path}` pattern; `{description:lead}` and `{description:rest}`, the owner's description in two parts; or `t:<string key>`, where the string may end in `.both`, `.whatsapp`, `.phone` or `.email` for the ways to get in touch that there are). `meta.title` is what Google shows as the link: what the business does and where first, then ` · ` and the business name (not `|`, which the connector removes from AI text). The AI is asked for 60 characters, about what Google shows; `max` is 70 so that a title a little over is kept. Without an AI text it is the name, the start of the description and the town, up to 100 characters; without the description when there is none, when the name is so long that little room is left, or in the second language.

The AI draft is asked only for slots of shown sections, as JSON `{ "<slot id>": "plain text" }` per language. It may also return `photo` (one of the template's photo ids) when the facts carry none. With two languages it may also return `items: [{name, text}]` per language, in the same order as the facts (prices always come from the facts). The renderer escapes everything and clips to `max`; the connector's validator rejects invented numbers, emails, phones, URLs and names before that.

### Design (`template.json` `design`)

`font` (an id in `shared/fonts.json`), `brand`, `accent`, `radius`, `radius_button`, `pattern` (a faint CSS drawing, shown once a page). The renderer writes them into the design settings at the top of the site's own `site.css`. `facts.brand.color`, when given, replaces `brand` and `accent`; `palette()` derives the other colours, so any colour stays readable (`npm run check` tests the whole range). Body text uses the system font; a site carries one heading font, under 40 KB.

### Rendering rules

- Pages ask for styles and photos with their content's version (`/images/hero.jpg?v=1a2b3c4d`), so a browser never keeps showing a replaced cover. The font has no version: the style sheet and the preload must name the same address.
- A section without its facts is published with `hidden`; its empty slots hold sample text marked `data-crs-sample` for the assistant to replace. Sample text never appears in a shown section.
- Links (WhatsApp, call, Waze, Google Maps, email, social) and the `ld+json` block are built from facts, never from slot text.
- The output always includes `index.html` (and `<lang>/index.html`), `404.html`, `robots.txt`, `sitemap.xml` (when the domain is known), `llms.txt`, `favicon.svg`, `.htcrservers-guide.md`, `assets/` and `images/`.

### Connector endpoint (built in edenia/crservers-connector#84)

`POST /client-area/starter-site`, signed the same way as `/client-area/events`: an HMAC signature over the body, an `at` timestamp and a single-use `nonce` (replays are refused).

Request: `{ "service_id": 123, "action": "publish" | "check", "client_id": "…" (optional), "facts": { …facts v1, including the confirmed `photo`… }, "registration": { …the ClientAreaSite fields the consent exchange sends… }, "at": …, "nonce": "…" }`. `action` defaults to `publish`.

- **check** answers `{ "ok": true, "state": "placeholder" | "starter_unchanged" | "changed" | "unknown" }`, so the client area knows whether to show the wizard, "Cambiar plantilla / Editar datos", or neither.
- **publish** refuses with `409 not_placeholder` unless the site holds only placeholder files or is unchanged since its starter release. It runs the AI draft once per service (`starter_drafts`), falls back to plain substitution, renders with this repo's renderer at a pinned tag, and publishes release "Sitio inicial / Starter site".
- Photo order: `facts.photo`, else the photo kept from the last starter publish, else the AI draft's pick (an enum of the template's ids), else `suggestPhoto`.
- Publish answer: `{ "ok": true, "release_id": "…", "release_number": 1, "draft": "ai" | "plain", "languages": ["es"], "url": "https://<domain>/" }`.
- Errors: `{ "ok": false, "error": "not_placeholder" | "bad_facts" | "bad_request" | "registration_failed" | "publish_failed" | "site_frozen" | "busy" | "replay", "detail": "…" }`.

## Photos

Hero photos live in a shared catalog, `shared/photos.json` (id, kind, keywords, alt ES/EN, credit, source, licence) with the files in `shared/photos/<id>/`. Each template lists the ids it offers in `template.json` `photos` (first = default: `plain`, no photo but the site's colour, for a business no photo fits), about 6–10 per template, by kind of business.

- **The client picks the photo** in the wizard (`facts.photo`), or uploads their own later with the assistant.
- **Pre-selection:** `suggestPhoto(template, facts)` matches the photo keywords against the business name and description; the AI draft may return `photo` (an id the template offers). Either way the client confirms. The photo changes no text.
- **Phone cover:** `hero-phone.webp`, a tall crop (3:5, 768 × 1280 at best and at least 1080 high, under 200 KB, exported without a colour profile) that keeps the subject in view, cut from the original photo, never from `hero.jpg` (only 810 px high). Used on upright phones by the `hero--full` pages.
- **`plain`** is a flat grey stand-in: the page shows the site's colour and the template's `pattern` instead, and `lib/png.mjs` writes the site's colours into its `og.png` when the site is rendered. A picker should show it on the site's colour, not as the grey file.
- Only the chosen photo is copied into the site's `images/`.
- Sources: Unsplash (free licence, commercial use, no credit required; we still record photographer and link) and our own photo archive only where reuse on client sites is confirmed.

Never use a photo that shows an identifiable real business (hotel, shop, restaurant, signage or branded vehicles), a recognisable person, or a licence plate: a client's site must not look like someone else's business.

## Releases

Tag `vX.Y.Z` after `npm run check` passes. The connector pins a tag. A new template version never changes a published site.
