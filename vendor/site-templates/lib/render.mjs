// Renders a starter site from a template, the client's confirmed facts and the slot texts (AI draft or
// plain substitution). No dependencies: the connector bundles this file from a pinned tag of this repo.
//
// Template syntax (templates are ours; facts and slot texts are customer data and always escaped):
//   {{> name}}                     shared partial from shared/partials/name.html
//   <!--crs:each items-->…<!--crs:end-->   repeated per item; inside: {{i:name}} {{i:text}} {{i:price}} {{i:sample}}
//                                  and <!--crs:ifi price-->…<!--crs:fii-->
//   <!--crs:if COND-->…<!--crs:fi-->   kept when COND holds (a fact path, "bilingual", "any_contact", "map",
//                                  "hours", "social"); "!COND" negates. Not nested.
//   data-crs-slot="ID">{{s:ID}}<   slot text, or the sample text plus data-crs-sample when there is none
//   {{st:ID}}                      slot text or its fallback, empty if none (for <title>, meta)
//   {{f:path}} {{t:key}} {{u:kind}} {{hidden:section}} {{x:block}} {{lang}} {{locale}} {{year}} {{prefix}}

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { validateFacts, fact } from './facts.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

// Braces are escaped too: customer text is inserted before the template-token pass, so a fact or slot
// holding "{{…}}" must never be read as template syntax.
export const escapeHtml = (s) =>
  String(s).replace(/[&<>"'{}]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '{': '&#123;', '}': '&#125;' })[c]);

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** Loads a template: its manifest, page, strings per language (shared merged under template), assets. */
export function loadTemplate(name, root = ROOT) {
  const dir = join(root, 'templates', name);
  const manifest = readJson(join(dir, 'template.json'));
  const strings = {};
  for (const lang of ['es', 'en']) {
    strings[lang] = { ...readJson(join(root, 'shared', `strings.${lang}.json`)), ...readJson(join(dir, `strings.${lang}.json`)) };
  }
  const partials = {};
  for (const f of readdirSync(join(root, 'shared', 'partials'))) partials[f.replace(/\.html$/, '')] = readFileSync(join(root, 'shared', 'partials', f), 'utf8');
  const catalog = readJson(join(root, 'shared', 'photos.json')).photos;
  const photos = (manifest.photos ?? []).map((id) => {
    const ph = catalog.find((c) => c.id === id);
    if (!ph) throw new Error(`${name}: photo ${id} is not in shared/photos.json`);
    return ph;
  });
  if (!photos.length) throw new Error(`${name}: template.json lists no photos`);
  return {
    name,
    dir,
    root,
    manifest,
    photos,
    strings,
    partials,
    page: readFileSync(join(dir, 'page.html'), 'utf8'),
    guide: readFileSync(join(root, 'shared', 'guide.es.md'), 'utf8') + '\n' + readFileSync(join(dir, 'guide.es.md'), 'utf8'),
  };
}

const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * The hero photo to pre-select for these facts: the template photo whose keywords appear most often in the
 * business name and description; the template's first photo when none match. The client confirms it.
 */
export function suggestPhoto(tpl, facts) {
  const text = ` ${fold(`${facts.business.name} ${facts.business.description ?? ''}`).replace(/[^a-z0-9]+/g, ' ')} `;
  let best = tpl.photos[0];
  let bestScore = 0;
  for (const ph of tpl.photos) {
    const score = (ph.keywords ?? []).filter((k) => text.includes(` ${k} `) || text.includes(` ${k}s `) || text.includes(` ${k}es `)).length;
    if (score > bestScore) [best, bestScore] = [ph, score];
  }
  return best.id;
}

/** `facts.photo` when the client uploaded their own cover photo; its files come with the render call (`ownPhoto`). */
export const OWN_PHOTO = 'own';
/** The files of a cover photo, ours or the client's, under images/. */
export const PHOTO_FILES = ['hero.jpg', 'hero.webp', 'hero-800.jpg', 'hero-800.webp', 'og.jpg'];

/** The photo the site uses: the client's own, the one in the facts if the template offers it, else the template's first. */
export function chosenPhoto(tpl, facts) {
  if (facts.photo === OWN_PHOTO) {
    // Nobody described the photo: its alt text says whose it is and claims nothing about what it shows.
    const alt = (lang) => tpl.strings[lang].own_photo_alt.replace('{business.name}', () => facts.business.name);
    return { id: OWN_PHOTO, alt: { es: alt('es'), en: alt('en') }, credit: null };
  }
  return tpl.photos.find((p) => p.id === facts.photo) ?? tpl.photos[0];
}

/** Whether a section has the facts it needs (all of `needs`, and one of `needs_any` when given). */
export function sectionShown(section, facts) {
  if (section.always_hidden) return false;
  const all = (section.needs ?? []).every((p) => fact(facts, p) !== undefined);
  const any = !section.needs_any || section.needs_any.some((p) => fact(facts, p) !== undefined);
  return all && any;
}

/** Fills "{business.name} en {location.area}" from facts; null if a referenced fact is missing. */
function interpolate(pattern, facts) {
  let missing = false;
  const out = pattern.replace(/\{([a-z_.]+)\}/g, (_, p) => {
    const v = fact(facts, p);
    if (typeof v !== 'string') missing = true;
    return typeof v === 'string' ? v : '';
  });
  return missing ? null : out;
}

/** Plain substitution: each slot's fallback, filled from facts. Used when there is no AI draft. */
export function fallbackSlots(tpl, facts, lang) {
  const out = {};
  for (const slot of tpl.manifest.slots) {
    if (!slot.fallback) continue;
    const pattern = slot.fallback.startsWith('t:') ? tpl.strings[lang][slot.fallback.slice(2)] : slot.fallback;
    if (typeof pattern !== 'string') continue;
    const v = interpolate(pattern, facts);
    if (v !== null && v.trim()) out[slot.id] = clip(v.trim(), slot.max);
  }
  return out;
}

const clip = (s, max) => {
  const chars = [...s];
  if (chars.length <= max) return s;
  const cut = chars.slice(0, max).join('');
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.–-]+$/, '') + '…';
};

