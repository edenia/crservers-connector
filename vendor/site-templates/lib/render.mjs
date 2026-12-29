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
import { createHash } from 'node:crypto';
import { validateFacts, fact } from './facts.mjs';
import { palette, mix } from './color.mjs';
import { recolorPng } from './png.mjs';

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
  const font = readJson(join(root, 'shared', 'fonts.json'))[manifest.design.font];
  if (!font) throw new Error(`${name}: font ${manifest.design.font} is not in shared/fonts.json`);
  return {
    name,
    dir,
    root,
    manifest,
    photos,
    font,
    strings,
    partials,
    page: readFileSync(join(dir, 'page.html'), 'utf8'),
    guide: readFileSync(join(root, 'shared', 'guide.es.md'), 'utf8') + '\n' + readFileSync(join(dir, 'guide.es.md'), 'utf8'),
  };
}

const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * The hero photo to pre-select for these facts: the template photo whose keywords appear most often in the
 * business name and description; the template's first, a plain cover in the site's colour, when none match (no photo is better
 * than another trade's). The client confirms it.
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

/** The photo the site uses: the one in the facts if the template offers it, else the template's first. */
export function chosenPhoto(tpl, facts) {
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

/**
 * The page title without an AI text: the business name and the start of the description, so it says what the
 * business does, and the town when it is not in there yet. No description when there is none, when the name leaves
 * too little room for it (a cut name is worse), or in the second language (it is written in the first).
 */
function titleFallback(facts, lang, max) {
  const name = facts.business.name.replace(/\s+/g, ' ').trim();
  const about = (facts.business.description ?? '').replace(/\s+/g, ' ').trim();
  // The town belongs in the title: people search "ferretería Turrialba".
  const town = (facts.location?.area ?? '').split(',')[0].trim();
  const withTown = (title) => (town && !fold(title).includes(fold(town)) && [...title].length + [...town].length + 2 <= max ? `${title}, ${town}` : title);
  if (!about || lang !== facts.languages[0]) return withTown(name);
  // The whole name, not the start of a longer word ("Sol" in "Soluciones").
  if (about.toLowerCase().startsWith(name.toLowerCase()) && !/^[\p{L}\p{N}]/u.test(about.slice(name.length))) return withTown(wholePart(about, max) || name);
  const part = wholePart(about, max - [...name].length - 2);
  return withTown(part ? `${name}: ${part}` : name);
}

/** The longest title made from the description. Google shortens it on the page of results, but still reads it all. */
const TITLE_MAX = 100;

/**
 * A word that can end a sentence: four letters or more, a year, or one of a few short words. Any other short word may
 * be an abbreviation ("Sr.", "lic.", "5 min.", "Av. 10."), and a sentence cut there is worse than a longer one.
 */
const LAST_WORD = String.raw`(?:\p{L}{4}|\p{N}{4}|(?<!\p{L})(?:pan|spa|mar|sol|luz|más|año|día|uso|gas|red|voz))`;

/** The start of a text that fits, ending where a sentence, a clause, a list item or a phrase ends; '' when none does. Never "…". */
function wholePart(text, max) {
  // The last stop (or "...") goes, since the town may follow; not the one of "p. m.".
  text = text.replace(/(?<![\s.]\p{L})\.+$/u, '');
  if ([...text].length <= max) return text;
  const start = [...text].slice(0, max + 6).join('');
  for (const end of [new RegExp(`(?:(?<=${LAST_WORD})\\.|[;:!?])(?=\\s)`, 'gu'), /,(?=\s)|\s(?=(?:y|e|o|de|del|en|con|para|por|a|al|and|or|of|in|for|with|at|to)\s)/g]) {
    const last = [...start.matchAll(end)].filter((m) => m.index >= 15 && [...start.slice(0, m.index)].length <= max).at(-1);
    if (last) return start.slice(0, last.index).trim();
  }
  return '';
}

/**
 * The description in two parts for a site without AI texts: its first sentence goes on the cover, so the first
 * screen says what the business does, and the rest in "about". Nothing is said twice.
 */
function descriptionParts(facts) {
  const text = (facts.business.description ?? '').replace(/\s+/g, ' ').trim();
  // A short description fits on the cover whole; a line of it alone in its own section looks unfinished.
  if ([...text].length <= 150) return { lead: text, rest: '' };
  const m = new RegExp(`^(.{12,179}?(?<=${LAST_WORD})[.!?])\\s+(?=[\\p{Lu}¡¿])`, 'u').exec(text);
  if (m) return { lead: m[1], rest: text.slice(m[0].length) };
  return [...text].length <= 180 ? { lead: text, rest: '' } : { lead: '', rest: text };
}

/** Which ways to get in touch there are, for the texts that name them. */
const contactKind = (facts) => {
  const has = (k) => fact(facts, `contact.${k}`) !== undefined;
  return has('whatsapp') ? (has('phone') ? 'both' : 'whatsapp') : has('phone') ? 'phone' : 'email';
};

/** Plain substitution: each slot's fallback, filled from facts. Used when there is no AI draft. */
export function fallbackSlots(tpl, facts, lang) {
  const out = {};
  // The description is in the first language only.
  const { lead, rest } = lang === facts.languages[0] ? descriptionParts(facts) : { lead: '', rest: '' };
  const parts = { '{description:lead}': lead, '{description:rest}': rest };
  for (const slot of tpl.manifest.slots) {
    if (!slot.fallback) continue;
    const pattern = slot.fallback.startsWith('t:') ? (tpl.strings[lang][`${slot.fallback.slice(2)}.${contactKind(facts)}`] ?? tpl.strings[lang][slot.fallback.slice(2)]) : slot.fallback;
    if (typeof pattern !== 'string') continue;
    // In the second language, the name and the town: the owner's description is in the first.
    const v = slot.id === 'meta.title' || (slot.id === 'meta.description' && lang !== facts.languages[0]) ? titleFallback(facts, lang, TITLE_MAX) : pattern in parts ? parts[pattern] : interpolate(pattern, facts);
    // The business name is never cut.
    if (v === facts.business.name) out[slot.id] = v.trim();
    else if (v !== null && v.trim()) out[slot.id] = clip(v.trim(), slot.id === 'meta.title' ? TITLE_MAX : slot.max);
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
  // With a written cover text, a missing "about" text is the whole description, not its second part.
  if (given['hero.lead']?.trim?.() && !fold(given['hero.lead']).includes(fold(facts.business.description ?? '')) && lang === facts.languages[0] && fact(facts, 'business.description')) fb['about.body'] = facts.business.description.replace(/\s+/g, ' ').trim();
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

/** "Avenida 2, Cartago", from the facts that are there. */
const placeText = (facts) => ['location.address', 'location.area'].map((p) => fact(facts, p)?.trim()).filter(Boolean).join(', ');

const DAY_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function digits(e164) {
  return e164.replace(/[^0-9]/g, '');
}

function prettyPhone(e164) {
  const d = digits(e164);
  if (d.startsWith('506') && d.length === 11) return `+506 ${d.slice(3, 7)} ${d.slice(7)}`;
  return `+${d}`;
}

/** "/images/hero.jpg?v=1a2b3c4d": a changed file gets a new address, so no browser keeps showing the old one. */
const versioned = (text, versions = {}) => text.replace(/\/((?:assets|images)\/[a-z0-9-]+\.[a-z0-9]+)/g, (whole, p) => (versions[p] ? `${whole}?v=${versions[p]}` : whole));

/** URLs built from facts (never from slot texts). */
function urls(facts, lang, strings, ctx) {
  const c = facts.contact ?? {};
  const loc = facts.location ?? {};
  const hasPoint = typeof loc.lat === 'number';
  const place = hasPoint ? `${loc.lat},${loc.lon}` : [placeText(facts), 'Costa Rica'].filter(Boolean).join(', ');
  const msg = (strings.whatsapp_message ?? '').replace('{business.name}', facts.business.name);
  const base = facts.business.domain ? `https://${facts.business.domain}` : '';
  return {
    base,
    whatsapp: c.whatsapp ? `https://wa.me/${digits(c.whatsapp)}?text=${encodeURIComponent(msg)}` : '',
    tel: c.phone ? `tel:${c.phone}` : c.whatsapp ? `tel:${c.whatsapp}` : '',
    mailto: c.email ? `mailto:${c.email}` : '',
    waze: hasPoint
      ? `https://waze.com/ul?ll=${loc.lat},${loc.lon}&navigate=yes`
      : placeText(facts)
        ? `https://waze.com/ul?q=${encodeURIComponent(place)}&navigate=yes`
        : '',
    gmaps: hasPoint || placeText(facts) ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}` : '',
    home: ctx.prefix ? `/${ctx.prefix}` : '/',
    alt: ctx.altPrefix === null ? '' : ctx.altPrefix ? `/${ctx.altPrefix}` : '/',
    canonical: `${base}${ctx.prefix ? `/${ctx.prefix}` : '/'}`,
    og_image: `${base}${versioned(`/images/${ctx.shareImage ?? 'og.jpg'}`, ctx.versions)}`,
  };
}

/** "16:30", or "4:30 pm" in English: visitors from the north don't read the 24-hour clock. */
function clock(time, lang) {
  if (lang !== 'en') return time;
  const [h, m] = time.split(':');
  return `${h % 12 || 12}:${m} ${h % 24 < 12 ? 'am' : 'pm'}`;
}

/** Midnight to midnight, however it was typed. */
const allDay = (h) => h.open === '00:00' && (h.close === '00:00' || h.close >= '23:59');

/** Days in a row with the same hours together: [{ days: "Lunes a viernes", text: "08:00–17:00" }, …]; text is empty when closed. */
function hoursGroups(facts, strings, lang) {
  const groups = [];
  for (const d of DAY_ORDER) {
    const text = (facts.hours ?? []).filter((h) => h.days.includes(d)).map((h) => (allDay(h) ? strings.all_day : `${clock(h.open, lang)}–${clock(h.close, lang)}`)).join(', ');
    const last = groups.at(-1);
    if (last?.text === text) last.to = d;
    else groups.push({ from: d, to: d, text });
  }
  const to = (d) => (lang === 'es' ? strings[`day_${d}`].toLowerCase() : strings[`day_${d}`]);
  // "Sábado y domingo", but "lunes a viernes".
  const link = (g) => (DAY_ORDER.indexOf(g.to) - DAY_ORDER.indexOf(g.from) === 1 ? strings.and : strings.llms_to);
  return groups.map((g) => ({ days: `${strings[`day_${g.from}`]}${g.to === g.from ? '' : ` ${link(g)} ${to(g.to)}`}`, text: g.text }));
}

function hoursBlock(facts, strings, lang) {
  const rows = hoursGroups(facts, strings, lang).map((g) => `<div class="hours__row"><dt>${escapeHtml(g.days)}</dt><dd>${(g.text || strings.closed).split(', ').map((r) => `<span>${escapeHtml(r)}</span>`).join(', ')}</dd></div>`);
  return `<dl class="hours__list">${rows.join('')}</dl>`;
}

/** "Lunes a viernes 08:00–17:00; sábado 08:00–12:00; domingo cerrado", for llms.txt. */
function hoursText(facts, strings, lang) {
  return hoursGroups(facts, strings, lang)
    .map((g, i) => `${lang === 'es' && i ? g.days.toLowerCase() : g.days} ${g.text || strings.closed.toLowerCase()}`)
    .join('; ');
}

/** The open days for the band under the cover, up to three groups; a link to the full hours when there are more or a lunch break makes them long. */
function hoursBand(facts, strings, lang) {
  const open = hoursGroups(facts, strings, lang).filter((g) => g.text);
  if (open.length > 3 || (open.length > 1 && open.some((g) => g.text.includes(',')))) return `<a href="#visit">${escapeHtml(strings.see_hours)}</a>`;
  return open.map((g) => `<span>${escapeHtml(g.days)} ${g.text.split(', ').map((r) => `<span>${escapeHtml(r)}</span>`).join(', ')}</span>`).join(' ');
}

/** The site's colours: the client's brand colour, else the template's own. */
export function siteColors(tpl, facts) {
  const { brand, accent } = tpl.manifest.design;
  const own = facts.brand?.color;
  const p = palette(own ?? brand);
  // The template's accent was chosen for the template's colour only.
  return { ...p, accent: own ? p['brand-edge'] : accent };
}

/** site.css with this site's colours, corners and heading font written into its design settings. */
function siteCss(css, tpl, facts) {
  const { radius, radius_button, pattern } = tpl.manifest.design;
  const f = tpl.font;
  const settings = {
    ...siteColors(tpl, facts),
    radius,
    'radius-button': radius_button,
    pattern,
    'font-heading': `"${f.family}", "${f.family} fallback", ${f.stack}`,
    'heading-weight': String(f.weight),
  };
  const end = css.indexOf('}');
  let root = css.slice(0, end);
  for (const [k, v] of Object.entries(settings)) {
    const line = new RegExp(`(\\n  --${k}: )[^;]+;`);
    if (!line.test(root)) throw new Error(`site.css has no design setting --${k}`);
    root = root.replace(line, (_, start) => `${start}${v};`);
  }
  const face = `@font-face { font-family: "${f.family}"; src: url("/assets/fonts/${f.file}") format("woff2"); font-weight: ${f.weights}; font-display: swap; unicode-range: ${f.range}; }
/* The system font shown while it loads, at the same size, so the page doesn't jump. */
@font-face { font-family: "${f.family} fallback"; src: ${f.fallback.local.map((n) => `local("${n}")`).join(', ')}; size-adjust: ${f.fallback.size}; ascent-override: ${f.fallback.ascent}; descent-override: ${f.fallback.descent}; line-gap-override: 0%; }`;
  return (root + css.slice(end)).replace('/* crs:font-face */', () => face);
}

/** Tab icon: the business's initial on the site's colour. */
function favicon(facts, colors) {
  const c = /[\p{L}\p{N}]/u.exec(facts.business.name.normalize('NFC'))?.[0] ?? '•';
  const initial = [...c.toUpperCase()].length === 1 ? c.toUpperCase() : c; // "ß" has a two-letter upper case
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="10" fill="${colors.brand}"/><text x="24" y="34" text-anchor="middle" font-family="system-ui,sans-serif" font-size="28" font-weight="700" fill="${colors['brand-ink']}">${escapeHtml(initial)}</text></svg>\n`;
}

const SOCIAL_LABEL = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', youtube: 'YouTube', linkedin: 'LinkedIn', x: 'X' };

function socialBlock(facts) {
  return (facts.social ?? [])
    .map((s) => `<li><a href="${escapeHtml(s.url)}" rel="me noopener" target="_blank">${escapeHtml(SOCIAL_LABEL[s.network])}</a></li>`)
    .join('');
}

/** schema.org data from confirmed facts only. */
function ldJson(tpl, facts, slots, u, lang) {
  const loc = facts.location ?? {};
  const c = facts.contact ?? {};
  const whole = lang === facts.languages[0] ? (facts.business.description ?? '').replace(/\s+/g, ' ').trim() : '';
  // "about" may hold only the second part of the owner's description: then the whole one.
  const about = slots['about.body'] && !whole.includes(slots['about.body']) ? slots['about.body'] : whole;
  const data = {
    '@context': 'https://schema.org',
    '@type': tpl.manifest.schema_type,
    // One id and one address in both languages: it is the same business. No image: the hero is a stock photo.
    ...(u.base ? { '@id': `${u.base}/#business` } : {}),
    name: facts.business.name,
    ...(about ? { description: about } : {}),
    ...(u.base ? { url: `${u.base}/` } : {}),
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
            // Google's form: a full day ends at 23:59, and past midnight is the next day's clock ("24:30" is 00:30).
            closes: allDay(h) ? '23:59' : h.close.replace(/^24/, '00'),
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
  // Directions need a point or an address: a town alone leads nowhere useful.
  else if (c === 'directions') v = ['location.lat', 'location.address'].some((p) => fact(facts, p) !== undefined);
  else if (c === 'actions') v = ['contact.whatsapp', 'contact.phone', 'contact.email', 'location.lat', 'location.address'].some((p) => fact(facts, p) !== undefined);
  else if (c === 'map') v = ['location.lat', 'location.address', 'location.area'].some((p) => fact(facts, p) !== undefined);
  else v = fact(facts, c) !== undefined;
  return neg ? !v : v;
}

/** The usual words around a price, in the other language. A price with any other word stays as the owner wrote it. */
const PRICE_WORDS = [
  ['desde', 'from'], ['a partir de', 'from'], ['por persona', 'per person'], ['por pareja', 'per couple'], ['por grupo', 'per group'], ['por noche', 'per night'], ['por día', 'per day'], ['por hora', 'per hour'],
  ['por mes', 'per month'], ['al mes', 'per month'], ['por semana', 'per week'], ['por unidad', 'each'], ['cada uno', 'each'], ['cada una', 'each'], ['por kilo', 'per kilo'], ['por metro', 'per meter'],
  ['cotización sin costo', 'free quote'], ['cotización gratis', 'free quote'], ['cotización por whatsapp', 'quote on WhatsApp'], ['precio a convenir', 'price on request'], ['a convenir', 'on request'], ['consultar', 'on request'], ['gratis', 'free'],
];
function priceIn(price, lang) {
  const [a, b] = lang === 'en' ? [0, 1] : [1, 0];
  let out = price;
  let rest = price;
  for (const pair of PRICE_WORDS) {
    const words = new RegExp(`(?<![\\p{L}])${pair[a]}(?![\\p{L}])`, 'giu');
    rest = rest.replace(words, '');
    out = out.replace(words, (m) => (/^\p{Lu}/u.test(m) ? pair[b][0].toUpperCase() + pair[b].slice(1) : pair[b]));
  }
  // "Consultar por WhatsApp" or "sugar-free $5": half a translation is worse than none.
  return /\p{L}/u.test(rest.replace(/USD|CRC|colones|IVA|i\.v\.a\./gi, '')) ? price : out;
}

/**
 * The items in the page's language. With two languages the draft may give them translated (same order, names
 * and texts only; prices always come from the facts).
 */
function pageItems(facts, given, lang) {
  const tr = Array.isArray(given) ? given : [];
  return (facts.items ?? []).map((it, i) => ({
    ...it,
    ...(it.price && lang && lang !== facts.languages[0] ? { price: priceIn(it.price, lang) } : {}),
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

  // Before any customer text is in the page.
  html = versioned(html, ctx.versions);

  // Items: real ones, or one sample (its section is hidden then).
  html = html.replace(/<!--crs:each items-->([\s\S]*?)<!--crs:end-->/g, (_, block) => {
    const real = pageItems(facts, ctx.items, lang);
    const list = real.length ? real : [{ name: strings['sample.item.name'] ?? '', text: strings['sample.item.text'] ?? '', _sample: true }];
    return list
      .map((it) =>
        block
          .replace(/<!--crs:ifi ([a-z]+)-->([\s\S]*?)<!--crs:fii-->/g, (_, k, inner) => (it[k] ? inner : ''))
          .replace(/\{\{i:(name|text|price)\}\}/g, (_, k) => escapeHtml(k === 'price' ? (it.price ?? '').replace(/(?<=[₡$\d]) (?=\d)/g, '\u00a0') : (it[k] ?? ''))) // an amount stays on one line
          .replace(/\{\{i:sample\}\}/g, it._sample ? ' data-crs-sample' : ''),
      )
      .join('');
  });

  const hidden = new Set(tpl.manifest.sections.filter((s) => !sectionShown(s, facts) || (s.id === 'about' && !slots['about.body'])).map((s) => s.id));
  const photo = chosenPhoto(tpl, facts);
  // hero_phone: the page has the tall phone cover (full-photo heroes), so the preload must match it.
  const extra = { factbar: ['location.address', 'location.area', 'hours'].some((p) => fact(facts, p) !== undefined), address: ['location.address', 'location.area'].some((p) => fact(facts, p) !== undefined), hero_phone: tpl.page.includes('/images/hero-phone.webp'), photo_credit: Boolean(photo.credit?.[lang]), has_nav: facts.languages.length > 1 || tpl.manifest.sections.filter((sec) => sec.nav && !hidden.has(sec.id)).length > 1 };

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
        if (arg === 'ldjson') return ldJson(tpl, facts, slots, u, lang);
        if (arg === 'hreflang') return hreflang(facts, u, ctx);
        if (arg === 'hours') return hoursBlock(facts, strings, lang);
        if (arg === 'hours_band') return hoursBand(facts, strings, lang);
        if (arg === 'place') return escapeHtml(placeText(facts));
        if (arg === 'brand_color') return siteColors(tpl, facts).brand;
        if (arg === 'font_file') return escapeHtml(tpl.font.file);
        if (arg === 'hours_json') return escapeHtml(JSON.stringify(facts.hours ?? []));
        if (arg === 'social') return socialBlock(facts);
        if (arg === 'phone_pretty') return escapeHtml(prettyPhone(facts.contact?.phone ?? facts.contact?.whatsapp ?? ''));
        if (arg === 'whatsapp_pretty') return escapeHtml(prettyPhone(facts.contact?.whatsapp ?? ''));
        if (arg === 'hero_class') return photo.kind === 'plain' ? ' hero--color' : '';
        if (arg === 'hero_alt') return photo.kind === 'plain' ? '' : escapeHtml(photo.alt?.[lang] ?? '');
        if (arg === 'og_alt') return escapeHtml(photo.kind === 'plain' ? facts.business.name : (photo.alt?.[lang] ?? ''));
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

  // A small title that only repeats the title under it goes.
  html = html.replace(/<span class="eyebrow">([^<]*)<\/span>\s*(<h2[^>]*>([^<]*)<\/h2>)/g, (whole, small, h2, title) => (small.toLowerCase() === title.toLowerCase() ? h2 : whole));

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
 */
export function renderSite(name, facts, given = {}, { year = new Date().getFullYear(), root = ROOT } = {}) {
  validateFacts(facts);
  if (facts.template !== name) throw new Error(`facts are for ${facts.template}, not ${name}`);
  const tpl = loadTemplate(name, root);
  const files = new Map();
  const [main, second] = facts.languages;
  const slotsByLang = {};
  const colors = siteColors(tpl, facts);

  for (const src of [join(root, 'shared', 'assets'), join(tpl.dir, 'assets')]) {
    for (const p of walk(src)) files.set(`assets/${relative(src, p)}`, readFileSync(p));
  }
  files.set('assets/site.css', Buffer.from(siteCss(files.get('assets/site.css').toString('utf8'), tpl, facts)));
  const fontDir = join(root, 'shared', 'fonts', tpl.manifest.design.font);
  for (const p of walk(fontDir)) files.set(`assets/fonts/${relative(fontDir, p)}`, readFileSync(p));
  const photoDir = join(root, 'shared', 'photos', chosenPhoto(tpl, facts).id);
  for (const p of walk(photoDir)) {
    if (p.endsWith('hero-phone.webp') && !tpl.page.includes('/images/hero-phone.webp')) continue; // not used by this layout
    files.set(`images/${relative(photoDir, p)}`, readFileSync(p));
  }
  // The cover without a photo is drawn in greys that the page tints; the picture shown with a shared link can't be tinted there.
  const gray = files.get('images/og.png');
  if (gray) files.set('images/og.png', recolorPng(gray, (share) => mix(colors.cover, colors.band, share)));
  for (const p of walk(join(tpl.dir, 'images'))) files.set(`images/${relative(join(tpl.dir, 'images'), p)}`, readFileSync(p));
  const versions = Object.fromEntries([...files].map(([p, data]) => [p, createHash('sha256').update(data).digest('hex').slice(0, 8)]));

  for (const lang of facts.languages) {
    const prefix = lang === main ? '' : `${lang}/`;
    const altPrefix = second ? (lang === main ? `${second}/` : '') : null;
    slotsByLang[lang] = resolveSlots(tpl, facts, lang, given[lang]);
    const items = given[lang]?.items;
    files.set(`${prefix}index.html`, Buffer.from(renderPage(tpl, facts, lang, slotsByLang[lang], { prefix, altPrefix, year, items, versions, shareImage: gray ? 'og.png' : 'og.jpg' })));
  }

  const s = tpl.strings[main];
  const base = facts.business.domain ? `https://${facts.business.domain}` : '';
  files.set(
    '404.html',
    Buffer.from(
      `<!doctype html>\n<html lang="${main === 'es' ? 'es-CR' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(s.not_found_title)} · ${escapeHtml(facts.business.name)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="${versioned('/assets/site.css', versions)}"></head><body class="notfound"><main class="wrap"><h1>${escapeHtml(s.not_found_title)}</h1><p><a class="btn" href="/">${escapeHtml(s.not_found_back)}</a></p></main></body></html>\n`,
    ),
  );
  files.set('robots.txt', Buffer.from(`User-agent: *\nAllow: /\n${base ? `Sitemap: ${base}/sitemap.xml\n` : ''}`));
  if (base) {
    const locs = facts.languages.map((l) => `  <url><loc>${escapeHtml(`${base}/${l === main ? '' : `${l}/`}`)}</loc></url>`).join('\n');
    files.set('sitemap.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locs}\n</urlset>\n`));
  }
  files.set('favicon.svg', Buffer.from(favicon(facts, colors)));
  files.set('llms.txt', Buffer.from(llms(facts, slotsByLang, tpl, base, given[main]?.items)));
  files.set('.htcrservers-guide.md', Buffer.from(guide(tpl, facts)));
  return files;
}

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function llms(facts, slotsByLang, tpl, base, givenItems) {
  const main = facts.languages[0];
  const sl = slotsByLang[main];
  const c = facts.contact ?? {};
  const lines = [`# ${oneLine(facts.business.name)}`, ''];
  const summary = oneLine(sl['hero.lead'] ?? facts.business.description ?? '');
  const about = oneLine(sl['about.body'] ?? '');
  if (summary) lines.push(`> ${summary}`, '');
  if (about && about !== summary) lines.push(about, '');
  const s = tpl.strings[main];
  const facts_ = [];
  if (placeText(facts)) facts_.push(`- ${s.llms_location}: ${oneLine(placeText(facts))}, Costa Rica`);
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
  };
  return tpl.guide.replace(/\{(business\.name|business\.domain|template|languages|template_version)\}/g, (_, k) => values[k]);
}
