import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { MB, assertContentAllowed, assertWritable, isSecretPath, isTextPath, maxFileBytes, normalizeSiteDir, normalizeSitePath } from './paths.js';
import { baseOf, dirOf, type SiteEntry, type SiteFs } from './sitefs.js';
import { HOME_PAGES, isSkeletonPath, matchesSkeleton } from './skeleton.js';
import type { BlobStore, Draft, DraftChange, DraftInfo, DraftStore, Release, ReleaseFile, ReleaseStore } from './stores.js';

/**
 * Deploy core (docs/ARCHITECTURE.md, "Publishing"): drafts, preview gate, conflict check, revert records,
 * two-phase publish with rollback, and revert. Transport-agnostic: callers pass the
 * site's SiteFs.
 */

export type DeployErrorCode =
  | 'not_found'
  | 'expired'
  | 'invalid'
  | 'limit'
  | 'not_previewed'
  | 'conflict'
  | 'drift'
  | 'not_revertible'
  | 'publish_failed'
  /** As publish_failed, with files that could not be put back and no release to undo it with: support must help. */
  | 'publish_unrecorded'
  | 'other_site'
  /** The site's server could not be reached (ftplimit.ts): nothing is known about its files. */
  | 'unavailable'
  /** The server refused the site's login (ftplogins.ts): as unavailable, but trying again doesn't help. */
  | 'login_refused'
  /** The site was suspended, or the connection lost it, while a publish or revert was on its way (sites.ts, checkMayPublish). */
  | 'paused'
  | 'disconnected';

/** Asked once, right before the first change to the live site; throws NotAllowed to stop there with nothing changed. */
export type BeforeLive = () => Promise<void>;

export class DeployError extends Error {
  constructor(
    readonly code: DeployErrorCode,
    message: string,
    readonly paths: string[] = [],
  ) {
    super(message);
    this.name = 'DeployError';
  }
}

/** What a BeforeLive check throws. */
export class NotAllowed extends DeployError {}

export interface DeployCoreOptions {
  drafts: DraftStore;
  releases: ReleaseStore;
  blobs: BlobStore;
  /** Releases kept with revert records per site (default 5). */
  keepReleases?: number;
  draftTtlMs?: number;
  maxDraftBytes?: number;
  maxDraftFiles?: number;
  now?: () => Date;
  /** Waits between attempts to put files back after a publish lost its connection. */
  restoreDelaysMs?: number[];
}

export interface FileInput {
  path: string;
  content: Buffer;
  /** Hash the AI based its change on (from read_file); overrides the recorded base. */
  baseHash?: string;
}

export interface ReadResult {
  path: string;
  size: number;
  hash: string;
  /** Present for text files up to 1 MB, unless the file may hold secrets. */
  text?: string;
  /** The file may hold passwords or keys (paths.ts isSecretPath): content withheld. */
  secret?: boolean;
}

/** The files of a site as the live site or a draft holds them (DeployCore.snapshot). */
export interface SiteView {
  files: { path: string; size: number }[];
  /** Live files the draft deletes (not in `files`). */
  deleted: Set<string>;
  read: (path: string) => Promise<Buffer>;
}

export interface WriteResult {
  path: string;
  ok: boolean;
  error?: string;
}

export interface PreviewSummary {
  added: string[];
  modified: string[];
  deleted: string[];
  conflicts: string[];
  /** The hosting's placeholder files this draft removes (also in `deleted`); see skeleton.ts. */
  placeholders: string[];
  /** Paths changed since the previous preview of this draft (empty on the first one). */
  changedSincePreview: ChangedFile[];
  /** How many of the draft's files each source changed last ("Claude": 12, "upload link": 3). */
  changedBy: Record<string, number>;
}

export interface ChangedFile {
  path: string;
  at: string;
  by: string;
  /** The file was taken out of the draft (it existed only there). */
  removed_from_draft?: true;
}

/** Default source of a change when the caller names none. */
export const BY_ASSISTANT = 'assistant';
/** Source of the placeholder deletions the preview plans itself (skeleton.ts). */
export const BY_SERVER = 'CR Servers';
/** Source of files that arrive through an upload link (src/upload/upload.ts). */
export const BY_UPLOAD_LINK = 'upload link';

/** Paths of a draft changed after the version it was last previewed at, newest first. */
function changedAfter(d: Pick<Draft, 'changes'>, version: number | null): ChangedFile[] {
  if (version === null) return [];
  return [...d.changes]
    .filter(([, c]) => c.v > version)
    .sort((a, b) => b[1].v - a[1].v || a[0].localeCompare(b[0]))
    .map(([path, c]) => ({ path, at: c.at, by: c.by, ...(c.gone ? { removed_from_draft: true as const } : {}) }));
}

/** Files the draft holds, per source. A Map does the counting: a source can be named "constructor". */
function countBy(changes: Map<string, DraftChange>): Record<string, number> {
  const n = new Map<string, number>();
  for (const c of held(changes)) n.set(c.by, (n.get(c.by) ?? 0) + 1);
  return Object.fromEntries(n);
}

/** Records of the paths the draft still holds (not the ones that left it). */
function held(changes: Map<string, DraftChange>): DraftChange[] {
  return [...changes.values()].filter((c) => !c.gone);
}

/** One sentence for the publish refusal: what changed after the preview the user saw. */
export function stalePreviewMessage(changed: ChangedFile[]): string {
  if (!changed.length) return 'Preview the draft in its current form before publishing';
  const names = changed.slice(0, 8).map((c) => c.path).join(', ');
  const more = changed.length > 8 ? ` and ${changed.length - 8} more` : '';
  const by = [...new Set(changed.map((c) => c.by))].join(', ');
  return `The draft changed after the last preview: ${changed.length} file(s) (${names}${more}), last change at ${changed[0]!.at} by ${by}. If you did not make these changes, another chat or the upload link did: tell the user. Run preview_changeset again, show the user the new summary and link, and publish only after they confirm`;
}

