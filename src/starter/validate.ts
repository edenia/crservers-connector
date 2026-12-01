import { factStrings, type Facts } from './templates.js';

/**
 * "Nothing invented" check for one slot text from the AI draft (docs/ARCHITECTURE.md, "Starter sites").
 * A value is rejected when it carries a number, email, phone, web address or proper name that isn't in the
 * facts the model was given. A rejected slot falls back to plain substitution.
 *
 * Proper names are capitalized words that don't start a sentence; a capitalized first word can't be told from
 * an ordinary word, so a name there passes (known limit, stated in the docs).
 */

/** Words allowed without being in the facts: the country every site is in, and the WhatsApp action. */
const ALWAYS_OK = ['costa rica', 'whatsapp'];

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
  return { words, digits, emails, names };
}

export type Rejection = 'number' | 'email' | 'phone' | 'url' | 'name' | 'empty';

/** Why a (sanitized) slot text is rejected, or null when it passes. */
export function checkText(text: string, idx: FactIndex): Rejection | null {
  if (!text.trim()) return 'empty';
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
    if (d.length >= 7 && !idx.digits.some((x) => x === d || x.endsWith(d))) return 'phone';
  }
  for (const run of noEmails.match(/\d+/g) ?? []) if (!idx.digits.some((x) => x.includes(run))) return 'number';
  // Proper names: capitalized words that don't start a sentence.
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
