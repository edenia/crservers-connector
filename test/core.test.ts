import { beforeEach, describe, expect, it } from 'vitest';
import { DeployCore, DeployError, sha256 } from '../src/deploy/core.js';
import { MemorySiteFs } from '../src/deploy/sitefs.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';

const SITE = 'site-1';
const b = (s: string) => Buffer.from(s);

let fs: MemorySiteFs;
let blobs: MemoryBlobStore;
let core: DeployCore;

beforeEach(() => {
  fs = new MemorySiteFs({ 'index.html': '<h1>v1</h1>', 'assets/a.css': 'a{}', 'old.html': 'old' });
  blobs = new MemoryBlobStore();
  core = new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs });
});

async function publishChange(change: (draftId: string) => Promise<unknown>) {
  const d = await core.startDraft(SITE, fs);
  await change(d.id);
  await core.preview(d.id, SITE, fs);
  return core.publish(d.id, SITE, fs, 'test');
}

const noTemps = () => [...fs.files.keys()].filter((p) => p.includes('.crs-tmp-'));

describe('drafts and reads', () => {
  it('stages changes without touching the live site', async () => {
    const d = await core.startDraft(SITE, fs);
    const res = await core.writeFiles(d.id, SITE, fs, [{ path: '/index.html', content: b('<h1>v2</h1>') }]);
    expect(res).toEqual([{ path: 'index.html', ok: true }]);
    expect(fs.text('index.html')).toBe('<h1>v1</h1>');
    expect((await core.readFile(SITE, fs, 'index.html', d.id)).text).toBe('<h1>v2</h1>');
    expect((await core.readFile(SITE, fs, 'index.html')).text).toBe('<h1>v1</h1>');
  });

  it('snapshot lists the site as the draft would leave it and reads from the draft first', async () => {
    const d = await core.startDraft(SITE, fs);
    const livePaths = (await core.snapshot(SITE, fs)).files.map((f) => f.path);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('<h1>v2</h1>') }, { path: 'zz/new.html', content: b('new') }]);
    const gone = livePaths.find((p) => p !== 'index.html')!;
    await core.deleteFiles(d.id, SITE, fs, [gone]);
    const view = await core.snapshot(SITE, fs, d.id);
    expect(view.files.map((f) => f.path)).toEqual([...livePaths.filter((p) => p !== gone), 'zz/new.html'].sort((x, y) => x.localeCompare(y)));
    expect(view.files.find((f) => f.path === 'zz/new.html')!.size).toBe(3);
    expect([...view.deleted]).toEqual([gone]);
    expect((await core.snapshot(SITE, fs)).deleted.size).toBe(0);
    expect((await view.read('index.html')).toString()).toBe('<h1>v2</h1>');
    expect((await (await core.snapshot(SITE, fs)).read('index.html')).toString()).toBe('<h1>v1</h1>');
  });

  it('rejects disallowed paths per file and keeps the rest', async () => {
    const d = await core.startDraft(SITE, fs);
    const res = await core.writeFiles(d.id, SITE, fs, [
      { path: 'ok.html', content: b('x') },
      { path: 'evil.php', content: b('<?php') },
      { path: '../x.html', content: b('x') },
      { path: 'contact.php', content: b('x') },
    ]);
    expect(res.map((r) => r.ok)).toEqual([true, false, false, false]);
  });

  it('lists the draft view with staged additions and deletions', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'new/page.html', content: b('n') }]);
    await core.deleteFiles(d.id, SITE, fs, ['old.html']);
    const paths = (await core.listFiles(SITE, fs, '', d.id)).map((e) => e.path);
    expect(paths).toEqual(['assets', 'index.html', 'new']);
  });

  it('reports a missing folder as not found, also when the FTP listing is refused', async () => {
    await expect(core.listFiles(SITE, fs, 'prueba-fotos43')).rejects.toMatchObject({ code: 'not_found' });
    await expect(core.listFiles(SITE, fs, 'assets/nope/deeper')).rejects.toMatchObject({ code: 'not_found' });
    // FTP answers 450 for a missing folder instead of an empty list.
    const refusing = Object.assign(Object.create(fs), {
      list: async (dir: string) => {
        if (dir && !fs.files.has(`${dir}/`) && ![...fs.files.keys()].some((p) => p.startsWith(`${dir}/`))) throw new Error(`450 /${dir}: No such file or directory`);
        return fs.list(dir);
      },
    }) as MemorySiteFs;
    await expect(core.listFiles(SITE, refusing, 'prueba-fotos43')).rejects.toMatchObject({ code: 'not_found' });
    expect((await core.listFiles(SITE, refusing, 'assets')).map((e) => e.path)).toEqual(['assets/a.css']);
  });

  it('lists a folder that only exists in the draft', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'new/page.html', content: b('n') }]);
    expect((await core.listFiles(SITE, fs, 'new', d.id)).map((e) => e.path)).toEqual(['new/page.html']);
    await expect(core.listFiles(SITE, fs, 'new')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('still surfaces other listing failures', async () => {
    const broken = Object.assign(Object.create(fs), {
      list: async () => {
        throw new Error('connection reset');
      },
    }) as MemorySiteFs;
    await expect(core.listFiles(SITE, broken, '')).rejects.toThrow('connection reset');
    await expect(core.listFiles(SITE, broken, 'assets')).rejects.toThrow('connection reset');
  });

  it('read_file withholds files that may hold secrets, and they cannot be written or deleted', async () => {
    fs.put('wp-config.php', b("define('DB_PASSWORD', 'hunter2');"));
    const r = await core.readFile(SITE, fs, 'wp-config.php');
    expect(r).toEqual({ path: 'wp-config.php', size: 33, hash: sha256(b("define('DB_PASSWORD', 'hunter2');")), secret: true });
    const d = await core.startDraft(SITE, fs);
    const [w] = await core.writeFiles(d.id, SITE, fs, [{ path: 'private/options.json', content: b('{}') }]);
    expect(w).toMatchObject({ ok: false, error: expect.stringContaining('passwords or keys') });
    const [del] = await core.deleteFiles(d.id, SITE, fs, ['wp-config.php']);
    expect(del).toMatchObject({ ok: false, error: expect.stringContaining('passwords or keys') });
  });

  it('read_file returns metadata only for binary files', async () => {
    fs.put('assets/img.jpg', Buffer.alloc(10, 1));
    const r = await core.readFile(SITE, fs, 'assets/img.jpg');
    expect(r.text).toBeUndefined();
    expect(r.hash).toBe(sha256(Buffer.alloc(10, 1)));
  });
});

