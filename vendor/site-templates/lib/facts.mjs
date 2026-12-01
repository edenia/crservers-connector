// Validation of starter-site facts (schema/facts.schema.json), with no dependencies so the connector,
// the check script and staff tools share it. Facts are typed by customers: treat every value as data.

export const TEMPLATES = ['restaurante', 'servicios', 'tienda', 'turismo', 'general'];
export const LANGS = ['es', 'en'];
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const NETWORKS = ['instagram', 'facebook', 'tiktok', 'youtube', 'linkedin', 'x'];
const E164 = /^\+[1-9][0-9]{7,14}$/;
const HHMM_OPEN = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const HHMM_CLOSE = /^([01][0-9]|2[0-4]):[0-5][0-9]$/;
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[^\s@<>"']{2,}$/;
// Control characters other than tab and newline never belong in facts.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/;

class FactsError extends Error {
  constructor(path, msg) {
    super(`${path}: ${msg}`);
    this.path = path;
  }
}

function obj(v, path, keys) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new FactsError(path, 'must be an object');
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw new FactsError(`${path}.${k}`, 'unknown field');
  return v;
}

function str(v, path, max, { min = 0, re } = {}) {
  if (typeof v !== 'string') throw new FactsError(path, 'must be text');
  if ([...v].length < min) throw new FactsError(path, 'is required');
  if ([...v].length > max) throw new FactsError(path, `longer than ${max} characters`);
  if (CONTROL.test(v)) throw new FactsError(path, 'contains control characters');
  if (re && !re.test(v)) throw new FactsError(path, 'has the wrong format');
  return v;
}

function arr(v, path, max, { min = 0 } = {}) {
  if (!Array.isArray(v)) throw new FactsError(path, 'must be a list');
  if (v.length < min || v.length > max) throw new FactsError(path, `must have ${min}–${max} items`);
  return v;
}

function oneOf(v, path, allowed) {
  if (!allowed.includes(v)) throw new FactsError(path, `must be one of ${allowed.join(', ')}`);
  return v;
}

/** Throws a FactsError naming the first problem; returns the facts unchanged when valid. */
export function validateFacts(f) {
  obj(f, 'facts', ['version', 'template', 'languages', 'business', 'photo', 'contact', 'location', 'hours', 'social', 'items', 'brand']);
  if (f.version !== 1) throw new FactsError('version', 'must be 1');
  oneOf(f.template, 'template', TEMPLATES);
  arr(f.languages, 'languages', 2, { min: 1 }).forEach((l, i) => oneOf(l, `languages[${i}]`, LANGS));
  if (new Set(f.languages).size !== f.languages.length) throw new FactsError('languages', 'repeats a language');

  obj(f.business, 'business', ['name', 'description', 'domain']);
  str(f.business.name, 'business.name', 80, { min: 1 });
  if (!f.business.name.trim()) throw new FactsError('business.name', 'is required');
  if (f.business.description !== undefined) str(f.business.description, 'business.description', 600);
  if (f.business.domain !== undefined) str(f.business.domain, 'business.domain', 253, { re: /^[a-z0-9.-]+$/i });

  if (f.photo !== undefined) str(f.photo, 'photo', 40, { min: 1, re: /^[a-z0-9-]+$/ });
  if (f.contact !== undefined) {
    obj(f.contact, 'contact', ['whatsapp', 'phone', 'email']);
    if (f.contact.whatsapp !== undefined) str(f.contact.whatsapp, 'contact.whatsapp', 16, { re: E164 });
    if (f.contact.phone !== undefined) str(f.contact.phone, 'contact.phone', 16, { re: E164 });
    if (f.contact.email !== undefined) str(f.contact.email, 'contact.email', 254, { re: EMAIL });
  }
  if (f.location !== undefined) {
    obj(f.location, 'location', ['address', 'area', 'lat', 'lon']);
    if (f.location.address !== undefined) str(f.location.address, 'location.address', 200);
    if (f.location.area !== undefined) str(f.location.area, 'location.area', 80);
    const hasLat = f.location.lat !== undefined;
    if (hasLat !== (f.location.lon !== undefined)) throw new FactsError('location', 'lat and lon go together');
    if (hasLat) {
      if (typeof f.location.lat !== 'number' || !Number.isFinite(f.location.lat) || Math.abs(f.location.lat) > 90) throw new FactsError('location.lat', 'out of range');
      if (typeof f.location.lon !== 'number' || !Number.isFinite(f.location.lon) || Math.abs(f.location.lon) > 180) throw new FactsError('location.lon', 'out of range');
    }
  }
  if (f.hours !== undefined) {
    arr(f.hours, 'hours', 14).forEach((h, i) => {
      const p = `hours[${i}]`;
      obj(h, p, ['days', 'open', 'close']);
      arr(h.days, `${p}.days`, 7, { min: 1 }).forEach((d, j) => oneOf(d, `${p}.days[${j}]`, DAYS));
      if (new Set(h.days).size !== h.days.length) throw new FactsError(`${p}.days`, 'repeats a day');
      str(h.open, `${p}.open`, 5, { re: HHMM_OPEN });
      str(h.close, `${p}.close`, 5, { re: HHMM_CLOSE });
    });
  }
  if (f.social !== undefined) {
    arr(f.social, 'social', 6).forEach((s, i) => {
      obj(s, `social[${i}]`, ['network', 'url']);
      oneOf(s.network, `social[${i}].network`, NETWORKS);
      str(s.url, `social[${i}].url`, 300, { re: /^https:\/\/[^\s<>"']+$/ });
    });
  }
  if (f.items !== undefined) {
    arr(f.items, 'items', 8).forEach((it, i) => {
      obj(it, `items[${i}]`, ['name', 'text', 'price']);
      str(it.name, `items[${i}].name`, 80, { min: 1 });
      if (it.text !== undefined) str(it.text, `items[${i}].text`, 300);
      if (it.price !== undefined) str(it.price, `items[${i}].price`, 40);
    });
  }
  if (f.brand !== undefined) {
    obj(f.brand, 'brand', ['color']);
    if (f.brand.color !== undefined) str(f.brand.color, 'brand.color', 7, { re: /^#[0-9a-fA-F]{6}$/ });
  }
  return f;
}

/** The value at a dotted path ("contact.whatsapp", "items"), or undefined. Empty strings and lists count as missing. */
export function fact(f, path) {
  let v = f;
  for (const k of path.split('.')) {
    if (v === null || typeof v !== 'object') return undefined;
    v = v[k];
  }
  if (typeof v === 'string' && !v.trim()) return undefined;
  if (Array.isArray(v) && v.length === 0) return undefined;
  return v;
}

export { FactsError };
