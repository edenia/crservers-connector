import { factStrings, type Facts } from './templates.js';

/**
 * "Nothing invented" check for one slot text from the AI draft (docs/ARCHITECTURE.md, "Starter sites").
 * A value is rejected when it carries a number, email, phone, web address or proper name that isn't in the
 * facts the model was given. A rejected slot falls back to plain substitution.
 *
 * Proper names are capitalized words that don't start a sentence; a capitalized first word can't be told from
 * an ordinary word, so a name there passes (known limit, stated in the docs).
 */

/** Words allowed without being in the facts: the country every site is in. (WhatsApp is allowed only when the
 * business has it: prompt.ts sends the available contact channels by name, never their values.) */
const ALWAYS_OK = ['costa rica'];

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const digitsOf = (s: string) => s.replace(/\D/g, '');

export interface FactIndex {
  /** Folded words of every fact string. */
  words: Set<string>;
  /** Digit runs of every fact string, and each fact's digits joined (phones, prices). */
  digits: string[];
  emails: Set<string>;
  /** Folded fact phrases that name things (business name, area), compared across languages. */
  names: string[];
  /** Opening hours as said on a clock; they count only where a text gives a time. */
  clock: Set<number>;
}

export function indexFacts(facts: Partial<Facts> | Record<string, unknown>): FactIndex {
  const strs = factStrings(facts);
  const words = new Set<string>();
  for (const s of [...strs, ...ALWAYS_OK]) for (const w of fold(s).match(/[\p{L}\p{N}]+/gu) ?? []) words.add(w);
  const digits: string[] = [];
  for (const s of strs) {
    for (const run of s.match(/\d+/g) ?? []) digits.push(run);
    const all = digitsOf(s);
    if (all) digits.push(all);
  }
  const f = facts as Partial<Facts>;
  const emails = new Set(strs.filter((s) => /^[^\s@]+@[^\s@]+$/.test(s)).map((s) => s.toLowerCase()));
  const names = [f.business?.name, f.location?.area].filter((x): x is string => typeof x === 'string' && x.trim().length > 1).map(fold);
  const clock = new Set((facts as { clock?: number[] }).clock ?? []);
  return { words, digits, emails, names, clock };
}

/** The hours of the opening times as people say them: "15:00" is also "3". */
export const clockForms = (hours: Facts['hours']): number[] => (hours ?? []).flatMap((h) => [h.open, h.close]).map((t) => Number(t.slice(0, 2)) % 12 || 12);

/** The numbers a text gives as a time of day ("hasta las 3", "de 8 a 5", "9-5", "3pm"), with their place; "3 mesas" is none. */
function clockNumbers(text: string): { at: number; run: string }[] {
  const out: { at: number; run: string }[] = [];
  const part = String.raw`(?::\d\d)?\s*(?:[ap]\.?\s?m\.?|h)?\s*`; // what may follow the hour: ":30", "am", "p.m.", "h"
  const to = String.raw`(?:(?:a|to|y|and|hasta|until)\s+|[-–—]\s*)(?:las?\s+)?`;
  const beforeHour = new RegExp(String.raw`(?:\b(?:a|hasta|desde|de|entre|y)\s+las?|\buntil|\btill|\bat)\s+$`, 'i');
  const secondHour = new RegExp(String.raw`(?<!\d)\d{1,2}${part}${to}$`, 'i');
  const firstHour = new RegExp(String.raw`^${part}${to}\d{1,2}(?!\d)`, 'i');
  for (const m of text.matchAll(/(?<!\d)\d{1,2}(?!\d)/g)) {
    const [before, after] = [text.slice(0, m.index), text.slice(m.index + m[0].length)];
    if (beforeHour.test(before) || secondHour.test(before) || firstHour.test(after) || /^(?::\d\d)?\s*(?:[ap]\.?\s?m|h)\b/i.test(after) || /^:\d\d/.test(after)) out.push({ at: m.index, run: m[0] });
  }
  return out;
}

/** The opening hours (as said on a clock) that a text mentions. */
export const clockMentions = (text: string): number[] => clockNumbers(text).map((c) => Number(c.run));

/** A phone or price as people may write it: up to three signs between its digits, and a phone also without its country code. */
function written(d: string): RegExp {
  const digits = (x: string) => x.split('').join(String.raw`[^\p{L}\d]{0,3}`);
  return new RegExp(String.raw`(?<!\d)(?:${d.length > 8 ? `${digits(d)}|${digits(d.slice(-8))}` : digits(d)})(?!\d)`, 'gu');
}

/**
 * The index to check an already accepted text against new facts: what the text says beyond the old facts (the owner
 * asked for it, or staff wrote it) stays allowed; what came from an old fact must be in the new ones. For numbers the
 * doubt goes against the text: one that may be part of a changed phone, price or hour counts as outdated.
 */
