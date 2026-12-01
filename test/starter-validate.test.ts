import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { factsForDraft, shownSlots } from '../src/starter/prompt.js';
import { stripMarkup } from '../src/starter/sanitize.js';
import { loadRenderer, type Facts, type Renderer } from '../src/starter/templates.js';
import { checkText, indexFacts } from '../src/starter/validate.js';

const vendored = (p: string) => JSON.parse(readFileSync(new URL(`../vendor/site-templates/${p}`, import.meta.url), 'utf8'));
let r: Renderer;
let facts: Facts;
beforeAll(async () => {
  r = await loadRenderer();
  facts = vendored('fixtures/general-full.json');
});

describe('stripMarkup', () => {
  it.each([
    ['<b>Hola</b> <script>alert(1)</script>mundo', 'Hola alert(1) mundo'],
    ['Visite https://evil.example/x?y=1 hoy', 'Visite hoy'],
    ['Escriba a www.evil.example ya', 'Escriba a ya'],
    ['[Haga clic](https://evil.example) aquí', 'Haga clic aquí'],
    ['**Muebles** a la _medida_', 'Muebles a la _medida_'],
    ['{{x:ldjson}} y {{u:whatsapp}}', 'x:ldjson y u:whatsapp'],
    ['<!--crs:if bilingual-->oculto', 'oculto'],
    ['javascript:alert(1) texto', 'texto'],
    ['línea\nnueva\u202Eoculta', 'línea nueva oculta'],
    ['<img src=x onerror=alert(1)', ''],
    ['&lt;b&gt;texto', 'b texto'],
  ])('%j → %j', (input, out) => {
    expect(stripMarkup(input)).toBe(out);
  });

  it('turns anything that is not a string into empty text', () => {
    expect(stripMarkup({ a: 1 })).toBe('');
    expect(stripMarkup(null)).toBe('');
    expect(stripMarkup(42)).toBe('');
  });
});

describe('checkText (nothing invented)', () => {
  it('accepts the reviewed sample texts of the templates repo unchanged', () => {
    const slots = vendored('fixtures/general-full.slots.json');
    const shown = shownSlots(r, r.loadTemplate('general'), facts);
    for (const lang of ['es', 'en'] as const) {
      const idx = indexFacts(factsForDraft(r, facts, shown, lang === 'en'));
      for (const [id, text] of Object.entries(slots[lang])) {
        if (id === 'items') continue;
        expect([id, checkText(stripMarkup(text), idx)]).toEqual([id, null]);
      }
      for (const it of slots.en.items) {
        expect(checkText(it.name, idx)).toBeNull();
        expect(checkText(it.text, idx)).toBeNull();
      }
    }
  });

  it.each([
    ['Más de 20 años restaurando muebles', 'number'],
    ['Restauramos muebles desde 1998', 'number'],
    ['Escríbanos a ventas@otro.example', 'email'],
    ['Llame al +506 0099 1234', 'phone'],
    ['Visite tallerlosrobles.example para más', 'url'],
    ['Visite evil.com para más', 'url'],
    ['Atendido por Juan Pérez en Santa Ana', 'name'],
    ['Lo mejor de Escazú y Santa Ana', 'name'],
    ['Premio Nacional de Ebanistería', 'name'],
    ['   ', 'empty'],
  ])('rejects %j (%s)', (text, why) => {
    const idx = indexFacts(factsForDraft(r, facts, shownSlots(r, r.loadTemplate('general'), facts), false));
    expect(checkText(text, idx)).toBe(why);
  });

  it('matches whole numbers only: 20 is not in a fact that says 2015', () => {
    const idx = indexFacts({ business: { name: 'Soda Doña Rosa', description: 'Cocina casera desde 2015.' } });
    expect(checkText('Cocina casera desde 2015', idx)).toBeNull();
    expect(checkText('Más de 20 años de cocina casera', idx)).toBe('number');
  });

  it('does not take two prices of the facts for a phone', () => {
    const idx = indexFacts({ business: { name: 'X' }, items: [{ name: 'a', price: '₡4 500' }, { name: 'b', price: '₡8 000' }] });
    expect(checkText('Precios: 4 500 - 8 000', idx)).toBeNull();
    expect(checkText('Llame al 0098 4500', idx)).toBe('phone');
  });

  it('accepts title-case English headings, still checking numbers and addresses', () => {
    const idx = indexFacts({ business: { name: 'Taller Los Robles', description: 'Restauramos muebles.' } });
    expect(checkText('Your Wooden Furniture, Like New', idx, 'en')).toBe('name');
    expect(checkText('Your Wooden Furniture, Like New', idx, 'en', { heading: true })).toBeNull();
    expect(checkText('Since 1980, Like New', idx, 'en', { heading: true })).toBe('number');
  });

  it('allows WhatsApp only when the business has it', () => {
    expect(checkText('Escríbanos por WhatsApp', indexFacts({ business: { name: 'X' } }))).toBe('name');
    expect(checkText('Escríbanos por WhatsApp', indexFacts({ business: { name: 'X' }, contact_channels: ['WhatsApp'] }))).toBeNull();
  });

  it.each(['Escríbenos hoy', 'Te esperamos', 'Visitá nuestra tienda, vos sabés', 'Tu mueble como nuevo', 'Si tenés dudas, llamanos'])('rejects informal Spanish: %j', (text) => {
    expect(checkText(text, indexFacts({ business: { name: 'X' } }), 'es')).toBe('tuteo');
  });

  it('accepts usted, and does not apply the usted check to English', () => {
    const idx = indexFacts({ business: { name: 'X' } });
    expect(checkText('Lo esperamos con gusto', idx, 'es')).toBeNull();
    expect(checkText('Su mueble como nuevo', idx, 'es')).toBeNull();
    expect(checkText('We look forward to seeing you', idx, 'en')).toBeNull();
  });

  it('accepts facts the model was given: area, business name, Costa Rica, WhatsApp', () => {
    const idx = indexFacts(factsForDraft(r, facts, shownSlots(r, r.loadTemplate('general'), facts), false));
    expect(checkText('Taller de muebles en Santa Ana, Costa Rica', idx)).toBeNull();
    expect(checkText('En Taller Los Robles le respondemos por WhatsApp', idx)).toBeNull();
  });

  it('rejects a phone or email that are facts but were not given to the model for that slot', () => {
    // The general template's slots don't use contact facts, so they are not in the draft data at all.
    const data = factsForDraft(r, facts, shownSlots(r, r.loadTemplate('general'), facts), false);
    expect(JSON.stringify(data)).not.toContain('+50660000000');
    expect(JSON.stringify(data)).not.toContain('hola@');
    const idx = indexFacts(data);
    expect(checkText('Escríbanos al +506 6000 0000', idx)).toBe('phone');
    expect(checkText('Escríbanos a hola@tallerlosrobles.example', idx)).toBe('email');
  });
});