/** Text files larger than this are not returned, searched or edited as text. */
export const READ_TEXT_LIMIT = 1 * MB;

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function fingerprint(e: SiteEntry): string {
  return `${e.size}:${e.modified}`;
}

/** Someone else changed a live file between the publish check and the moment to replace it. */
class ChangedMeanwhile extends DeployError {}

/**
 * Above this many files, the last look before replacing a file may use a listing up to LISTING_REUSE_MS old. The
 * conflict checks before it always may: they compare contents, and commit() looks at every file again.
 */
const BIG_PUBLISH_FILES = 30;
const LISTING_REUSE_MS = 1_000;

/** Looks files up in listings of their folders, and uses a listing again while it is younger than `reuseMs`. */
class Listings {
  /** null: the folder isn't there. */
  private readonly dirs = new Map<string, { at: number; entries: Map<string, SiteEntry> | null }>();

  constructor(
    private readonly fs: SiteFs,
    private readonly reuseMs: number,
  ) {}

  async stat(path: string): Promise<SiteEntry | null> {
    if (!this.reuseMs) return this.fs.stat(path);
    let entries: Map<string, SiteEntry> | null;
    try {
      entries = await this.folder(dirOf(path));
    } catch (e) {
      if (unreachable(e)) throw e; // as fs.stat: no second try against a server that refuses
      return this.fs.stat(path); // it decides what the failure means
    }
    const e = entries?.get(path);
    return e?.type === 'file' ? e : null;
  }

  private async folder(dir: string): Promise<Map<string, SiteEntry> | null> {
    const known = this.dirs.get(dir);
    if (known && Date.now() - known.at < this.reuseMs) return known.entries;
    const at = Date.now();
    let entries: Map<string, SiteEntry> | null;
    try {
      entries = new Map((await this.fs.list(dir)).map((e) => [e.path, e]));
    } catch (e) {
      // Not there only if the folder above lists without it; a failed connection says nothing.
      if (!dir || unreachable(e) || (await this.folder(dirOf(dir)))?.has(dir)) throw e;
      entries = null;
    }
    this.dirs.set(dir, { at, entries });
    return entries;
  }
}

/** Whether the site's server can't be reached (as `isUnavailable`, which imports this file). */
function unreachable(e: unknown): boolean {
  return e instanceof DeployError && (e.code === 'unavailable' || e.code === 'login_refused');
}

/** For a publish that only deletes: a file saved this recently, by our own clock, is compared again. */
const RECENT_MS = 10_000;
const ISO_DATE = /^\d{4}-\d\d-\d\dT/;

/** The newest date among our own uploads, by the server's clock. Undefined without uploads or exact dates. */
function lastSaved(uploads: (SiteEntry | null)[]): string | undefined {
  return uploads.flatMap((e) => (e && ISO_DATE.test(e.modified) ? [e.modified] : [])).sort().at(-1);
}

/**
 * Listings give dates to the second, so a save with the same size in the second of the comparison would look like no
 * change at all. That is only possible for a file as new as our uploads (`since`), which ended just before it.
 * A server without exact dates: always possible.
 */
function sameSecond(st: SiteEntry, since: string): boolean {
  return !ISO_DATE.test(st.modified) || st.modified >= since;
}

/** A refused login keeps its own code, because "try again" is the wrong advice for it. Only for failures that left nothing changed. */
function failureCode(e: unknown): DeployErrorCode {
  return e instanceof DeployError && e.code === 'login_refused' ? e.code : 'publish_failed';
}

function tempName(path: string): string {
  return joinPath(dirOf(path), `.crs-tmp-${randomBytes(6).toString('hex')}-${baseOf(path)}`);
}

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** Limits of the empty-folder clean-up after a publish or revert (removeEmptiedDirs). */
export const EMPTIED_DIRS_MAX = 20;
export const EMPTIED_DIRS_BUDGET_MS = 10_000;

export class DeployCore {
  private readonly drafts: DraftStore;
  private readonly releases: ReleaseStore;
  private readonly blobs: BlobStore;
  private readonly keepReleases: number;
  private readonly draftTtlMs: number;
  private readonly maxDraftBytes: number;
  private readonly maxDraftFiles: number;
  private readonly now: () => Date;
  private readonly restoreDelaysMs: number[];
  private readonly siteLocks = new Map<string, Promise<unknown>>();
  private readonly draftLocks = new Map<string, Promise<unknown>>();