describe('someone saves a file while the draft or the preview is working', () => {
  /** Runs `act` once, while `path` is being read. */
  const during = (path: string, act: () => void) => {
    fs.failOn = (op, p) => {
      if (op === 'read' && p === path) {
        fs.failOn = null;
        act();
      }
      return false;
    };
  };

  it.each(['write', 'delete'] as const)('a file saved after its folder was looked at is a conflict (%s)', async (how) => {
    fs.put('b.html', 'b');
    const d = await core.startDraft(SITE, fs);
    during('index.html', () => fs.put('b.html', 'saved by the client'));
    if (how === 'write') await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('v2') }, { path: 'b.html', content: b('v2') }]);
    else await core.deleteFiles(d.id, SITE, fs, ['index.html', 'b.html']);
    expect((await core.preview(d.id, SITE, fs)).conflicts).toEqual(['b.html']);
    await expect(core.publish(d.id, SITE, fs, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(fs.text('b.html')).toBe('saved by the client');
  });

  it('a file removed while the preview compares is a conflict, not a failure', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('v2') }, { path: 'old.html', content: b('v2') }]);
    during('index.html', () => fs.files.delete('old.html'));
    expect((await core.preview(d.id, SITE, fs)).conflicts).toEqual(['old.html']);
  });

  it('a new file that someone else creates meanwhile is a conflict', async () => {
    const d = await core.startDraft(SITE, fs);
    during('index.html', () => fs.put('new.html', 'theirs'));
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('v2') }, { path: 'new.html', content: b('mine') }]);
    expect((await core.preview(d.id, SITE, fs)).conflicts).toEqual(['new.html']);
    expect(fs.text('new.html')).toBe('theirs');
  });
});

