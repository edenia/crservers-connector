import { describe, expect, it, vi } from 'vitest';
import { parseLayout, type ClientAreaApi, type LayoutSite } from '../src/auth/clientarea.js';
import { LayoutSync, LayoutUnavailable } from '../src/auth/layout.js';
import type { Site, SiteRepo } from '../src/sites.js';

const mk = (domain: string, kind: Site['kind'], protectedDirs: string[], checked: Date | null = null): Site => ({
  id: domain, serviceId: 88, domain, kind, status: 'active', approveEveryPublish: false, protectedDirs, layoutCheckedAt: checked,
});

/** Just enough of SiteRepo for LayoutSync, in memory. */
function repo(sites: Site[]) {
  const byId = new Map(sites.map((s) => [s.id, { ...s }]));
  return {
    byId: async (id: string) => byId.get(id),
    byService: async (n: number) => [...byId.values()].filter((s) => s.serviceId === n),
    setLayout: async (id: string, kind: Site['kind'], dirs: string[], ifStill?: Date | null) => {
      const s = byId.get(id)!;
      if (ifStill !== undefined && s.layoutCheckedAt?.getTime() !== ifStill?.getTime()) return;
      byId.set(id, { ...s, kind, protectedDirs: dirs, layoutCheckedAt: new Date() });
    },
  } as unknown as SiteRepo;
}