  constructor(opts: DeployCoreOptions) {
    this.restoreDelaysMs = opts.restoreDelaysMs ?? [1_000, 3_000, 10_000];
    this.drafts = opts.drafts;
    this.releases = opts.releases;
    this.blobs = opts.blobs;
    this.keepReleases = opts.keepReleases ?? 5;
    this.draftTtlMs = opts.draftTtlMs ?? 24 * 3600 * 1000;
    this.maxDraftBytes = opts.maxDraftBytes ?? 200 * MB;
    this.maxDraftFiles = opts.maxDraftFiles ?? 2000;
    this.now = opts.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------- drafts

  async startDraft(siteId: string, fs: SiteFs, note = ''): Promise<Draft> {
    const live = await fs.walk();
    const now = this.now();
    const draft: Draft = {
      id: randomUUID(),
      siteId,
      note: note.slice(0, 500),
      createdAt: now,
      expiresAt: new Date(now.getTime() + this.draftTtlMs),
      version: 0,
      previewedVersion: null,
      writes: new Map(),
      deletes: new Set(),
      base: new Map(),
      startFingerprints: new Map(live.map((e) => [e.path, fingerprint(e)])),
      earlyConflicts: new Set(),
      skeletonDeletes: new Set(),
      changes: new Map(),
    };
    await this.drafts.put(draft);
    return draft;
  }

  /** Open drafts of a site, newest first, with who changed what (activity log). */
  async openDrafts(siteId: string): Promise<{ id: string; createdAt: Date; expiresAt: Date; files: number; lastChangeAt: string | null; changedBy: Record<string, number> }[]> {
    const drafts: DraftInfo[] = await this.drafts.openBySite(siteId, this.now());
    return drafts.map((d) => ({
      id: d.id,
      createdAt: d.createdAt,
      expiresAt: d.expiresAt,
      files: held(d.changes).length,
      lastChangeAt: [...d.changes.values()].map((c) => c.at).sort().at(-1) ?? null,
      changedBy: countBy(d.changes),
    }));
  }

  /** Which site a draft belongs to (undefined when unknown). Callers still pass that site to every method. */
  async draftSiteId(draftId: string): Promise<string | undefined> {
    return this.drafts.siteOf(draftId);
  }

  async getDraft(draftId: string, siteId: string): Promise<Draft> {
    const d = await this.drafts.get(draftId);
    if (!d || d.siteId !== siteId) throw new DeployError('not_found', 'Draft not found');
    if (d.expiresAt <= this.now()) {
      await this.drafts.delete(d.id);
      throw new DeployError('expired', 'Draft expired; start a new one');
    }
    return d;
  }

  async discardDraft(draftId: string, siteId: string): Promise<void> {
    await this.getDraft(draftId, siteId);
    await this.drafts.delete(draftId);
  }

  /** Records the base of a path the first time the draft touches it (conflict check). */
  private async touch(d: Draft, fs: SiteFs, path: string, baseHash?: string, look: Pick<SiteFs, 'stat'> = fs): Promise<void> {
    if (d.base.has(path)) return;
    // Its bytes become the base, so a file that exists gets its own look right before the read: with an older one, a
    // save in between would pass for the version the draft started from. "Not there" may be a moment old: commit() looks again.
    const st = (await look.stat(path)) && (await fs.stat(path));
    const startFp = d.startFingerprints.get(path);
    const nowFp = st ? fingerprint(st) : undefined;
    if (startFp !== nowFp) d.earlyConflicts.add(path);
    if (baseHash !== undefined) d.base.set(path, baseHash || null);
    else d.base.set(path, st ? sha256(await fs.read(path)) : null);
  }

  private draftBytes(d: Draft): number {
    let n = 0;
    for (const b of d.writes.values()) n += b.length;
    return n;
  }

  /** `by`: who makes the change (the app's name, or BY_UPLOAD_LINK), kept per file for the preview and the activity log. */
  async writeFiles(draftId: string, siteId: string, fs: SiteFs, files: FileInput[], by = BY_ASSISTANT): Promise<{ path: string; ok: boolean; error?: string }[]> {
    return this.withDraftLock(draftId, () => this.writeFilesNow(draftId, siteId, fs, files, by));
  }

  private async writeFilesNow(draftId: string, siteId: string, fs: SiteFs, files: FileInput[], by: string): Promise<{ path: string; ok: boolean; error?: string }[]> {
    const d = await this.getDraft(draftId, siteId);
    const change: DraftChange = { v: d.version + 1, at: this.now().toISOString(), by };
    const results: { path: string; ok: boolean; error?: string }[] = [];
    let down: string | undefined;
    const look = new Listings(fs, LISTING_REUSE_MS);
    for (const f of files) {
      let path = f.path;
      if (down) {
        results.push({ path, ok: false, error: down });
        continue;
      }
      try {
        path = normalizeSitePath(f.path);
        assertWritable(path);
        assertContentAllowed(path, f.content);
        if (f.content.length > maxFileBytes(path)) throw new DeployError('limit', `File too large (max ${maxFileBytes(path) / MB} MB)`);
        const prev = d.writes.get(path)?.length ?? 0;
        if (this.draftBytes(d) - prev + f.content.length > this.maxDraftBytes) throw new DeployError('limit', 'Draft size limit reached');
        if (!d.writes.has(path) && !d.deletes.has(path) && d.base.size >= this.maxDraftFiles) throw new DeployError('limit', 'Draft file count limit reached');
        await this.touch(d, fs, path, f.baseHash, look);
        d.writes.set(path, f.content);
        d.deletes.delete(path);
        d.skeletonDeletes.delete(path);
        d.changes.set(path, change);
        results.push({ path, ok: true });
      } catch (e) {
        // The server can't be reached: the remaining files would only wait for it again.
        if (unreachable(e)) down = (e as Error).message;
        results.push({ path, ok: false, error: down ?? (e as Error).message });
      }
    }
    if (results.some((r) => r.ok)) d.version++;
    await this.drafts.put(d);
    return results;
  }

  /** Takes files back out of a draft, whatever the live site has (e.g. their folder became another site). All of them or, if it doesn't hold one, none. */
  async unstage(draftId: string, siteId: string, paths: string[], by = BY_ASSISTANT): Promise<string[]> {
    return this.withDraftLock(draftId, async () => {
      const d = await this.getDraft(draftId, siteId);
      const change: DraftChange = { v: d.version + 1, at: this.now().toISOString(), by, gone: true };
      const taken = [...new Set(paths.map(normalizeSitePath))];
      if (!taken.every((p) => d.writes.has(p) || d.deletes.has(p))) return [];
      for (const p of taken) {
        d.writes.delete(p);
        d.deletes.delete(p);
        d.skeletonDeletes.delete(p);
        d.base.delete(p);
        d.earlyConflicts.delete(p);
        d.changes.set(p, change);
      }
      d.version++;
      await this.drafts.put(d);
      return taken;
    });
  }

  async deleteFiles(draftId: string, siteId: string, fs: SiteFs, paths: string[], by = BY_ASSISTANT): Promise<{ path: string; ok: boolean; error?: string }[]> {
    return this.withDraftLock(draftId, () => this.deleteFilesNow(draftId, siteId, fs, paths, by));
  }

  private async deleteFilesNow(draftId: string, siteId: string, fs: SiteFs, paths: string[], by: string): Promise<{ path: string; ok: boolean; error?: string }[]> {
    const d = await this.getDraft(draftId, siteId);
    const change: DraftChange = { v: d.version + 1, at: this.now().toISOString(), by };
    const results: { path: string; ok: boolean; error?: string }[] = [];
    let down: string | undefined;
    const look = new Listings(fs, LISTING_REUSE_MS);
    for (const raw of paths) {
      let path = raw;
      if (down) {
        results.push({ path, ok: false, error: down });
        continue;
      }
      try {
        path = normalizeSitePath(raw);
        assertWritable(path);
        const existsLive = (await look.stat(path)) !== null;
        if (!existsLive && !d.writes.has(path)) throw new DeployError('not_found', 'File does not exist');
        await this.touch(d, fs, path, undefined, look);
        d.writes.delete(path);
        if (existsLive) d.deletes.add(path);
        d.skeletonDeletes.delete(path);
        // A file that existed only in the draft leaves it; a live one stays as a deletion.
        d.changes.set(path, existsLive ? change : { ...change, gone: true });
        results.push({ path, ok: true });
      } catch (e) {
        // The server can't be reached: the remaining files would only wait for it again.
        if (unreachable(e)) down = (e as Error).message;
        results.push({ path, ok: false, error: down ?? (e as Error).message });
      }
    }
    if (results.some((r) => r.ok)) d.version++;
    await this.drafts.put(d);
    return results;
  }

  // ---------------------------------------------------------------- reads (no side effects)

  async readFile(siteId: string, fs: SiteFs, rawPath: string, draftId?: string): Promise<ReadResult> {
    const { path, data } = await this.readData(siteId, fs, rawPath, draftId);
    const result: ReadResult = { path, size: data.length, hash: sha256(data) };
    if (isSecretPath(path)) result.secret = true;
    else if (isTextPath(path) && data.length <= READ_TEXT_LIMIT) result.text = data.toString('utf8');
    return result;
  }

  /** A file's bytes as the draft sees it (the live file when the draft hasn't changed it). For server-side copies: callers check isSecretPath. */
  async readData(siteId: string, fs: SiteFs, rawPath: string, draftId?: string): Promise<{ path: string; data: Buffer }> {
    const path = normalizeSitePath(rawPath);
    let data: Buffer | undefined;
    if (draftId) {
      const d = await this.getDraft(draftId, siteId);
      if (d.deletes.has(path)) throw new DeployError('not_found', 'File is deleted in this draft');
      data = d.writes.get(path);
    }
    if (!data) {
      if (!(await fs.stat(path))) throw new DeployError('not_found', 'File not found');
      data = await fs.read(path);
    }
    return { path, data };
  }

  /**
   * Every file of the live site, or of the site as a draft would leave it, sorted by path, with a
   * reader (search and replace across files). The draft is loaded once, not once per file.
   */
  async snapshot(siteId: string, fs: SiteFs, draftId?: string): Promise<SiteView> {
    const sizes = new Map((await fs.walk()).map((e) => [e.path, e.size]));
    const d = draftId ? await this.getDraft(draftId, siteId) : undefined;
    if (d) {
      for (const p of d.deletes) sizes.delete(p);
      for (const [p, data] of d.writes) sizes.set(p, data.length);
    }
    return {
      files: [...sizes].map(([path, size]) => ({ path, size })).sort((x, y) => x.path.localeCompare(y.path)),
      deleted: new Set(d?.deletes ?? []),
      read: async (path) => d?.writes.get(path) ?? fs.read(path),
    };
  }

  /**
   * Reads the draft's view of the site, lets `plan` work out new file contents from it, and writes
   * them, all under the draft lock: a change that depends on what the files hold (copy, replace
   * across files) can't be based on a state another call or an upload has since replaced.
   */
  async rewrite<T>(draftId: string, siteId: string, fs: SiteFs, by: string, plan: (view: SiteView) => Promise<{ files: FileInput[]; finish: (written: WriteResult[]) => T }>): Promise<T> {
    return this.withDraftLock(draftId, async () => {
      const { files, finish } = await plan(await this.snapshot(siteId, fs, draftId));
      return finish(files.length ? await this.writeFilesNow(draftId, siteId, fs, files, by) : []);
    });
  }

  async listFiles(siteId: string, fs: SiteFs, rawDir?: string, draftId?: string): Promise<SiteEntry[]> {
    const dir = normalizeSiteDir(rawDir);
    const live = await this.listLiveDir(fs, dir);
    const entries = new Map((live ?? []).map((e) => [e.path, e]));
    if (draftId) {
      const d = await this.getDraft(draftId, siteId);
      for (const p of d.deletes) entries.delete(p);
      for (const [p, data] of d.writes) {
        if (dirOf(p) === dir) entries.set(p, { path: p, type: 'file', size: data.length, modified: 'draft' });
        else if (p.startsWith(dir ? `${dir}/` : '')) {
          const rest = p.slice(dir ? dir.length + 1 : 0);
          const sub = joinPath(dir, rest.slice(0, rest.indexOf('/')));
          if (!entries.has(sub)) entries.set(sub, { path: sub, type: 'dir', size: 0, modified: '' });
        }
      }
    }
    // A folder that exists neither live nor in the draft: say so instead of an internal error,
    // so the assistant corrects the path rather than retrying it.
    if (!live && !entries.size) throw new DeployError('not_found', 'Folder not found');
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Live entries of a folder, or null when the folder doesn't exist (FTP refuses the listing). */
  private async listLiveDir(fs: SiteFs, dir: string): Promise<SiteEntry[] | null> {
    let list: SiteEntry[];
    try {
      list = await fs.list(dir);
    } catch (e) {
      if (dir && !(await this.dirExists(fs, dir))) return null;
      throw e;
    }
    if (!list.length && dir && !(await this.dirExists(fs, dir))) return null;
    return list;
  }

  /** Decided from the nearest ancestor that lists; a failure that isn't a missing folder propagates. */
  private async dirExists(fs: SiteFs, dir: string): Promise<boolean> {
    const parent = dirOf(dir);
    let list: SiteEntry[];
    try {
      list = await fs.list(parent);
    } catch (e) {
      if (parent && !(await this.dirExists(fs, parent))) return false;
      throw e;
    }
    return list.some((e) => e.path === dir && e.type === 'dir');
  }

  // ---------------------------------------------------------------- preview / publish

  /** A live file's bytes, null when it isn't there (also when it went away since `look` listed its folder). */
  private async liveFile(fs: SiteFs, look: Listings, path: string): Promise<Buffer | null> {
    if (!(await look.stat(path))) return null;
    try {
      return await fs.read(path);
    } catch (e) {
      if (unreachable(e) || (await fs.stat(path))) throw e;
      return null;
    }
  }

  private async conflicts(d: Draft, fs: SiteFs): Promise<{ conflicts: string[]; live: Map<string, Buffer | null> }> {
    const conflicts = new Set(d.earlyConflicts);
    const live = new Map<string, Buffer | null>();
    const look = new Listings(fs, LISTING_REUSE_MS);
    for (const [path, base] of d.base) {
      const cur = await this.liveFile(fs, look, path);
      live.set(path, cur);
      if ((cur ? sha256(cur) : null) !== base) conflicts.add(path);
    }
    return { conflicts: [...conflicts].sort(), live };
  }

  /** What a draft changes, without side effects (approval rules look at this before publishing). */
  async summary(draftId: string, siteId: string): Promise<{ added: string[]; modified: string[]; deleted: string[]; version: number; previewed: boolean; changedSincePreview: ChangedFile[]; expiresAt: Date }> {
    const d = await this.getDraft(draftId, siteId);
    const added: string[] = [];
    const modified: string[] = [];
    for (const p of d.writes.keys()) (d.base.get(p) === null ? added : modified).push(p);
    return { added: added.sort(), modified: modified.sort(), deleted: [...d.deletes].sort(), version: d.version, previewed: d.previewedVersion === d.version, changedSincePreview: changedAfter(d, d.previewedVersion), expiresAt: d.expiresAt };
  }

  /** Marks the current draft version as previewed. Scans and the preview site are added by callers. */
  async preview(draftId: string, siteId: string, fs: SiteFs): Promise<PreviewSummary> {
    return this.withDraftLock(draftId, () => this.previewNow(draftId, siteId, fs));
  }

  private async previewNow(draftId: string, siteId: string, fs: SiteFs): Promise<PreviewSummary> {
    const d = await this.getDraft(draftId, siteId);
    if (await this.planSkeletonCleanup(d, fs)) d.version++;
    const { conflicts } = await this.conflicts(d, fs);
    const added: string[] = [];
    const modified: string[] = [];
    for (const p of d.writes.keys()) (d.base.get(p) === null ? added : modified).push(p);
    const changedSincePreview = changedAfter(d, d.previewedVersion);
    d.previewedVersion = d.version;
    await this.drafts.put(d);
    return { added: added.sort(), modified: modified.sort(), deleted: [...d.deletes].sort(), conflicts, placeholders: [...d.skeletonDeletes].sort(), changedSincePreview, changedBy: countBy(d.changes) };
  }

  /**
   * A site that still holds only the hosting's placeholder files (skeleton.ts) gets them removed by the
   * draft that brings its home page: they become deletions of the draft, so the preview lists them, the
   * conflict check covers them and revert brings them back. Only exact matches, and never a path the
   * user wrote or deleted in the draft. Redone on every preview; returns whether the plan changed.
   */
  private async planSkeletonCleanup(d: Draft, fs: SiteFs): Promise<boolean> {
    const before = [...d.skeletonDeletes].sort().join('\n');
    const planned = new Map<string, DraftChange>();
    for (const p of d.skeletonDeletes) {
      d.deletes.delete(p);
      d.base.delete(p);
      d.earlyConflicts.delete(p);
      const c = d.changes.get(p);
      if (c) planned.set(p, c);
      d.changes.delete(p);
    }
    d.skeletonDeletes.clear();
    // The caller bumps the version when the plan changed, so a newly planned deletion belongs to the next one.
    const change: DraftChange = { v: d.version + 1, at: this.now().toISOString(), by: BY_SERVER };
    for (const [p, hash] of await this.skeletonToRemove(d, fs)) {
      await this.touch(d, fs, p, hash);
      d.deletes.add(p);
      d.skeletonDeletes.add(p);
      d.changes.set(p, planned.get(p) ?? change);
    }
    return [...d.skeletonDeletes].sort().join('\n') !== before;
  }

  /** Placeholder files to remove (path → live hash), or none unless every visible live file is one. */
  private async skeletonToRemove(d: Draft, fs: SiteFs): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!HOME_PAGES.some((p) => d.writes.has(p))) return out;
    // Hidden files (.htaccess, .well-known/) aren't site pages and AI Connect never deletes them.
    const live = [...d.startFingerprints.keys()].filter((p) => !p.split('/').some((s) => s.startsWith('.')));
    if (!live.length || !live.every(isSkeletonPath)) return out;
    for (const p of live) {
      const data = (await fs.stat(p)) ? await fs.read(p) : null;
      if (!data || !matchesSkeleton(p, data)) return new Map();
      if (!d.writes.has(p) && !d.deletes.has(p)) out.set(p, sha256(data));
    }
    return out;
  }