describe('publish', () => {
  it('requires a preview of the current draft version', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('v2') }]);
    await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'not_previewed' });
    await core.preview(d.id, SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('v3') }]);
    await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'not_previewed' });
    await core.preview(d.id, SITE, fs);
    await expect(core.publish(d.id, SITE, fs, 't')).resolves.toMatchObject({ number: 1 });
    expect(fs.text('index.html')).toBe('v3');
  });

  it('applies writes and deletes, leaves no temp files, records a revert record', async () => {
    const rel = await publishChange(async (id) => {
      await core.writeFiles(id, SITE, fs, [
        { path: 'index.html', content: b('v2') },
        { path: 'new.html', content: b('new') },
      ]);
      await core.deleteFiles(id, SITE, fs, ['old.html']);
    });
    expect(fs.text('index.html')).toBe('v2');
    expect(fs.text('new.html')).toBe('new');
    expect(fs.files.has('old.html')).toBe(false);
    expect(noTemps()).toEqual([]);
    expect(rel.files.map((f) => [f.path, f.beforeHash !== null, f.afterHash !== null])).toEqual([
      ['index.html', true, true],
      ['new.html', false, true],
      ['old.html', true, false],
    ]);
  });

  it('refuses when the live file changed after the draft based on it', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('mine') }]);
    fs.put('index.html', 'someone else via FTP');
    const summary = await core.preview(d.id, SITE, fs);
    expect(summary.conflicts).toEqual(['index.html']);
    await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: ['index.html'] });
    expect(fs.text('index.html')).toBe('someone else via FTP');
  });

  it('flags a change made between draft start and first touch', async () => {
    const d = await core.startDraft(SITE, fs);
    fs.put('index.html', 'changed after start');
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('mine') }]);
    expect((await core.preview(d.id, SITE, fs)).conflicts).toEqual(['index.html']);
  });

  it('honours base_hash from read_file', async () => {
    const before = await core.readFile(SITE, fs, 'index.html');
    fs.put('index.html', 'edited in between');
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('mine'), baseHash: before.hash }]);
    expect((await core.preview(d.id, SITE, fs)).conflicts).toEqual(['index.html']);
  });

  it('phase 1 failure: nothing live changes, temps cleaned', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [
      { path: 'index.html', content: b('v2') },
      { path: 'z.html', content: b('z') },
    ]);
    await core.preview(d.id, SITE, fs);
    fs.failOn = (op, p) => op === 'write' && p.endsWith('-z.html');
    await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'publish_failed' });
    expect(fs.text('index.html')).toBe('<h1>v1</h1>');
    expect(fs.files.has('z.html')).toBe(false);
    expect(noTemps()).toEqual([]);
    expect(await core.listReleases(SITE)).toEqual([]);
    expect(blobs.blobs.size).toBe(0);
  });

  it('phase 2 failure: already-applied paths are rolled back', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [
      { path: 'index.html', content: b('v2') },
      { path: 'new.html', content: b('new') },
    ]);
    await core.deleteFiles(d.id, SITE, fs, ['old.html']);
    await core.preview(d.id, SITE, fs);
    fs.failOn = (op, p) => op === 'remove' && p === 'old.html';
    await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'publish_failed' });
    fs.failOn = null;
    expect(fs.text('index.html')).toBe('<h1>v1</h1>');
    expect(fs.files.has('new.html')).toBe(false);
    expect(fs.text('old.html')).toBe('old');
    expect(noTemps()).toEqual([]);
  });

  describe('a file the client saves while the publish uploads', () => {
    /** Runs `edit` once, when the first temporary upload arrives: after the publish check, before go-live. */
    const duringUpload = (edit: () => void) => {
      let done = false;
      fs.failOn = (op, p) => {
        if (!done && op === 'write' && p.includes('.crs-tmp-')) {
          done = true;
          edit();
        }
        return false;
      };
    };
    const draft = async () => {
      const d = await core.startDraft(SITE, fs);
      await core.writeFiles(d.id, SITE, fs, [
        { path: 'about.html', content: b('about') },
        { path: 'index.html', content: b('v2') },
        { path: 'new.html', content: b('new') },
      ]);
      await core.deleteFiles(d.id, SITE, fs, ['old.html']);
      await core.preview(d.id, SITE, fs);
      return d;
    };

    it.each([
      ['an edited page', 'index.html'],
      ['an edit of the same length', 'index.html', '<h1>v9</h1>'],
      ['a new page at the same path', 'new.html'],
      ['a page the draft deletes', 'old.html'],
    ])('%s is kept, and the rest is rolled back', async (_name, path, text = 'by the client') => {
      const before = new Map([...fs.files.keys()].map((p) => [p, fs.text(p)]));
      const d = await draft();
      duringUpload(() => fs.put(path, text));
      await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: [path], message: expect.stringContaining('Nothing was published') });
      fs.failOn = null;
      before.set(path, text);
      expect(new Map([...fs.files.keys()].map((p) => [p, fs.text(p)]))).toEqual(before);
      expect(await core.listReleases(SITE)).toEqual([]);
      expect(blobs.blobs.size).toBe(0);
      // The draft still knows it was made from the older file: publishing again is refused too.
      await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict' });
      expect(fs.text(path)).toBe(text);
    });

    it('saved after the first file went live: rolled back, and the file is kept', async () => {
      const d = await draft();
      let done = false;
      fs.failOn = (op, p) => {
        if (!done && op === 'rename' && p.includes('about.html')) {
          done = true;
          fs.put('index.html', 'by the client');
        }
        return false;
      };
      await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: ['index.html'], message: expect.stringContaining('rolled back') });
      expect(done).toBe(true);
      expect(fs.text('index.html')).toBe('by the client');
      expect(fs.files.has('about.html')).toBe(false);
      expect(noTemps()).toEqual([]);
    });

    it('saved while a rollback uploads the old version: the file is kept', async () => {
      const d = await draft();
      let live = false;
      let done = false;
      fs.failOn = (op, p) => {
        if (op === 'remove' && p === 'old.html') return (live = true); // the publish fails after index.html went live
        if (live && !done && op === 'write' && p.includes('.crs-tmp-')) {
          done = true;
          fs.put('index.html', 'by the client');
        }
        return false;
      };
      await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'publish_failed' });
      expect(done).toBe(true);
      expect(fs.text('index.html')).toBe('by the client');
      expect(fs.files.has('about.html')).toBe(false);
      expect(noTemps()).toEqual([]);
    });

    describe('saved again with the same size in the same second', () => {
      const SECOND = '2027-01-01T00:00:00.000Z';
      const put = (path: string, text: string, modified: string) => void fs.files.set(path, { data: b(text), modified });

      it.each(['replaced', 'deleted'] as const)('a file to be %s is compared by content', async (how) => {
        put('b.html', 'before', SECOND);
        const d = await core.startDraft(SITE, fs);
        await core.writeFiles(d.id, SITE, fs, [{ path: 'a.html', content: b('new page') }]);
        if (how === 'replaced') await core.writeFiles(d.id, SITE, fs, [{ path: 'b.html', content: b('v2') }]);
        else await core.deleteFiles(d.id, SITE, fs, ['b.html']);
        await core.preview(d.id, SITE, fs);
        fs.failOn = (op, p) => {
          if (op === 'rename' && p.endsWith('a.html')) put('b.html', 'CLIENT', SECOND); // after every file was compared
          return false;
        };
        await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: ['b.html'] });
        expect(fs.text('b.html')).toBe('CLIENT');
        expect(fs.files.has('a.html')).toBe(false);
        expect(noTemps()).toEqual([]);
      });

      it('in a publish that only deletes', async () => {
        const now = new Date().toISOString();
        put('b.html', 'before', now);
        const d = await core.startDraft(SITE, fs);
        await core.deleteFiles(d.id, SITE, fs, ['assets/a.css', 'b.html']);
        await core.preview(d.id, SITE, fs);
        fs.failOn = (op, p) => {
          if (op === 'remove' && p === 'assets/a.css') put('b.html', 'CLIENT', now);
          return false;
        };
        await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: ['b.html'] });
        expect(fs.text('b.html')).toBe('CLIENT');
        expect(fs.text('assets/a.css')).toBe('a{}');
      });

      it('older files are not downloaded a second time', async () => {
        const d = await draft();
        let live = false;
        let reads = 0;
        fs.failOn = (op) => {
          if (op === 'rename') live = true;
          if (live && op === 'read') reads++;
          return false;
        };
        await core.publish(d.id, SITE, fs, 't');
        expect(reads).toBe(0);
      });
    });

    /** Runs `act` right before the publish compares `path` again (the read after the uploads). */
    const beforeCompare = (path: string, act: () => void) => {
      let uploaded = false;
      fs.failOn = (op, p) => {
        if (op === 'write') uploaded = true;
        if (uploaded && op === 'read' && p === path) {
          fs.failOn = null;
          act();
        }
        return false;
      };
    };

    it('deleted by the client between the listing and the comparison: a conflict, not a failed upload', async () => {
      const d = await draft();
      beforeCompare('index.html', () => void fs.files.delete('index.html'));
      await expect(core.publish(d.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: ['index.html'], message: expect.stringContaining('Nothing was published') });
      expect(fs.files.has('index.html')).toBe(false);
      expect(fs.text('old.html')).toBe('old');
      expect(noTemps()).toEqual([]);
    });

    it('a page the draft deletes too, gone at that moment, is no conflict', async () => {
      const d = await draft();
      beforeCompare('old.html', () => void fs.files.delete('old.html'));
      await core.publish(d.id, SITE, fs, 't');
      expect(fs.text('index.html')).toBe('v2');
    });

    it('a page the draft deletes too, gone during the last look, is no conflict', async () => {
      const d = await draft();
      let live = false;
      fs.failOn = (op, p) => {
        if (op === 'rename' && !live) {
          live = true;
          fs.put('old.html', 'old'); // saved again, unchanged: its date differs, so it is compared once more
        }
        if (live && op === 'read' && p === 'old.html') fs.files.delete('old.html');
        return false;
      };
      await core.publish(d.id, SITE, fs, 't');
      expect(fs.text('index.html')).toBe('v2');
      expect(fs.files.has('old.html')).toBe(false);
    });

    it('a page the draft deletes too, gone at the deletion itself, is no conflict and never comes back', async () => {
      for (const fails of [false, true]) {
        fs.put('index.html', 'v1');
        fs.put('old.html', 'old');
        fs.put('zz.html', 'zz');
        const d = await core.startDraft(SITE, fs);
        await core.writeFiles(d.id, SITE, fs, [{ path: 'index.html', content: b('v2') }]);
        await core.deleteFiles(d.id, SITE, fs, ['old.html', 'zz.html']);
        await core.preview(d.id, SITE, fs);
        fs.failOn = (op, p) => {
          if (op === 'remove' && p === 'old.html') return fs.files.delete('old.html');
          return fails && op === 'remove' && p === 'zz.html';
        };
        const publish = core.publish(d.id, SITE, fs, 't');
        if (fails) await expect(publish).rejects.toMatchObject({ code: 'publish_failed', message: expect.stringContaining('rolled back') });
        else await publish;
        fs.failOn = null;
        expect(fs.files.has('old.html')).toBe(false);
        expect(fs.text('index.html')).toBe(fails ? 'v1' : 'v2');
      }
    });

    it('a page the draft deletes and the client deletes too is no conflict', async () => {
      const d = await draft();
      duringUpload(() => void fs.files.delete('old.html'));
      await core.publish(d.id, SITE, fs, 't');
      expect(fs.text('index.html')).toBe('v2');
      expect(fs.files.has('old.html')).toBe(false);
    });

    it('a big publish lists the folder a few times, not once per file, and still sees a file saved during the upload', async () => {
      const paths = Array.from({ length: 200 }, (_, i) => `p${i}.html`);
      for (const p of paths) fs.put(p, 'old');
      const make = async (text: string) => {
        const d = await core.startDraft(SITE, fs);
        for (let i = 0; i < paths.length; i += 50) await core.writeFiles(d.id, SITE, fs, paths.slice(i, i + 50).map((path) => ({ path, content: b(text) })));
        await core.preview(d.id, SITE, fs);
        return d;
      };
      const d = await make('new');
      const list = fs.list.bind(fs);
      let live = false;
      let lists = 0;
      let before = 0;
      fs.failOn = (op) => {
        if (op === 'rename') live = true;
        return false;
      };
      fs.list = async (dir) => {
        if (live) lists++;
        else before++;
        return list(dir);
      };
      await core.publish(d.id, SITE, fs, 't');
      expect(lists).toBeLessThan(20);
      expect(before).toBeLessThan(20);
      const d2 = await make('newer');
      duringUpload(() => fs.put('p150.html', 'by the client'));
      await expect(core.publish(d2.id, SITE, fs, 't')).rejects.toMatchObject({ code: 'conflict', paths: ['p150.html'] });
      expect(fs.text('p150.html')).toBe('by the client');
      expect(fs.text('p0.html')).toBe('new');
    });

    it('nothing is downloaded between the first file going live and the last', async () => {
      const d = await draft();
      let live = false;
      let reads = 0;
      fs.failOn = (op) => {
        if (op === 'rename') live = true;
        if (op === 'read' && live) reads++;
        return false;
      };
      await core.publish(d.id, SITE, fs, 't');
      expect(live).toBe(true);
      expect(reads).toBe(0);
    });

    it('during an undo: the undo is refused and the file is kept', async () => {
      await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'index.html', content: b('v2') }]));
      duringUpload(() => fs.put('index.html', 'by the client'));
      await expect(core.revert(SITE, fs, 1, 't')).rejects.toMatchObject({ code: 'drift', paths: ['index.html'] });
      fs.failOn = null;
      expect(fs.text('index.html')).toBe('by the client');
      expect(await core.listReleases(SITE)).toHaveLength(1);
    });
  });

  it('serializes publishes per site', async () => {
    const d1 = await core.startDraft(SITE, fs);
    const d2 = await core.startDraft(SITE, fs);
    await core.writeFiles(d1.id, SITE, fs, [{ path: 'index.html', content: b('one') }]);
    await core.writeFiles(d2.id, SITE, fs, [{ path: 'index.html', content: b('two') }]);
    await core.preview(d1.id, SITE, fs);
    await core.preview(d2.id, SITE, fs);
    const results = await Promise.allSettled([core.publish(d1.id, SITE, fs, 'a'), core.publish(d2.id, SITE, fs, 'b')]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'conflict' });
    expect(fs.text('index.html')).toBe('one');
  });
});