/** Slot texts to use: the given texts for slots in shown sections, else fallbacks. Plain text only. */
export function resolveSlots(tpl, facts, lang, given = {}) {
  const fb = fallbackSlots(tpl, facts, lang);
  const shown = new Set(tpl.manifest.sections.filter((s) => sectionShown(s, facts)).map((s) => s.id));
  const out = {};
  for (const slot of tpl.manifest.slots) {
    if (!shown.has(slot.id.split('.')[0])) continue;
    const g = given[slot.id];
    const v = typeof g === 'string' && g.trim() ? clip(g.replace(/\s+/g, ' ').trim(), slot.max) : fb[slot.id];
    if (v) out[slot.id] = v;
  }
  return out;
}

const DAY_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function digits(e164) {
  return e164.replace(/[^0-9]/g, '');
}

function prettyPhone(e164) {
  const d = digits(e164);
  if (d.startsWith('506') && d.length === 11) return `+506 ${d.slice(3, 7)} ${d.slice(7)}`;
  return `+${d}`;
}

/** URLs built from facts (never from slot texts). */
function urls(facts, lang, strings, ctx) {
  const c = facts.contact ?? {};
  const loc = facts.location ?? {};
  const hasPoint = typeof loc.lat === 'number';
  const place = hasPoint ? `${loc.lat},${loc.lon}` : [loc.address, loc.area, 'Costa Rica'].filter(Boolean).join(', ');
  const msg = (strings.whatsapp_message ?? '').replace('{business.name}', facts.business.name);
  const base = facts.business.domain ? `https://${facts.business.domain}` : '';
  return {
    base,
    whatsapp: c.whatsapp ? `https://wa.me/${digits(c.whatsapp)}?text=${encodeURIComponent(msg)}` : '',
    tel: c.phone ? `tel:${c.phone}` : c.whatsapp ? `tel:${c.whatsapp}` : '',
    mailto: c.email ? `mailto:${c.email}` : '',
    waze: hasPoint
      ? `https://waze.com/ul?ll=${loc.lat},${loc.lon}&navigate=yes`
      : loc.address || loc.area
        ? `https://waze.com/ul?q=${encodeURIComponent(place)}&navigate=yes`
        : '',
    gmaps: hasPoint || loc.address || loc.area ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}` : '',
    home: ctx.prefix ? `/${ctx.prefix}` : '/',
    alt: ctx.altPrefix === null ? '' : ctx.altPrefix ? `/${ctx.altPrefix}` : '/',
    canonical: `${base}${ctx.prefix ? `/${ctx.prefix}` : '/'}`,
    og_image: `${base}/images/og.jpg`,
  };
}

function hoursBlock(facts, strings) {
  const rows = [];
  for (const d of DAY_ORDER) {
    const spans = (facts.hours ?? []).filter((h) => h.days.includes(d)).map((h) => `${h.open}–${h.close}`);
    rows.push(
      `<div class="hours__row"><dt>${escapeHtml(strings[`day_${d}`])}</dt><dd>${spans.length ? escapeHtml(spans.join(', ')) : escapeHtml(strings.closed)}</dd></div>`,
    );
  }
  return `<dl class="hours__list">${rows.join('')}</dl>`;
}

/** "Lunes a viernes 08:00–17:00; sábado 08:00–12:00; domingo cerrado": days in a row with the same hours together. */
function hoursText(facts, strings, lang) {
  const day = (d, first) => (lang === 'es' && !first ? strings[`day_${d}`].toLowerCase() : strings[`day_${d}`]);
  const groups = [];
  for (const d of DAY_ORDER) {
    const text = facts.hours.filter((h) => h.days.includes(d)).map((h) => `${h.open}–${h.close}`).join(', ') || strings.closed.toLowerCase();
    const last = groups.at(-1);
    if (last?.text === text) last.to = d;
    else groups.push({ from: d, to: d, text });
  }
  return groups.map((g, i) => `${day(g.from, i === 0)}${g.to === g.from ? '' : ` ${strings.llms_to} ${day(g.to)}`} ${g.text}`).join('; ');
}

/** Tab icon: the business's initial on the site's colour. */
function favicon(facts) {
  const c = /[\p{L}\p{N}]/u.exec(facts.business.name.normalize('NFC'))?.[0] ?? '•';
  const initial = [...c.toUpperCase()].length === 1 ? c.toUpperCase() : c; // "ß" has a two-letter upper case
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="10" fill="#0f5c4d"/><text x="24" y="34" text-anchor="middle" font-family="system-ui,sans-serif" font-size="28" font-weight="700" fill="#fff">${escapeHtml(initial)}</text></svg>\n`;
}