  /**
   * `expectedVersion`: refuse unless the draft is still exactly that version (approval link).
   * `blocked`: folders that belong to other sites (subdomains); the publish is refused if it touches them.
   * `beforeLive`: checking and uploading a big draft takes a while; see BeforeLive.
   */
  async publish(draftId: string, siteId: string, fs: SiteFs, byApp: string, expectedVersion?: number, blocked: string[] = [], beforeLive?: BeforeLive): Promise<Release> {
    return this.withSiteLock(siteId, async () => {
      const d = await this.getDraft(draftId, siteId);
      if (expectedVersion !== undefined && d.version !== expectedVersion) throw new DeployError('not_previewed', 'The draft changed after approval was requested');
      if (d.writes.size === 0 && d.deletes.size === 0) throw new DeployError('invalid', 'Nothing to publish');
      if (d.previewedVersion !== d.version) throw new DeployError('not_previewed', stalePreviewMessage(changedAfter(d, d.previewedVersion)));
      refuseBlocked([...d.writes.keys(), ...d.deletes], blocked);
      const { conflicts, live } = await this.conflicts(d, fs);
      if (conflicts.length) throw new DeployError('conflict', 'The live site changed since the draft read these files', conflicts);
      const release = await this.commit(siteId, fs, d.writes, d.deletes, live, 'publish', byApp, beforeLive);
      await this.drafts.delete(d.id);
      return release;
    });
  }