describe('revert', () => {
  it('restores the state before a release, and the revert itself can be undone', async () => {
    const r1 = await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'index.html', content: b('v2') }, { path: 'n.html', content: b('n') }]));
    await core.revert(SITE, fs, r1.number, 'test');
    expect(fs.text('index.html')).toBe('<h1>v1</h1>');
    expect(fs.files.has('n.html')).toBe(false);
    const releases = await core.listReleases(SITE);
    expect(releases.map((r) => [r.number, r.cause])).toEqual([[2, 'revert'], [1, 'publish']]);
    await core.revert(SITE, fs, 2, 'test');
    expect(fs.text('index.html')).toBe('v2');
    expect(fs.text('n.html')).toBe('n');
  });

  it('reverting an older release also undoes the later ones', async () => {
    const r1 = await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'index.html', content: b('v2') }]));
    await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'index.html', content: b('v3') }, { path: 'assets/a.css', content: b('b{}') }]));
    await core.revert(SITE, fs, r1.number, 'test');
    expect(fs.text('index.html')).toBe('<h1>v1</h1>');
    expect(fs.text('assets/a.css')).toBe('a{}');
  });

  it('refuses when files changed outside the connector since', async () => {
    const r1 = await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'index.html', content: b('v2') }]));
    fs.put('index.html', 'manual FTP edit');
    await expect(core.revert(SITE, fs, r1.number, 'test')).rejects.toMatchObject({ code: 'drift', paths: ['index.html'] });
    expect(fs.text('index.html')).toBe('manual FTP edit');
  });

  it('keeps only the last 5 releases and frees their blobs', async () => {
    for (let i = 2; i <= 8; i++) await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'index.html', content: b(`v${i}`) }]));
    const releases = await core.listReleases(SITE);
    expect(releases.map((r) => r.number)).toEqual([7, 6, 5, 4, 3]);
    expect(blobs.blobs.size).toBe(5);
    await expect(core.revert(SITE, fs, 2, 't')).rejects.toBeInstanceOf(DeployError);
  });
});