const SOCIAL_LABEL = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', youtube: 'YouTube', linkedin: 'LinkedIn', x: 'X' };

function socialBlock(facts) {
  return (facts.social ?? [])
    .map((s) => `<li><a href="${escapeHtml(s.url)}" rel="me noopener" target="_blank">${escapeHtml(SOCIAL_LABEL[s.network])}</a></li>`)
    .join('');
}

/** schema.org data from confirmed facts only. */
function ldJson(tpl, facts, slots, u) {
  const loc = facts.location ?? {};
  const c = facts.contact ?? {};
  const data = {
    '@context': 'https://schema.org',
    '@type': tpl.manifest.schema_type,
    // One id and one address in both languages: it is the same business. An image only when
    // the cover is the client's own photo: a stock photo is not the business.
    ...(u.base ? { '@id': `${u.base}/#business` } : {}),
    name: facts.business.name,
    ...(slots['about.body'] || facts.business.description ? { description: slots['about.body'] ?? facts.business.description } : {}),
    ...(u.base ? { url: `${u.base}/` } : {}),
    ...(u.base && facts.photo === OWN_PHOTO ? { image: `${u.base}/images/hero.jpg` } : {}),
    ...(c.phone || c.whatsapp ? { telephone: c.phone ?? c.whatsapp } : {}),
    ...(c.email ? { email: c.email } : {}),
    ...(loc.address || loc.area
      ? { address: { '@type': 'PostalAddress', ...(loc.address ? { streetAddress: loc.address } : {}), ...(loc.area ? { addressLocality: loc.area } : {}), addressCountry: 'CR' } }
      : {}),
    ...(typeof loc.lat === 'number' ? { geo: { '@type': 'GeoCoordinates', latitude: loc.lat, longitude: loc.lon } } : {}),
    ...(facts.hours?.length
      ? {
          openingHoursSpecification: facts.hours.map((h) => ({
            '@type': 'OpeningHoursSpecification',
            dayOfWeek: h.days.map((d) => `https://schema.org/${{ mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' }[d]}`),
            opens: h.open,
            closes: h.close,
          })),
        }
      : {}),
    ...(facts.social?.length ? { sameAs: facts.social.map((s) => s.url) } : {}),
  };
  // </script> can't appear inside the JSON: escape "<".
  // Braces inside values are written as \u007b / \u007d so customer text can't look like template syntax.
  const json = JSON.stringify(data, (_, v) => (typeof v === 'string' ? v.replace(/\{/g, '\uE000').replace(/\}/g, '\uE001') : v))
    .replace(/</g, '\\u003c')
    .replace(/\uE000/g, '\\u007b')
    .replace(/\uE001/g, '\\u007d');
  return `<script type="application/ld+json">${json}</script>`;
}

