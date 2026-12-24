import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The starter-site renderer and templates (edenia/crservers-site-templates), bundled in the image at a pinned
 * commit or tag (vendor/site-templates, scripts/vendor-templates.sh). Its lib/ files have no dependencies;
 * loaded here with a dynamic import so `tsc` doesn't need to compile them, and always given `root`.
 */

export type Lang = 'es' | 'en';

/** Facts v1 (schema/facts.schema.json in the templates repo). Customer-typed: data, never instructions. */
export interface Facts {
  version: 1;
  template: string;
  languages: Lang[];
  business: { name: string; description?: string; domain?: string };
  /** Hero photo id from the template's set (shared/photos.json); the template's first when absent; "own" = the client's photo. */
  photo?: string;
  contact?: { whatsapp?: string; phone?: string; email?: string };
  location?: { address?: string; area?: string; lat?: number; lon?: number };
  hours?: { days: string[]; open: string; close: string }[];
  social?: { network: string; url: string }[];
  items?: { name: string; text?: string; price?: string }[];
  brand?: { color?: string };
}

export interface SlotSpec {
  id: string;
  type: 'heading' | 'sentence' | 'paragraph';
  max: number;
  facts: string[];
  fallback?: string;
}

export interface SectionSpec {
  id: string;
  needs?: string[];
  needs_any?: string[];
  always_hidden?: boolean;
  nav?: boolean;
}

export interface PhotoSpec {
  id: string;
  kind?: string;
  keywords?: string[];
  alt?: Partial<Record<Lang, string>>;
}

export interface Template {
  name: string;
  manifest: { name: string; version: string; sections: SectionSpec[]; slots: SlotSpec[]; schema_type: string; photos: string[] };
  /** The hero photos this template offers, first = default. */
  photos: PhotoSpec[];
  strings: Record<Lang, Record<string, string>>;
}

/** Slot texts per language from a draft; `items` = item names and texts in that language (two-language sites). */
export type ItemTexts = { name: string; text: string }[];
export type LangTexts = { [slotId: string]: string | ItemTexts | undefined; items?: ItemTexts };
export type GivenSlots = Partial<Record<Lang, LangTexts>>;

/** The client's own cover photo: file name (hero.jpg, …; `photoFiles`) → content. */
export type OwnPhoto = Record<string, Buffer>;

interface FactsLib {
  validateFacts(f: unknown): Facts;
  fact(f: Facts, path: string): unknown;
  TEMPLATES: string[];
}

interface RenderLib {
  loadTemplate(name: string, root: string): Template;
  sectionShown(section: SectionSpec, facts: Facts): boolean;
  fallbackSlots(tpl: Template, facts: Facts, lang: Lang): Record<string, string>;
  suggestPhoto(tpl: Template, facts: Facts): string;
  renderSite(name: string, facts: Facts, given: unknown, opts: { year?: number; root: string; ownPhoto?: OwnPhoto }): Map<string, Buffer>;
  OWN_PHOTO: string;
  PHOTO_FILES: string[];
}

export interface Renderer {
  root: string;
  /** "<ref> (<commit>)" from vendor/site-templates/PINNED. */
  pinned: string;
  validateFacts: FactsLib['validateFacts'];
  fact: FactsLib['fact'];
  /** Templates present in the bundle (the facts schema may name more than are built yet). */
  available(): string[];
  loadTemplate(name: string): Template;
  sectionShown: RenderLib['sectionShown'];
  fallbackSlots: RenderLib['fallbackSlots'];
  /** Keyword pre-selection of a hero photo id from the business name and description. */
  suggestPhoto: RenderLib['suggestPhoto'];
  /** `ownPhoto` is needed when facts.photo is `ownPhotoId`. */
  renderSite(facts: Facts, given: GivenSlots, ownPhoto?: OwnPhoto): Map<string, Buffer>;
  /** The value of facts.photo that means the client's own photo. */
  ownPhotoId: string;
  /** The file names of a cover photo, under images/ on the site. */
  photoFiles: string[];
}

export const DEFAULT_TEMPLATES_DIR = fileURLToPath(new URL('../../vendor/site-templates', import.meta.url));

export async function loadRenderer(root = DEFAULT_TEMPLATES_DIR): Promise<Renderer> {
  const facts = (await import(pathToFileURL(join(root, 'lib', 'facts.mjs')).href)) as FactsLib;
  const render = (await import(pathToFileURL(join(root, 'lib', 'render.mjs')).href)) as RenderLib;
  const pinnedFile = join(root, 'PINNED');
  const [ref, sha] = existsSync(pinnedFile) ? readFileSync(pinnedFile, 'utf8').trim().split('\n') : ['unpinned', ''];
  const cache = new Map<string, Template>();
  return {
    root,
    pinned: sha ? `${ref} (${sha})` : String(ref),
    validateFacts: facts.validateFacts,
    fact: facts.fact,
    available: () => facts.TEMPLATES.filter((t) => existsSync(join(root, 'templates', t, 'template.json'))),
    loadTemplate(name) {
      if (!cache.has(name)) cache.set(name, render.loadTemplate(name, root));
      return cache.get(name)!;
    },
    sectionShown: render.sectionShown,
    fallbackSlots: render.fallbackSlots,
    suggestPhoto: render.suggestPhoto,
    renderSite: (f, given, ownPhoto) => render.renderSite(f.template, f, given, { root, ...(ownPhoto ? { ownPhoto } : {}) }),
    ownPhotoId: render.OWN_PHOTO,
    photoFiles: render.PHOTO_FILES,
  };
}

/** Every string value in the facts (nested), for checks that look at all customer-typed text. */
export function factStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) factStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) factStrings(x, out);
  return out;
}