describe('folders of other sites (subdomains created after connecting)', () => {
  it('publish refuses a draft touching a blocked folder; nothing live changes', async () => {
    const d = await core.startDraft(SITE, fs);
    await core.writeFiles(d.id, SITE, fs, [{ path: 'api/index.html', content: b('x') }, { path: 'index.html', content: b('<h1>v2</h1>') }]);
    await core.preview(d.id, SITE, fs);
    const e = await core.publish(d.id, SITE, fs, 'test', undefined, ['api']).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DeployError);
    expect((e as DeployError).code).toBe('other_site');
    expect((e as DeployError).paths).toEqual(['api/index.html']);
    expect(fs.text('index.html')).toBe('<h1>v1</h1>');
    expect(fs.files.has('api/index.html')).toBe(false);
    // A folder name that only starts the same way isn't blocked.
    expect((await core.publish(d.id, SITE, fs, 'test', undefined, ['ap'])).number).toBe(1);
  });

  it('revert refuses when the releases it undoes touched a now-blocked folder', async () => {
    await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'api/x.html', content: b('x') }]));
    const e = await core.revert(SITE, fs, 1, 'test', ['api']).catch((x: unknown) => x);
    expect((e as DeployError).code).toBe('other_site');
    expect(fs.text('api/x.html')).toBe('x');
    expect((await core.revert(SITE, fs, 1, 'test')).number).toBe(2);
  });
});