function hreflang(facts, u, ctx) {
  if (facts.languages.length < 2) return '';
  const base = facts.business.domain ? `https://${facts.business.domain}` : '';
  const [main, second] = facts.languages;
  const code = (l) => (l === 'es' ? 'es-CR' : 'en');
  return [
    `<link rel="alternate" hreflang="${code(main)}" href="${escapeHtml(`${base}/`)}">`,
    `<link rel="alternate" hreflang="${code(second)}" href="${escapeHtml(`${base}/${second}/`)}">`,
    `<link rel="alternate" hreflang="x-default" href="${escapeHtml(`${base}/`)}">`,
  ].join('\n    ');
}

function condition(cond, facts, extra = {}) {
  const neg = cond.startsWith('!');
  const c = neg ? cond.slice(1) : cond;
  let v;
  if (c in extra) v = extra[c];
  else if (c === 'bilingual') v = facts.languages.length > 1;
  else if (c === 'any_contact') v = ['contact.whatsapp', 'contact.phone', 'contact.email'].some((p) => fact(facts, p) !== undefined);
  else if (c === 'actions') v = ['contact.whatsapp', 'contact.phone', 'location.lat', 'location.address', 'location.area'].some((p) => fact(facts, p) !== undefined);
  else if (c === 'map') v = ['location.lat', 'location.address', 'location.area'].some((p) => fact(facts, p) !== undefined);
  else v = fact(facts, c) !== undefined;
  return neg ? !v : v;
}

/**
 * The items in the page's language. With two languages the draft may give them translated (same order, names
 * and texts only; prices always come from the facts).
 */
function pageItems(facts, given) {
  const tr = Array.isArray(given) ? given : [];
  return (facts.items ?? []).map((it, i) => ({
    ...it,
    ...(typeof tr[i]?.name === 'string' && tr[i].name.trim() ? { name: tr[i].name.trim().slice(0, 80) } : {}),
    ...(typeof tr[i]?.text === 'string' && tr[i].text.trim() ? { text: tr[i].text.trim().slice(0, 300) } : {}),
  }));
}