  async listReleases(siteId: string): Promise<Release[]> {
    return this.releases.list(siteId);
  }

  /**
   * Restores the files as they were before release `number`, undoing it and every later release.
   * `blocked`: folders that belong to other sites (subdomains); the revert is refused if it touches them.
   * `beforeLive`: as in publish.
   */
  async revert(siteId: string, fs: SiteFs, number: number, byApp: string, blocked: string[] = [], beforeLive?: BeforeLive): Promise<Release> {
    return this.withSiteLock(siteId, async () => {
      const rels = await this.releases.list(siteId);
      const idx = rels.findIndex((r) => r.number === number);
      if (idx < 0) throw new DeployError('not_revertible', `Release #${number} is not in the revert history (last ${this.keepReleases} are kept)`);
      const affected = rels.slice(0, idx + 1); // newest .. target

      const expected = new Map<string, (string | null)[]>(); // what may be live now
      for (const r of affected) for (const f of r.files) if (!expected.has(f.path)) expected.set(f.path, f.unconfirmed ? [f.afterHash, f.beforeHash] : [f.afterHash]);
      const target = new Map<string, ReleaseFile>(); // state before the target release
      for (const r of [...affected].reverse()) for (const f of r.files) if (!target.has(f.path)) target.set(f.path, f);
      refuseBlocked([...target.keys()], blocked);

      const live = new Map<string, Buffer | null>();
      const drift: string[] = [];
      const look = new Listings(fs, LISTING_REUSE_MS);
      for (const [path, want] of expected) {
        const cur = await this.liveFile(fs, look, path);
        live.set(path, cur);
        const now = cur ? sha256(cur) : null;
        // A file already in the state this revert restores is no obstacle (a half-applied publish leaves both kinds).
        if (!want.includes(now) && now !== target.get(path)!.beforeHash) drift.push(path);
      }
      if (drift.length) throw new DeployError('drift', 'These files were changed outside the connector since; revert refused', drift.sort());

      const writes = new Map<string, Buffer>();
      const deletes = new Set<string>();
      for (const [path, f] of target) {
        if (f.beforeBlob) writes.set(path, await this.blobs.get(f.beforeBlob));
        else deletes.add(path);
      }
      return this.commit(siteId, fs, writes, deletes, live, 'revert', byApp, beforeLive);
    });
  }