describe('folders emptied by a publish', () => {
  it('removes folders a delete left empty, deepest first, and keeps folders that still hold files', async () => {
    fs.put('portfolio/old-project/index.html', 'p');
    fs.put('portfolio/old-project/gallery/1.jpg', 'i');
    fs.put('portfolio/other/index.html', 'o');
    await publishChange((id) => core.deleteFiles(id, SITE, fs, ['portfolio/old-project/index.html', 'portfolio/old-project/gallery/1.jpg']));
    expect(fs.removedDirs).toEqual(['portfolio/old-project/gallery', 'portfolio/old-project']);
    expect(fs.text('portfolio/other/index.html')).toBe('o');
  });

  it('never removes the web root, and a folder that still holds a file stays', async () => {
    fs.put('blog/post/index.html', 'p');
    fs.put('blog/post/cover.jpg', 'c');
    await publishChange((id) => core.deleteFiles(id, SITE, fs, ['old.html', 'blog/post/index.html']));
    expect(fs.removedDirs).toEqual([]);
  });

  it('a failure removing a folder does not fail the publish', async () => {
    fs.put('gone/index.html', 'g');
    fs.removeEmptyDir = async () => {
      throw new Error('server refused');
    };
    const rel = await publishChange((id) => core.deleteFiles(id, SITE, fs, ['gone/index.html']));
    expect(rel.files.map((f) => f.path)).toEqual(['gone/index.html']);
    expect(fs.files.has('gone/index.html')).toBe(false);
  });

  it('a revert also removes folders its own deletions leave empty', async () => {
    const rel = await publishChange((id) => core.writeFiles(id, SITE, fs, [{ path: 'new/page.html', content: b('n') }]));
    await core.revert(SITE, fs, rel.number, 'test');
    expect(fs.files.has('new/page.html')).toBe(false);
    expect(fs.removedDirs).toEqual(['new']);
  });

  it('stops at the folder limit, and a failed listing (the connection) ends the clean-up without failing the publish', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, '0')}/index.html`);
    for (const p of many) fs.put(p, 'x');
    await publishChange((id) => core.deleteFiles(id, SITE, fs, many));
    expect(fs.removedDirs).toHaveLength(20);
    fs.put('a/index.html', 'a');
    fs.put('b/index.html', 'b');
    const list = fs.list.bind(fs);
    let calls = 0;
    fs.list = async (d) => {
      // The clean-up's first listing: both files are deleted by then.
      if (!fs.files.has('b/index.html') && ++calls === 1) throw new Error('connection lost');
      return list(d);
    };
    const before = fs.removedDirs.length;
    const rel = await publishChange((id) => core.deleteFiles(id, SITE, fs, ['a/index.html', 'b/index.html']));
    expect(rel.files).toHaveLength(2);
    expect(calls).toBe(1);
    expect(fs.removedDirs.length - before).toBe(0);
  });

  it('reverting the release brings the page back into its folder', async () => {
    fs.put('portfolio/old-project/index.html', 'p');
    const rel = await publishChange((id) => core.deleteFiles(id, SITE, fs, ['portfolio/old-project/index.html']));
    expect(fs.removedDirs).toEqual(['portfolio/old-project', 'portfolio']);
    await core.revert(SITE, fs, rel.number, 'test');
    expect(fs.text('portfolio/old-project/index.html')).toBe('p');
  });
});