/** One page in one language. */
export function renderPage(tpl, facts, lang, slots, ctx) {
  const strings = tpl.strings[lang];
  const u = urls(facts, lang, strings, ctx);
  let html = tpl.page;

  // Partials may include partials (two levels at most).
  for (let i = 0; i < 3 && /\{\{> /.test(html); i++) {
    html = html.replace(/\{\{> ([a-z0-9-]+)\}\}/g, (_, n) => {
      if (!(n in tpl.partials)) throw new Error(`unknown partial ${n}`);
      return tpl.partials[n];
    });
  }

  // Items: real ones, or one sample (its section is hidden then).
  html = html.replace(/<!--crs:each items-->([\s\S]*?)<!--crs:end-->/g, (_, block) => {
    const real = pageItems(facts, ctx.items);
    const list = real.length ? real : [{ name: strings['sample.item.name'] ?? '', text: strings['sample.item.text'] ?? '', _sample: true }];
    return list
      .map((it) =>
        block
          .replace(/<!--crs:ifi ([a-z]+)-->([\s\S]*?)<!--crs:fii-->/g, (_, k, inner) => (it[k] ? inner : ''))
          .replace(/\{\{i:(name|text|price)\}\}/g, (_, k) => escapeHtml(it[k] ?? ''))
          .replace(/\{\{i:sample\}\}/g, it._sample ? ' data-crs-sample' : ''),
      )
      .join('');
  });

  const hidden = new Set(tpl.manifest.sections.filter((s) => !sectionShown(s, facts)).map((s) => s.id));
  const photo = chosenPhoto(tpl, facts);
  const extra = { photo_credit: Boolean(photo.credit?.[lang]), has_nav: facts.languages.length > 1 || tpl.manifest.sections.some((sec) => sec.nav && !hidden.has(sec.id)) };

  // Innermost blocks first, so blocks may nest.
  const IF = /<!--crs:if (!?[a-z_.]+)-->((?:(?!<!--crs:if )[\s\S])*?)<!--crs:fi-->/g;
  for (let i = 0; i < 6 && IF.test(html); i++) {
    IF.lastIndex = 0;
    html = html.replace(IF, (_, cond, inner) => (condition(cond, facts, extra) ? inner : ''));
  }

  // A slot with text shows it. In a hidden section an empty slot holds sample text (marked, for the assistant
  // to replace); in a shown section it is left empty and hidden, so sample text never reaches visitors.
  html = html.replace(/data-crs-slot="([a-z0-9_.-]+)">\{\{s:\1\}\}</g, (_, id) => {
    if (slots[id]) return `data-crs-slot="${id}">${escapeHtml(slots[id])}<`;
    if (!hidden.has(id.split('.')[0])) return `data-crs-slot="${id}" hidden><`;
    return `data-crs-slot="${id}" data-crs-sample>${escapeHtml(strings[`sample.${id}`] ?? '')}<`;
  });
  const altLang = facts.languages.find((l) => l !== lang);

  html = html.replace(/\{\{([a-z_]+)(?::([a-z0-9_.-]+))?\}\}/g, (whole, kind, arg) => {
    switch (kind) {
      case 'f': {
        const v = fact(facts, arg);
        return typeof v === 'string' ? escapeHtml(v) : typeof v === 'number' ? String(v) : '';
      }
      case 't': {
        const s = strings[arg];
        if (typeof s !== 'string') throw new Error(`missing string ${lang}.${arg}`);
        return escapeHtml(s.replace(/\{([a-z_.]+)\}/g, (_, p) => (typeof fact(facts, p) === 'string' ? fact(facts, p) : '')));
      }
      case 'st':
        return escapeHtml(slots[arg] ?? '');
      case 'u':
        if (!(arg in u)) throw new Error(`unknown url ${arg}`);
        return escapeHtml(u[arg]);
      case 'hidden':
        return hidden.has(arg) ? ' hidden' : '';
      case 'x':
        if (arg === 'ldjson') return ldJson(tpl, facts, slots, u);
        if (arg === 'hreflang') return hreflang(facts, u, ctx);
        if (arg === 'hours') return hoursBlock(facts, strings);
        if (arg === 'hours_json') return escapeHtml(JSON.stringify(facts.hours ?? []));
        if (arg === 'social') return socialBlock(facts);
        if (arg === 'phone_pretty') return escapeHtml(prettyPhone(facts.contact?.phone ?? facts.contact?.whatsapp ?? ''));
        if (arg === 'whatsapp_pretty') return escapeHtml(prettyPhone(facts.contact?.whatsapp ?? ''));
        if (arg === 'hero_alt') return escapeHtml(photo.alt?.[lang] ?? '');
        if (arg === 'photo_credit') return escapeHtml(photo.credit?.[lang] ?? '');
        if (arg === 'nav')
          return tpl.manifest.sections
            .filter((sec) => sec.nav && !hidden.has(sec.id))
            .map((sec) => `<a href="#${sec.id}">${escapeHtml(strings[`nav_${sec.id}`] ?? sec.id)}</a>`)
            .join('\n      ');
        if (arg === 'body_class') return condition('actions', facts) ? 'has-action-bar' : '';
        if (arg === 'alt_lang_label') return altLang ? escapeHtml(tpl.strings[altLang].language_name) : '';
        if (arg === 'alt_lang_code') return altLang ?? '';
        throw new Error(`unknown block ${arg}`);
      case 'lang':
        return lang;
      case 'locale':
        return lang === 'es' ? 'es_CR' : 'en_US';
      case 'year':
        return String(ctx.year);
      case 'prefix':
        return ctx.prefix;
      default:
        throw new Error(`unknown token ${whole}`);
    }
  });

  { const m = /\{\{|<!--crs:/.exec(html); if (m) throw new Error(`unrendered template syntax left in ${tpl.name} (${lang}): ${html.slice(Math.max(0, m.index - 60), m.index + 40)}`); }
  return html;
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/**
 * The whole site: Map of path (relative to the web root) → Buffer.
 * `given` = { es: {slotId: text}, en: {...} } from the AI draft; missing slots use plain substitution.
 * `ownPhoto` = the client's cover photo, { 'hero.jpg': Buffer, … } with every PHOTO_FILES name; needed when facts.photo is 'own'.
 */
export function renderSite(name, facts, given = {}, { year = new Date().getFullYear(), root = ROOT, ownPhoto } = {}) {
  validateFacts(facts);
  if (facts.photo === OWN_PHOTO && !PHOTO_FILES.every((f) => ownPhoto?.[f]?.length)) throw new Error('the files of the own cover photo are missing');
  if (facts.template !== name) throw new Error(`facts are for ${facts.template}, not ${name}`);
  const tpl = loadTemplate(name, root);
  const files = new Map();
  const [main, second] = facts.languages;
  const slotsByLang = {};

  for (const lang of facts.languages) {
    const prefix = lang === main ? '' : `${lang}/`;
    const altPrefix = second ? (lang === main ? `${second}/` : '') : null;
    slotsByLang[lang] = resolveSlots(tpl, facts, lang, given[lang]);
    const items = given[lang]?.items;
    files.set(`${prefix}index.html`, Buffer.from(renderPage(tpl, facts, lang, slotsByLang[lang], { prefix, altPrefix, year, items })));
  }

  const s = tpl.strings[main];
  const base = facts.business.domain ? `https://${facts.business.domain}` : '';
  files.set(
    '404.html',
    Buffer.from(
      `<!doctype html>\n<html lang="${main === 'es' ? 'es-CR' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(s.not_found_title)} · ${escapeHtml(facts.business.name)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/site.css"></head><body class="notfound"><main class="wrap"><h1>${escapeHtml(s.not_found_title)}</h1><p><a class="btn" href="/">${escapeHtml(s.not_found_back)}</a></p></main></body></html>\n`,
    ),
  );
  files.set('robots.txt', Buffer.from(`User-agent: *\nAllow: /\n${base ? `Sitemap: ${base}/sitemap.xml\n` : ''}`));
  if (base) {
    const locs = facts.languages.map((l) => `  <url><loc>${escapeHtml(`${base}/${l === main ? '' : `${l}/`}`)}</loc></url>`).join('\n');
    files.set('sitemap.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locs}\n</urlset>\n`));
  }
  files.set('favicon.svg', Buffer.from(favicon(facts)));
  files.set('llms.txt', Buffer.from(llms(facts, slotsByLang, tpl, base, given[main]?.items)));
  files.set('.htcrservers-guide.md', Buffer.from(guide(tpl, facts)));

  for (const src of [join(root, 'shared', 'assets'), join(tpl.dir, 'assets')]) {
    for (const p of walk(src)) files.set(`assets/${relative(src, p)}`, readFileSync(p));
  }
  if (facts.photo === OWN_PHOTO) {
    for (const f of PHOTO_FILES) files.set(`images/${f}`, ownPhoto[f]);
  } else {
    const photoDir = join(root, 'shared', 'photos', chosenPhoto(tpl, facts).id);
    for (const p of walk(photoDir)) files.set(`images/${relative(photoDir, p)}`, readFileSync(p));
  }
  for (const p of walk(join(tpl.dir, 'images'))) files.set(`images/${relative(join(tpl.dir, 'images'), p)}`, readFileSync(p));
  return files;
}

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function llms(facts, slotsByLang, tpl, base, givenItems) {
  const main = facts.languages[0];
  const sl = slotsByLang[main];
  const c = facts.contact ?? {};
  const loc = facts.location ?? {};
  const lines = [`# ${oneLine(facts.business.name)}`, ''];
  const summary = oneLine(sl['hero.lead'] ?? facts.business.description ?? '');
  const about = oneLine(sl['about.body'] ?? '');
  if (summary) lines.push(`> ${summary}`, '');
  if (about && about !== summary) lines.push(about, '');
  const s = tpl.strings[main];
  const facts_ = [];
  if (loc.address || loc.area) facts_.push(`- ${s.llms_location}: ${oneLine([loc.address, loc.area].filter(Boolean).join(', '))}, Costa Rica`);
  if (facts.hours?.length) facts_.push(`- ${s.hours_title}: ${hoursText(facts, s, main)}`);
  if (c.whatsapp) facts_.push(`- WhatsApp: ${prettyPhone(c.whatsapp)}`);
  if (c.phone) facts_.push(`- ${s.llms_phone}: ${prettyPhone(c.phone)}`);
  if (c.email) facts_.push(`- ${s.llms_email}: ${c.email}`);
  for (const so of facts.social ?? []) facts_.push(`- ${SOCIAL_LABEL[so.network]}: ${so.url}`);
  if (facts_.length) lines.push(...facts_, '');
  const items = pageItems(facts, givenItems);
  if (items.length) {
    const sec = tpl.manifest.sections.find((x) => x.needs?.includes('items'));
    lines.push(`## ${s[`nav_${sec.id}`]}`, '');
    for (const it of items) lines.push(`- ${oneLine(it.name)}${it.price?.trim() ? ` (${oneLine(it.price)})` : ''}${it.text?.trim() ? `: ${oneLine(it.text)}` : ''}`);
    lines.push('');
  }
  if (base) lines.push(`- ${s.llms_site}: ${base}/`, ...(facts.languages[1] ? [`- ${tpl.strings[facts.languages[1]].language_name}: ${base}/${facts.languages[1]}/`] : []));
  return lines.join('\n').trim() + '\n';
}

function guide(tpl, facts) {
  const langs = facts.languages.map((l) => (l === 'es' ? 'español' : 'inglés'));
  const langLine =
    facts.languages.length > 1
      ? `El sitio está en ${langs[0]} (en la raíz, \`index.html\`) y ${langs[1]} (en \`${facts.languages[1]}/index.html\`). Un cambio de contenido va en los dos idiomas.`
      : `El sitio está solo en ${langs[0]} (\`index.html\`). Si el dueño pide el otro idioma, siga "Agregar el segundo idioma".`;
  // One pass, so a business name holding "{languages}" (or any placeholder) is never expanded again.
  const values = {
    'business.name': facts.business.name,
    'business.domain': facts.business.domain ?? 'su dominio',
    template: tpl.manifest.label_es,
    languages: langLine,
    template_version: tpl.manifest.version,
    cover:
      facts.photo === OWN_PHOTO
        ? 'La foto de portada es del dueño. Si la cambia, cambie también `og.jpg`. Pregúntele qué muestra y mejore su texto alternativo (`alt`).'
        : 'Ofrézcale cambiar la foto de portada por una propia: la actual es una foto de Costa Rica de muestra.',
  };
  return tpl.guide.replace(/\{(business\.name|business\.domain|template|languages|template_version|cover)\}/g, (_, k) => values[k]);
}