  // ---------------------------------------------------------------- internals

  /**
   * Saves the revert record, applies the change in two phases and records the release.
   * Phase 1 uploads to temporary names (failure = nothing live changed). Phase 2 renames
   * into place and deletes last; on failure the already-applied paths are restored. What can't be restored (the
   * server stays unreachable) is recorded as a release, so its previous version is kept and can be undone.
   */
  private async commit(
    siteId: string,
    fs: SiteFs,
    writes: Map<string, Buffer>,
    deletes: Set<string>,
    live: Map<string, Buffer | null>,
    cause: Release['cause'],
    byApp: string,
    beforeLive?: BeforeLive,
  ): Promise<Release> {
    const releaseId = randomUUID();
    const files: ReleaseFile[] = [];
    /** The previous versions, in memory too: a rollback must not depend on the database. */
    const previous = new Map<string, Buffer | null>();
    const touched = [...new Set([...writes.keys(), ...deletes])].sort();
    for (const [i, path] of touched.entries()) {
      const before = live.has(path) ? live.get(path)! : (await fs.stat(path)) ? await fs.read(path) : null;
      previous.set(path, before);
      let beforeBlob: string | null = null;
      if (before) {
        beforeBlob = `${siteId}/${releaseId}/${i}`;
        await this.blobs.put(beforeBlob, before);
      }
      const after = writes.get(path);
      files.push({ path, beforeHash: before ? sha256(before) : null, beforeBlob, afterHash: after ? sha256(after) : null });
    }

    // Phase 1: temporary uploads.
    const temps: [tmp: string, path: string][] = [];
    /**
     * Size and date of each live file when its content was last compared: the same again means no new download.
     * Not kept for a file saved in the very second of that comparison (see `sameSecond`).
     */
    const seen = new Map<string, string | null>();
    try {
      for (const [path, data] of writes) {
        const tmp = tempName(path);
        temps.push([tmp, path]); // first, so that half an upload is removed too
        await fs.write(tmp, data);
      }
      // Everything is compared before the first file goes live, so a file saved meanwhile rarely needs a rollback.
      // One listing per folder is enough here: a file saved after it has another size or date at the last look below.
      const listed = new Listings(fs, Infinity);
      const uploads: (SiteEntry | null)[] = [];
      for (const [tmp] of temps) uploads.push(await listed.stat(tmp)); // one by one: together, each would list the folder
      const since = lastSaved(uploads) ?? new Date(this.now().getTime() - RECENT_MS).toISOString();
      for (const path of touched) {
        const st = await listed.stat(path);
        if (st || !deletes.has(path)) await this.assertUnchanged(fs, path, previous.get(path) ?? null, st, cause, deletes.has(path));
        if (!st || !sameSecond(st, since)) seen.set(path, st && fingerprint(st));
      }
      await beforeLive?.();
    } catch (e) {
      await this.removeQuietly(fs, temps.map(([t]) => t));
      await this.deleteBlobs(files);
      if (e instanceof ChangedMeanwhile) throw new DeployError(e.code, `${e.message}. Nothing was published`, e.paths);
      if (e instanceof NotAllowed) throw e;
      throw new DeployError(failureCode(e), `Upload failed; nothing on the live site changed (${(e as Error).message})`);
    }

    // Phase 2: rename into place, delete last.
    // `attempted` before the command, `applied` after its answer: when the connection drops in between, the server
    // may have done it, so that file is checked and put back too.
    const attempted = new Set<string>();
    const applied = new Set<string>();
    let recording = false;
    // A new listing per file, except in a big publish: the site would stay half updated for seconds.
    const latest = new Listings(fs, touched.length > BIG_PUBLISH_FILES ? LISTING_REUSE_MS : 0);
    let release: Release;
    try {
      for (const [tmp, path] of temps) {
        const st = await latest.stat(path);
        if ((st && fingerprint(st)) !== seen.get(path)) await this.assertUnchanged(fs, path, previous.get(path) ?? null, st, cause);
        attempted.add(path);
        await fs.rename(tmp, path);
        applied.add(path);
      }
      for (const path of deletes) {
        const st = await latest.stat(path);
        if (!st) continue;
        if (fingerprint(st) !== seen.get(path) && !(await this.assertUnchanged(fs, path, previous.get(path) ?? null, st, cause, true))) continue;
        attempted.add(path);
        try {
          await fs.remove(path);
        } catch (e) {
          if (unreachable(e) || (await fs.stat(path))) throw e;
          attempted.delete(path); // someone else deleted it since the last look: done, and not ours to put back
        }
      }
      // Without this record nobody could undo the publish, so a failure here rolls back as well.
      recording = true;
      release = await this.record(siteId, releaseId, cause, byApp, files);
    } catch (e) {
      const stuck = await this.restore(fs, files.filter((f) => attempted.has(f.path)), previous);
      await this.removeQuietly(fs, temps.filter(([, p]) => !applied.has(p)).map(([t]) => t));
      // When saving the record failed, it may exist after all: its copies stay.
      if (!recording) await this.deleteBlobs(files.filter((f) => !stuck.includes(f))).catch(() => undefined);
      // A database error is for the log only: its text can name hosts, tables or queries.
      if (recording) console.error(JSON.stringify({ t: this.now().toISOString(), event: 'release_not_recorded', siteId, releaseId, error: String((e as Error).message).slice(0, 160) }));
      if (!stuck.length && e instanceof ChangedMeanwhile) throw new DeployError(e.code, `${e.message}. Nothing was published: changes already applied were rolled back`, e.paths);
      const why = recording ? 'Publish failed (the history could not be saved).' : `Publish failed (${(e as Error).message}).`;
      if (!stuck.length) throw new DeployError(failureCode(e), `${why} Changes already applied were rolled back.`);
      const paths = stuck.map((f) => f.path);
      const state = 'These files may already have the new version and could not be put back.';
      const kept = await this.record(siteId, recording ? randomUUID() : releaseId, cause, byApp, stuck.map((f) => ({ ...f, unconfirmed: true }))).catch((err: Error) => {
        console.error(JSON.stringify({ t: this.now().toISOString(), event: 'release_not_recorded', siteId, releaseId, error: err.message.slice(0, 160) }));
        return null;
      });
      if (!kept) throw new DeployError('publish_unrecorded', `${why} ${state} The history could not be saved either: tell the user to contact support`, paths);
      const next = cause === 'revert' ? 'repeat the same revert' : `revert release #${kept.number}`;
      throw new DeployError(
        'publish_failed',
        `${why} ${state} Their previous versions are kept as release #${kept.number}: tell the user, and when the site's server answers again, ${next}`,
        paths,
      );
    }

    await this.removeEmptiedDirs(fs, deletes);
    return release;
  }