export function indexForKept(text: string, before: Record<string, unknown>, after: Record<string, unknown>): FactIndex {
  const [old, now] = [indexFacts(before), indexFacts(after)];
  // The new facts' own numbers are right however they are written: only the rest is looked at.
  let rest = text;
  for (const d of now.digits) if (d.length >= 4) rest = rest.replace(written(d), (x) => x.replace(/\d/g, '#'));
  const gone = old.digits.filter((d) => !now.digits.includes(d));
  const outdated = new Set<string>();
  for (const d of gone) if (d.length >= 4) for (const m of rest.match(written(d)) ?? []) for (const run of m.match(/\d+/g)!) outdated.add(run);
  for (const run of rest.match(/\d+/g) ?? []) if (gone.some((d) => d === run || (run.length >= 3 && d.includes(run)))) outdated.add(run);
  const times = new Set(clockNumbers(rest).map((c) => c.at));
  for (const m of rest.matchAll(/(?<!\d)\d{1,2}(?!\d)/g)) {
    const h = Number(m[0]);
    // "5 habitaciones" is no hour; a number that stands alone may be one.
    const counts = /^\s+\p{L}{4,}/u.test(rest.slice(m.index + m[0].length)) && !times.has(m.index);
    if (old.clock.has(h) && !now.clock.has(h) && !counts) outdated.add(m[0]);
  }
  const said = [
    ...(text.match(/[^\s@,;:()]+@[^\s@,;:()]+/g) ?? []).filter((e) => !old.emails.has(e.toLowerCase().replace(/\.$/, ''))),
    ...(text.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => /\d/.test(w) || !old.words.has(fold(w))),
  ];
  const idx = indexFacts({ ...after, said });
  // Outdated numbers are not allowed, even when another new fact happens to have the same digits.
  idx.digits = idx.digits.filter((d) => !outdated.has(d));
  return idx;
}

export type Rejection = 'number' | 'email' | 'phone' | 'url' | 'name' | 'empty' | 'tuteo';

/** Informal "tú"/"vos" forms: Spanish copy always uses "usted" (brand rule). */
const TUTEO = /(^|[^\p{L}])(tú|tu|tus|ti|te|contigo|vos|tenés|podés|querés|sabés|sos|escribinos|llamanos|visitanos|escríbenos|llámanos|visítanos|contáctanos|contactanos)(?=$|[^\p{L}])/iu;

/** Why a (sanitized) slot text is rejected, or null when it passes. */
export function checkText(text: string, idx: FactIndex, lang?: 'es' | 'en', opts: { heading?: boolean } = {}): Rejection | null {
  if (!text.trim()) return 'empty';
  if (lang === 'es' && TUTEO.test(text)) return 'tuteo';
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) {
    for (const e of text.match(/[^\s@,;:()]+@[^\s@,;:()]+\.[^\s@,;:()]*[^\s@,;:().]/g) ?? []) if (!idx.emails.has(e.toLowerCase())) return 'email';
  }
  const noEmails = text.replace(/[^\s@]+@[^\s@]+/g, ' ');
  // Web addresses and bare domains (sanitize removed the ones with a scheme or www).
  if (/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|cr|co|io|info|biz|app|dev|site|online|store|shop|tech|me|us|es|mx|example|[a-z]{2})\b/i.test(noEmails)) {
    for (const d of noEmails.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi) ?? []) {
      if (/^\d+([.,]\d+)*$/.test(d)) continue; // a number like 4.500
      if (!idx.words.has(fold(d.split('.')[0]!)) || !factStringsHave(idx, d)) return 'url';
    }
  }
  // Phones: 7 or more digits with separators; must be a fact's number.
  for (const p of noEmails.match(/\+?\d[\d\s().-]{5,}\d/g) ?? []) {
    const d = digitsOf(p);
    // Numbers that are each in the facts ("4 500 - 8 000", two prices) are not a phone.
    const groups = p.match(/\d+/g) ?? [];
    if (d.length >= 7 && !idx.digits.some((x) => x === d || x.endsWith(d)) && !groups.every((g) => idx.digits.includes(g))) return 'phone';
  }
  // Whole digit runs only: "20" is not in a fact that says "2015".
  const times = new Set(idx.clock.size ? clockNumbers(noEmails).filter((c) => idx.clock.has(Number(c.run))).map((c) => c.at) : []);
  for (const m of noEmails.matchAll(/\d+/g)) if (!idx.digits.includes(m[0]) && !times.has(m.index)) return 'number';
  // Proper names: capitalized words that don't start a sentence. English headings are often in title case, where
  // every word is capitalized: there only the numbers, emails, phones and addresses above are checked.
  if (opts.heading && lang === 'en') return null;
  const re = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noEmails))) {
    const w = m[0];
    if (!/^\p{Lu}/u.test(w) || w.length < 2) continue;
    const before = noEmails.slice(0, m.index).trimEnd();
    if (!before || /[.!?¡¿:;·•|–—"“«(\[]$/.test(before)) continue;
    for (const part of fold(w).split(/['’-]/)) if (part && !idx.words.has(part)) return 'name';
  }
  return null;
}

function factStringsHave(idx: FactIndex, domain: string): boolean {
  return fold(domain).split('.').every((p) => idx.words.has(p));
}

/** Numbers and named facts a text mentions, to check that both languages carry the same facts. */
export function factMentions(text: string, idx: FactIndex): string {
  const t = fold(text);
  const nums = (text.match(/\d+/g) ?? []).sort();
  const names = idx.names.filter((n) => t.includes(n)).sort();
  const emails = (text.match(/[^\s@]+@[^\s@]+/g) ?? []).map((e) => e.toLowerCase()).sort();
  return JSON.stringify([nums, names, emails]);
}