describe('client area layout answer', () => {
  it('accepts sites with their protected folders', () => {
    expect(parseLayout([{ domain: 'Main.example', kind: 'main', protected_dirs: ['api'] }, { domain: 'api.main.example', kind: 'subdomain', protected_dirs: [] }])).toEqual([
      { domain: 'main.example', kind: 'main', protected_dirs: ['api'] },
      { domain: 'api.main.example', kind: 'subdomain', protected_dirs: [] },
    ]);
  });

  it('refuses anything unexpected', () => {
    for (const bad of [[], 'x', [{ domain: 'a.example', kind: 'main' }], [{ domain: 'a.example', kind: 'pointer', protected_dirs: [] }], [{ domain: 'a.example', kind: 'main', protected_dirs: ['../x'] }]]) {
      expect(() => parseLayout(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('layout refresh', () => {
  const answer = (sites: LayoutSite[]): ClientAreaApi => ({ exchange: async () => null, layout: async () => sites });

  it('picks up a subdomain created after connecting, for every site of the service', async () => {
    const r = repo([mk('main.example', 'main', []), mk('beta.example', 'secondary', [])]);
    let calls = 0;
    const ca: ClientAreaApi = { exchange: async () => null, layout: async () => (calls++, [
      { domain: 'main.example', kind: 'main', protected_dirs: ['api'] },
      { domain: 'beta.example', kind: 'secondary', protected_dirs: [] },
      { domain: 'api.main.example', kind: 'subdomain', protected_dirs: [] },
    ]) };
    const sync = new LayoutSync(r, ca);
    const site = (await r.byId('main.example'))!;
    expect((await sync.fresh(site, true)).protectedDirs).toEqual(['api']);
    // One call per service refreshes its other sites too, and a fresh layout isn't asked again.
    const other = (await r.byId('beta.example'))!;
    expect(other.layoutCheckedAt).not.toBeNull();
    await sync.fresh(other, true);
    expect(calls).toBe(1);
  });

  it('asks again once the stored layout is older than the limit', async () => {
    let now = 1_000_000;
    let calls = 0;
    const r = repo([mk('a.example', 'main', [], new Date(now))]);
    const sync = new LayoutSync(r, { exchange: async () => null, layout: async () => (calls++, [{ domain: 'a.example', kind: 'main', protected_dirs: [] }]) }, 60_000, () => now);
    await sync.fresh((await r.byId('a.example'))!, true);
    expect(calls).toBe(0);
    now += 61_000;
    await sync.fresh((await r.byId('a.example'))!, true);
    expect(calls).toBe(1);
  });

  it('strict refuses when the client area cannot answer; relaxed keeps the stored layout', async () => {
    const r = repo([mk('a.example', 'main', ['dev'])]);
    const sync = new LayoutSync(r, { exchange: async () => null, layout: async () => { throw new Error('down'); } });
    const site = (await r.byId('a.example'))!;
    await expect(sync.fresh(site, true)).rejects.toBeInstanceOf(LayoutUnavailable);
    expect((await sync.fresh(site, false)).protectedDirs).toEqual(['dev']);
    // An older client area without the layout call counts as "can't answer".
    await expect(new LayoutSync(r, { exchange: async () => null }).fresh(site, true)).rejects.toBeInstanceOf(LayoutUnavailable);
  });

  it('a site missing from the answer keeps its stored layout', async () => {
    const r = repo([mk('gone.example', 'subdomain', ['x'])]);
    const sync = new LayoutSync(r, answer([{ domain: 'other.example', kind: 'main', protected_dirs: [] }]));
    expect((await sync.fresh((await r.byId('gone.example'))!, true)).protectedDirs).toEqual(['x']);
  });

  describe('an old stored layout', () => {
    const OLD = new Date(0);
    /** A client area that answers only when told to. */
    const slow = () => {
      let calls = 0;
      let settle!: { ok: () => void; down: () => void };
      const layout = () => {
        calls++;
        return new Promise<LayoutSite[]>((resolve, reject) => {
          settle = { ok: () => resolve([{ domain: 'a.example', kind: 'main', protected_dirs: ['dev', 'shop'] }]), down: () => reject(new Error('down')) };
        });
      };
      return { ca: { exchange: async () => null, layout } as ClientAreaApi, calls: () => calls, ok: () => settle.ok(), down: () => settle.down() };
    };
    const settled = async (p: Promise<unknown>) => {
      let done = false;
      const mark = () => void (done = true);
      p.then(mark, mark);
      await new Promise((r) => setTimeout(r, 20));
      return done;
    };

    it('an answer that arrives after a sign-in stored a newer layout does not replace it', async () => {
      const r = repo([mk('a.example', 'main', ['dev'], OLD)]);
      const area = slow();
      const publish = new LayoutSync(r, area.ca).fresh((await r.byId('a.example'))!, true);
      await vi.waitFor(() => expect(area.calls()).toBe(1));
      await r.setLayout('a.example', 'main', ['dev', 'shop', 'nuevo']);
      area.ok(); // asked before "nuevo" existed
      expect((await publish).protectedDirs).toEqual(['dev', 'shop', 'nuevo']);
      expect((await r.byId('a.example'))!.protectedDirs).toEqual(['dev', 'shop', 'nuevo']);
    });

    it('reading and drafting use it at once and refresh it in the background', async () => {
      const r = repo([mk('a.example', 'main', ['dev'], OLD)]);
      const area = slow();
      const sync = new LayoutSync(r, area.ca);
      expect((await sync.fresh((await r.byId('a.example'))!, false)).protectedDirs).toEqual(['dev']);
      expect(area.calls()).toBe(1);
      area.ok();
      await vi.waitFor(async () => expect((await r.byId('a.example'))!.protectedDirs).toEqual(['dev', 'shop']));
    });

    it('publishing waits for the answer, also when a background refresh is already running', async () => {
      const r = repo([mk('a.example', 'main', ['dev'], OLD)]);
      const area = slow();
      const sync = new LayoutSync(r, area.ca);
      const site = (await r.byId('a.example'))!;
      await sync.fresh(site, false);
      const publish = sync.fresh(site, true);
      expect(await settled(publish)).toBe(false);
      area.ok();
      expect((await publish).protectedDirs).toEqual(['dev', 'shop']);
      expect(area.calls()).toBe(1);
    });

    it('a background refresh that fails is logged and never left unhandled', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const r = repo([mk('a.example', 'main', ['dev'], OLD)]);
        const area = slow();
        expect((await new LayoutSync(r, area.ca).fresh((await r.byId('a.example'))!, false)).protectedDirs).toEqual(['dev']);
        area.down();
        await new Promise((res) => setTimeout(res, 20));
        expect(warn.mock.calls.filter(([l]) => String(l).includes('layout_refresh_failed'))).toHaveLength(1);
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
        warn.mockRestore();
      }
    });

    it('publishing asks once more when the background refresh it waited for fails, and is refused if that fails too', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const second of ['ok', 'down'] as const) {
        const r = repo([mk('a.example', 'main', ['dev'], OLD)]);
        const area = slow();
        const sync = new LayoutSync(r, area.ca);
        const site = (await r.byId('a.example'))!;
        await sync.fresh(site, false);
        const publish = sync.fresh(site, true).then((x) => x.protectedDirs, (e: unknown) => e);
        area.down();
        await vi.waitFor(() => expect(area.calls()).toBe(2));
        area[second]();
        if (second === 'ok') expect(await publish).toEqual(['dev', 'shop']);
        else expect(await publish).toBeInstanceOf(LayoutUnavailable);
        expect(area.calls()).toBe(2);
      }
      warn.mockRestore();
    });

    it('a layout that was never confirmed is waited for, even by a draft', async () => {
      const r = repo([mk('a.example', 'main', [])]);
      const area = slow();
      const draft = new LayoutSync(r, area.ca).fresh((await r.byId('a.example'))!, false);
      expect(await settled(draft)).toBe(false);
      area.ok();
      expect((await draft).protectedDirs).toEqual(['dev', 'shop']);
    });
  });
});