  /**
   * Compares a live file with what the publish check saw, right before replacing or deleting it. The uploads in
   * between can take a while, and a file the client saved meanwhile is in no saved copy: it would be lost for good.
   * `st`: the file as just listed. `deleting`: the file is to be deleted, so it may be gone already. Returns whether it is there.
   */
  private async assertUnchanged(fs: SiteFs, path: string, before: Buffer | null, st: SiteEntry | null, cause: Release['cause'], deleting = false): Promise<boolean> {
    let same = before === null;
    if (st) {
      let now: Buffer | null = null;
      if (before !== null && st.size === before.length) {
        try {
          now = await fs.read(path);
        } catch (e) {
          // Removed since it was listed: a change on the live site, not a failure of the server.
          if (unreachable(e) || (await fs.stat(path))) throw e;
          if (deleting) return false;
        }
      }
      same = now !== null && sha256(now) === sha256(before!);
    }
    if (!same) throw new ChangedMeanwhile(cause === 'revert' ? 'drift' : 'conflict', 'The live site changed while this was being applied', [path]);
    return st !== null;
  }

  private async isRecorded(siteId: string, id: string): Promise<boolean> {
    for (let i = 0; ; i++) {
      try {
        return (await this.releases.list(siteId)).some((r) => r.id === id);
      } catch {
        if (i >= this.restoreDelaysMs.length) return false;
        await new Promise((ok) => setTimeout(ok, this.restoreDelaysMs[i]));
      }
    }
  }

  private async record(siteId: string, id: string, cause: Release['cause'], byApp: string, files: ReleaseFile[]): Promise<Release> {
    const latest = (await this.releases.list(siteId))[0];
    const release: Release = { id, siteId, number: (latest?.number ?? 0) + 1, createdAt: this.now(), cause, byApp, files };
    try {
      await this.releases.add(release);
    } catch (e) {
      // Only the answer may be lost: a release that is in the history counts as saved.
      if (!(await this.isRecorded(siteId, id))) throw e;
    }
    // A release for files that could not be put back removes no older one: the undo to repeat may need it.
    if (files.some((f) => f.unconfirmed)) return release;
    try {
      for (const old of await this.releases.prune(siteId, this.keepReleases)) await this.deleteBlobs(old.files);
    } catch (e) {
      console.error(JSON.stringify({ t: this.now().toISOString(), event: 'release_prune_failed', siteId, error: (e as Error).message.slice(0, 160) }));
    }
    return release;
  }

  /**
   * After deletes, removes the folders they left empty (deepest first, never the web root), so a deleted
   * page answers "not found" instead of the server's 403 for a folder without an index. Best effort: the
   * release is already recorded, and a revert re-creates any folder it needs when it writes files back.
   */
  private async removeEmptiedDirs(fs: SiteFs, deletes: Set<string>): Promise<void> {
    if (!fs.removeEmptyDir || deletes.size === 0) return;
    const dirs = new Set<string>();
    for (const p of deletes) for (let d = dirOf(p); d; d = dirOf(d)) dirs.add(d);
    const deepestFirst = [...dirs].sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b));
    // The release is already live and recorded: this clean-up must not hold the publish (and the site lock) for
    // long. At most EMPTIED_DIRS_MAX folders and EMPTIED_DIRS_BUDGET_MS in all; a listing that fails (the
    // connection, not the folder) stops it.
    const deadline = Date.now() + EMPTIED_DIRS_BUDGET_MS;
    for (const d of deepestFirst.slice(0, EMPTIED_DIRS_MAX)) {
      if (Date.now() > deadline) return;
      let empty: boolean;
      try {
        empty = (await fs.list(d)).length === 0;
      } catch {
        return;
      }
      if (!empty) continue;
      try {
        await fs.removeEmptyDir(d);
      } catch {
        // Not empty after all, kept on purpose (removeEmptyDir), or the server refused: leave it.
      }
    }
  }

  /** Puts files back as they were, trying again for a while when the connection is the problem. Returns the ones it couldn't. */
  private async restore(fs: SiteFs, files: ReleaseFile[], previous: Map<string, Buffer | null>): Promise<ReleaseFile[]> {
    let left = files;
    for (let round = 0; ; round++) {
      const failed: ReleaseFile[] = [];
      let down = false;
      for (const f of left) {
        try {
          if (down) failed.push(f);
          else await this.putBack(fs, f, previous.get(f.path) ?? null);
        } catch (e) {
          failed.push(f);
          down = unreachable(e);
        }
      }
      left = failed;
      if (!left.length || !down || round >= this.restoreDelaysMs.length) return left;
      await new Promise((ok) => setTimeout(ok, this.restoreDelaysMs[round]));
    }
  }

  private async putBack(fs: SiteFs, f: ReleaseFile, before: Buffer | null): Promise<void> {
    const cur = (await fs.stat(f.path)) ? sha256(await fs.read(f.path)) : null;
    // Already as before, or changed by someone else in the meantime: not ours to touch.
    if (cur === f.beforeHash || (cur !== null && cur !== f.afterHash)) return;
    if (!before) return fs.remove(f.path);
    // Through a temporary name, so a connection cut here can't leave half a file.
    const tmp = tempName(f.path);
    try {
      await fs.write(tmp, before);
      // The client may have saved the file during that upload: then theirs stays.
      const now = (await fs.stat(f.path)) ? sha256(await fs.read(f.path)) : null;
      if (now !== cur) return await this.removeQuietly(fs, [tmp]);
      await fs.rename(tmp, f.path);
    } catch (e) {
      await this.removeQuietly(fs, [tmp]);
      throw e;
    }
  }

  private async removeQuietly(fs: SiteFs, paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        await fs.remove(p);
      } catch (e) {
        if (unreachable(e)) return; // the rest would each wait for the same server
      }
    }
  }

  private async deleteBlobs(files: ReleaseFile[]): Promise<void> {
    for (const f of files) if (f.beforeBlob) await this.blobs.delete(f.beforeBlob).catch(() => undefined);
  }

  /**
   * One change at a time per draft: a draft is loaded, changed and saved as a whole, so two overlapping
   * changes (a tool call and an upload through a link) would drop each other's files. Single-process lock.
   */
  private withDraftLock<T>(draftId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.draftLocks.get(draftId) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => undefined);
    this.draftLocks.set(draftId, tail);
    void tail.then(() => {
      if (this.draftLocks.get(draftId) === tail) this.draftLocks.delete(draftId);
    });
    return run;
  }

  /** One publish or revert at a time per site. Single-process lock; Postgres advisory lock later. */
  private async withSiteLock<T>(siteId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.siteLocks.get(siteId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.siteLocks.set(siteId, run.catch(() => undefined));
    return run;
  }
}

/** Throws `other_site` when any path is inside one of the blocked folders (another site's files). */
function refuseBlocked(paths: string[], blocked: string[]): void {
  if (!blocked.length) return;
  const hit = paths.filter((p) => blocked.some((d) => p === d || p.startsWith(`${d}/`))).sort();
  if (hit.length) throw new DeployError('other_site', 'These files are in folders that belong to another site (a subdomain)', hit);
}
