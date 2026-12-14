// Google Drive backend for the web build. Stores one JSON file per note inside
// a single app-created folder (FOLDER_NAME), plus settings.json — the same
// file layout the desktop app writes to the local Drive folder, so the two
// sides converge through Google Drive.

import type { Note, Settings } from '../types';
import type { StorageBackend } from '../storage/backend';
import { FOLDER_ID_KEY, FOLDER_NAME } from '../googleConfig';
import { forgetGrant, getValidToken, markTokenStale, signIn } from './auth';
import { isTauri } from '../storage/backend';
import { desktopDropGrant, desktopToken, desktopTokenFresh } from './desktopAuth';
import { DriveAccessError, isScopeRejection } from './driveAccess';
import { FileCache, type Place } from './fileCache';
import { logDiag } from '../diag';

/** Token source: Rust-managed on desktop, GIS in the browser. */
async function token(): Promise<string> {
  return isTauri() ? desktopToken() : getValidToken();
}

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** Long enough for a note carrying voice memos and photos (megabytes) to
 *  arrive over mobile data: the limit covers the whole body, not just the
 *  first byte, and at 20s such notes failed on every try. */
const BIG = 120_000;

/** How often a poll lists the folder in full instead of reading the feed:
 *  a check that nothing the feed skipped is left stale or kept. */
const FULL_LIST_EVERY = 5 * 60_000;

/** How soon the folder is listed again after a listing that had only its
 *  own word to go on (see #listFolder). */
const RECHECK_AFTER = 60_000;

type FileMeta = { id: string; name: string; modifiedTime: string };

/** What the changes feed reported: the notes it saw change, as they are
 *  now, and the files it saw go. */
type Feed = { seen: Map<string, FileMeta>; gone: Set<string> };

/** The longest a request has waited for its sign-in token since this was
 *  last set to zero: one of the timings in Diagnostics. */
let tokenWait = 0;

/** The folder picked by hand in Settings, if one was. */
function adoptedFolder(): string | null {
  try {
    return localStorage.getItem(FOLDER_ID_KEY);
  } catch {
    return null;
  }
}

/** The Drive file id of each note this device has seen, shared by its
 *  windows and kept across launches. A window that opens for a note made a
 *  moment ago (the sticky of a fresh note) has no listing to learn the file
 *  from: a listing is a search, and a new file takes a while to be indexed.
 *  With the id it asks for the file itself. */
const IDS_KEY = 'notezzz:drive:ids';

function loadIds(): Map<string, string> {
  try {
    return new Map(JSON.parse(localStorage.getItem(IDS_KEY) ?? '[]') as [string, string][]);
  } catch {
    return new Map();
  }
}

async function authFetch(url: string, opts: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
  const asked = performance.now();
  const tok = await token();
  tokenWait = Math.max(tokenWait, performance.now() - asked);
  const withAuth = (t: string): RequestInit => ({
    ...opts,
    headers: { ...(opts.headers ?? {}), Authorization: `Bearer ${t}` },
    // A wedged mobile connection must become an error, not an eternal hang.
    signal: AbortSignal.timeout(timeoutMs),
  });
  let res = await fetch(url, withAuth(tok));
  // Google's own hiccups (a 500 "responsePreparationFailure", a 502/503
  // from a bad backend) clear in a moment; a request bodied by a string or
  // blob can simply go again. Two more tries before the banner.
  for (let delay = 600; res.status >= 500 && delay <= 1800; delay *= 3) {
    await new Promise((r) => setTimeout(r, delay));
    res = await fetch(url, withAuth(tok));
  }
  if (res.status === 401) {
    // Server says the token is dead (revoked / Testing-mode expiry) even if
    // its local timestamp looked fine. Drop it and retry ONCE silently.
    // Never fall back to an interactive popup here — background code has no
    // user gesture, the browser blocks the popup, and everything hangs.
    // If silent fails we throw; the UI offers a Reconnect button instead.
    if (isTauri()) {
      res = await fetch(url, withAuth(await desktopTokenFresh()));
    } else {
      markTokenStale();
      const t2 = await signIn(false);
      res = await fetch(url, withAuth(t2));
    }
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // A sign-in Google granted without Drive. Retrying can't help; drop it,
    // so Reconnect asks Google again, and say what's wrong in plain words.
    if (isScopeRejection(res.status, body)) {
      if (isTauri()) await desktopDropGrant();
      else forgetGrant();
      throw new DriveAccessError();
    }
    // Quota errors get a plain label: the store backs its polling off on any
    // failure, but a human reading the banner should see "rate limited", not
    // a JSON blob.
    if (res.status === 429 || (res.status === 403 && /rate|quota/i.test(body))) {
      throw new Error(`Drive rate limit (${res.status}) — syncing will slow down and retry`);
    }
    throw new Error(`Drive API ${res.status}: ${body}`);
  }
  return res;
}

/** Drive's answer for a file that isn't there (any more). */
const isGone = (e: unknown) => /Drive API 404/.test(String(e));

export class DriveBackend implements StorageBackend {
  readonly kind = 'drive' as const;

  #folderId: string | null = null;
  #folderPromise: Promise<string> | null = null;
  #notesFolderId: string | null = null;
  #notesFolderPromise: Promise<string> | null = null;
  #settingsId: string | null = null;
  #ids = loadIds(); // noteId -> Drive fileId

  // ---- this device's copy of what it has read (fileCache.ts) ---------------
  #cache: FileCache | null = null;
  #restoring: Promise<void> | null = null;
  /** Where the notes were at an earlier launch, until that is checked. */
  #place: Place | null = null;
  /** Read or written since the device's copy was last written (null: gone). */
  #dirty = new Map<string, { modifiedTime: string; note: Note } | null>();
  #writing: Promise<void> = Promise.resolve();
  /** The feed position and the place as last written there. */
  #written = '';

  /**
   * Start from what this device read from Drive at earlier launches, and
   * keep that copy up to date from here on. Before the first call to
   * anything else; safe to call again. Without an account there is no copy
   * (whose would it be?), and everything is fetched as it used to be.
   */
  useDeviceCache(account: string | null): Promise<void> {
    return (this.#restoring ??= this.#restore(account));
  }

  async #restore(account: string | null) {
    if (!account) return;
    try {
      const cache = await FileCache.open(account);
      if (!cache) return;
      const held = await cache.read();
      for (const f of held.files) {
        if (!this.#files.has(f.fileId)) this.#files.set(f.fileId, { modifiedTime: f.modifiedTime, note: f.note });
      }
      this.#changeToken ??= held.token;
      this.#place = held.place;
      this.#cache = cache;
    } catch (e) {
      console.warn('[NotezZz] file cache not read', e);
    }
  }

  /** A file as Drive holds it at this modified time: into the cache. */
  #hold(fileId: string, modifiedTime: string, note: Note) {
    const entry = { modifiedTime, note };
    this.#files.set(fileId, entry);
    this.#dirty.set(fileId, entry);
  }

  #unhold(fileId: string) {
    if (this.#files.delete(fileId)) this.#dirty.set(fileId, null);
  }

  /**
   * Write what has changed to the device's copy. `landed`: a look at Drive
   * has ended well, so the feed position goes with it (in one write with
   * the files it vouches for, or not at all), and where the notes are.
   * One write at a time: one that failed puts its files back for the next.
   */
  #persist(landed = false) {
    const cache = this.#cache;
    if (!cache) {
      this.#dirty.clear();
      return;
    }
    const token = this.#changeToken;
    const place: Place | null =
      this.#folderId && this.#notesFolderId
        ? { adopted: adoptedFolder(), folderId: this.#folderId, notesFolderId: this.#notesFolderId, settingsId: this.#settingsId }
        : null;
    const stamp = JSON.stringify([token, place]);
    const withPosition = landed && stamp !== this.#written;
    if (this.#dirty.size === 0 && !withPosition) return;
    this.#writing = this.#writing.then(async () => {
      const batch = this.#dirty;
      this.#dirty = new Map();
      const put = [];
      const drop = [];
      for (const [fileId, entry] of batch) {
        if (entry) put.push({ fileId, ...entry });
        else drop.push(fileId);
      }
      const ok = await cache.write({ put, drop, ...(withPosition ? { token, ...(place ? { place } : {}) } : {}) });
      if (ok) {
        if (withPosition) this.#written = stamp;
      } else {
        for (const [fileId, entry] of batch) if (!this.#dirty.has(fileId)) this.#dirty.set(fileId, entry);
      }
    });
  }

  #know(noteId: string, fileId: string) {
    this.#ids.set(noteId, fileId);
    this.#rememberIds();
  }

  #rememberIds() {
    try {
      localStorage.setItem(IDS_KEY, JSON.stringify([...this.#ids]));
    } catch {
      /* private mode */
    }
  }

  // Memoize folder resolution so concurrent callers (listNotes + loadSettings
  // run in parallel at startup) can't each create a duplicate NotezZz folder.
  // A lookup that failed is forgotten, so the next caller looks again: kept,
  // an app opened with no connection answered every later call with that
  // same failure, and nothing synced until it was closed and opened again.
  async #folder(): Promise<string> {
    if (this.#folderId) return this.#folderId;
    if (await this.#remembered()) return this.#folderId!;
    if (!this.#folderPromise) {
      const looking = this.#resolveFolder();
      this.#folderPromise = looking;
      looking.catch(() => this.#folderPromise === looking && (this.#folderPromise = null));
    }
    this.#folderId = await this.#folderPromise;
    return this.#folderId;
  }

  /**
   * The folders as an earlier launch found them, if the notes folder is
   * still there, in its place and not in the bin: one request by id.
   * Finding them again is three searches and a listing, one after the
   * other, before the first note can be asked for: a second or two on a
   * phone, at every launch. Asked once; anything but a clear yes (no
   * connection too) leaves it to the search, whose failure the caller sees.
   */
  #rememberedCheck: Promise<boolean> | null = null;
  #remembered(): Promise<boolean> {
    return (this.#rememberedCheck ??= this.#checkRemembered());
  }

  async #checkRemembered(): Promise<boolean> {
    await this.#restoring;
    const place = this.#place;
    if (!place || place.adopted !== adoptedFolder()) return false;
    try {
      const meta = await this.#fileMeta(place.notesFolderId);
      if (!meta || meta.trashed || !meta.parents?.includes(place.folderId)) return false;
    } catch {
      return false;
    }
    this.#folderId = place.folderId;
    this.#notesFolderId = place.notesFolderId;
    this.#settingsId ??= place.settingsId;
    return true;
  }

  async #resolveFolder(): Promise<string> {
    // A folder adopted through the Google Picker wins: it grants access to
    // files the app didn't create (i.e. notes written by the desktop app).
    // If it has since been deleted or unshared, forget it and fall back
    // rather than failing every sync forever.
    // Forget the adoption ONLY when Drive says the folder is gone (404 or
    // trashed). It used to be dropped on any non-OK response — an expired
    // token, a 500, a rate limit — after which the name search picked a
    // different folder and every note appeared to vanish until re-adopted.
    let adopted: string | null = null;
    try {
      adopted = localStorage.getItem(FOLDER_ID_KEY);
    } catch {
      /* private mode */
    }
    if (adopted) {
      try {
        const check = await authFetch(`${API}/files/${adopted}?fields=id,trashed`);
        if (!(await check.json()).trashed) return adopted;
        this.#forgetAdopted();
      } catch (e) {
        if (/Drive API 404/.test(String(e))) this.#forgetAdopted();
        else throw e; // transient: keep the adoption, let the caller retry
      }
    }
    const q = encodeURIComponent(
      `mimeType='${FOLDER_MIME}' and name='${FOLDER_NAME}' and trashed=false`
    );
    const res = await authFetch(`${API}/files?q=${q}&fields=files(id,name)&orderBy=createdTime`);
    const { files } = await res.json();
    if (files?.length) return files[0].id; // oldest existing folder wins
    const cres = await authFetch(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME }),
    });
    return (await cres.json()).id;
  }

  #forgetAdopted() {
    try {
      localStorage.removeItem(FOLDER_ID_KEY);
      localStorage.removeItem(FOLDER_ID_KEY + ':name');
    } catch {
      /* private mode */
    }
  }

  /**
   * Notes live in a `notes/` subfolder — the exact layout the desktop app uses
   * for its sync folder, so Google Drive for Desktop can mirror one tree that
   * both sides read/write. (settings.json stays at the NotezZz root.)
   */
  driveIds() {
    return { notesFolderId: this.#notesFolderId, settingsId: this.#settingsId };
  }

  async #notesFolder(): Promise<string> {
    if (this.#notesFolderId) return this.#notesFolderId;
    if (await this.#remembered()) return this.#notesFolderId!;
    if (!this.#notesFolderPromise) {
      const looking = this.#resolveNotesFolder();
      this.#notesFolderPromise = looking;
      looking.catch(() => this.#notesFolderPromise === looking && (this.#notesFolderPromise = null));
    }
    this.#notesFolderId = await this.#notesFolderPromise;
    return this.#notesFolderId;
  }

  async #resolveNotesFolder(): Promise<string> {
    const parent = await this.#folder();
    const q = encodeURIComponent(
      `'${parent}' in parents and mimeType='${FOLDER_MIME}' and name='notes' and trashed=false`
    );
    const res = await authFetch(`${API}/files?q=${q}&fields=files(id)&orderBy=createdTime`);
    const { files } = await res.json();
    let id: string;
    if (files?.length) {
      id = files[0].id;
    } else {
      const cres = await authFetch(`${API}/files?fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'notes', mimeType: FOLDER_MIME, parents: [parent] }),
      });
      id = (await cres.json()).id;
    }
    await this.#migrateFlatNotes(parent, id);
    return id;
  }

  /** One-time move of legacy flat note files (NotezZz/*.json) into notes/. */
  async #migrateFlatNotes(parent: string, notesFolder: string): Promise<void> {
    try {
      const q = encodeURIComponent(`'${parent}' in parents and trashed=false`);
      const res = await authFetch(`${API}/files?q=${q}&fields=files(id,name,mimeType)`);
      const { files } = await res.json();
      const strays = (files ?? []).filter(
        (f: { name: string; mimeType: string }) =>
          f.mimeType !== FOLDER_MIME && f.name.endsWith('.json') && f.name !== 'settings.json'
      );
      for (const f of strays) {
        await authFetch(
          `${API}/files/${f.id}?addParents=${notesFolder}&removeParents=${parent}&fields=id`,
          { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' }
        );
      }
    } catch {
      // migration is best-effort; notes stay readable where they are next run
    }
  }

  async #findByName(name: string, folderId: string): Promise<string | null> {
    const q = encodeURIComponent(`'${folderId}' in parents and name='${name}' and trashed=false`);
    const res = await authFetch(`${API}/files?q=${q}&fields=files(id)`);
    const { files } = await res.json();
    return files?.[0]?.id ?? null;
  }

  async #create(
    name: string,
    folderId: string,
    content: unknown
  ): Promise<{ id: string; modifiedTime: string }> {
    const metadata = { name, parents: [folderId], mimeType: 'application/json' };
    const boundary = 'notezzzBoundary1337';
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(metadata) +
      `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n` +
      JSON.stringify(content) +
      `\r\n--${boundary}--`;
    const res = await authFetch(`${UPLOAD}/files?uploadType=multipart&fields=id,modifiedTime`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    }, BIG);
    return (await res.json()) as { id: string; modifiedTime: string };
  }

  async #update(fileId: string, content: unknown): Promise<string> {
    const res = await authFetch(`${UPLOAD}/files/${fileId}?uploadType=media&fields=modifiedTime`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(content),
    }, BIG);
    return ((await res.json()) as { modifiedTime: string }).modifiedTime;
  }

  /**
   * Per-file cache keyed by Drive fileId. A poll asks Drive's changes feed
   * what moved since the last poll (one small call) and downloads only
   * those files, by their modifiedTime. Before the feed, every poll listed
   * the whole folder; and before that, re-downloaded every note in full,
   * base64 images and voice memos included: about a megabyte per poll per
   * window on a sixteen-note account.
   *
   * It outlives the page (useDeviceCache): a launch starts from the copy an
   * earlier one left on the device, and fetches what has changed since.
   */
  #files = new Map<string, { modifiedTime: string; note: Note }>();

  /**
   * Where this device last looked in the changes feed: what it holds is
   * good up to there. Kept between launches with the files. Unset until a
   * full listing has filled the cache, and dropped when Drive will no
   * longer resume from it (too old), so the next poll lists in full again.
   */
  #changeToken: string | null = null;
  /** When the folder was last listed in full. */
  #listedAt = 0;
  /** Whether this window has looked at Drive yet. */
  #looked = false;

  async listNotes(): Promise<Note[]> {
    // Where the time went, for Diagnostics: the first look of a launch, and
    // any later one that was slow. (A phone has no other way to say.)
    const began = performance.now();
    const first = !this.#looked;
    this.#looked = true;
    tokenWait = 0;
    const laps: string[] = [];
    let mark = began;
    const lap = (what: string) => {
      const now = performance.now();
      laps.push(`${what} ${((now - mark) / 1000).toFixed(1)}`);
      mark = now;
    };
    let ended = 'failed after';
    try {
      const notes = await this.#look(lap);
      ended = '';
      return notes;
    } finally {
      const total = performance.now() - began;
      if (first || total >= 2000) {
        const signIn = tokenWait >= 100 ? `; sign-in ${(tokenWait / 1000).toFixed(1)} of it` : '';
        logDiag(`NOTES ${first ? 'first look ' : ''}${ended ? ended + ' ' : ''}${(total / 1000).toFixed(1)}s: ${laps.join(', ')}${signIn}`);
      }
    }
  }

  async #look(lap: (what: string) => void): Promise<Note[]> {
    await this.#restoring;
    const kept = this.#files.size;
    const folderId = await this.#notesFolder();
    lap(`kept ${kept}, place`);
    // The feed is prompt where the folder listing is not: a listing comes
    // from Drive's search index, and a file made on another device could
    // take half a minute or more to appear in it (the phone showed a note
    // the PC had made some 40 s later). The listing stays as the check:
    // at the start, every few minutes, and whenever the feed won't resume.
    // The feed is read then too, first: it knows what the index does not
    // know yet, and the listing is corrected by it.
    let feed: Feed | null = null;
    if (this.#changeToken) {
      feed = await this.#readChanges(folderId);
      lap('feed');
    }
    let changed: FileMeta[];
    if (!feed || Date.now() - this.#listedAt >= FULL_LIST_EVERY) {
      changed = await this.#listFolder(folderId, feed);
      lap('list');
    } else {
      changed = [...feed.seen.values()].filter((f) => this.#files.get(f.id)?.modifiedTime !== f.modifiedTime);
    }
    // A few at a time: all at once split a phone's bandwidth until the big
    // ones couldn't finish.
    const results: Array<'ok' | 'gone' | 'failed' | 'failed-net' | 'corrupt'> = [];
    for (let i = 0; i < changed.length; i += 3) {
      results.push(...(await Promise.all(changed.slice(i, i + 3).map((f) => this.#download(f)))));
    }
    if (changed.length) lap(`fetched ${changed.length} in`);
    const failed = results.filter((r) => r === 'failed' || r === 'failed-net').length;
    // A file that couldn't be downloaded is NOT a file that was deleted. If we
    // returned the partial list, the store would drop the note, close its
    // sticky, and wipe it from the cache until the next successful poll.
    // Retryable either way (the store retries quietly before saying so);
    // all-network failures say so, in the store's words.
    if (failed) {
      // The feed has moved past these files: the next poll lists in full,
      // where they still differ from the cache and are tried again.
      this.#changeToken = null;
      // What did arrive is kept for the next launch; the feed position on
      // the device stays where it was, before these files.
      this.#persist();
      const err = new Error(`Couldn't download ${failed} note(s) — will retry`);
      err.name = results.every((r) => r !== 'failed') ? 'NetworkError' : 'RetryableError';
      throw err;
    }

    // Dedupe by note id — a save racing the folder migration can leave
    // "name.json" + "name (1).json" both holding the same note. Duplicate ids
    // crash Svelte's keyed list, so keep the newest and delete the strays.
    const byId = new Map<string, { note: Note; fileId: string }>();
    const stale: string[] = [];
    for (const [fileId, { note }] of this.#files) {
      const prev = byId.get(note.id);
      if (!prev) byId.set(note.id, { note, fileId });
      else if (note.updatedAt > prev.note.updatedAt) {
        stale.push(prev.fileId);
        byId.set(note.id, { note, fileId });
      } else stale.push(fileId);
    }
    if (stale.length) {
      for (const id of stale) this.#unhold(id);
      void Promise.allSettled(
        stale.map((id) => authFetch(`${API}/files/${id}`, { method: 'DELETE' }))
      );
    }

    const notes: Note[] = [];
    for (const { note, fileId } of byId.values()) {
      this.#ids.set(note.id, fileId);
      if (!note.deleted) notes.push(note);
    }
    this.#rememberIds();
    this.#persist(true);
    return notes.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * List the folder in full and settle the cache on it: files gone from the
   * listing are forgotten. Returns the files to download. The feed's
   * starting point is taken BEFORE the listing, so a change landing between
   * the two is reported again (and found unchanged) rather than missed.
   *
   * `feed`: what the changes feed reported just before, when it could be
   * read. It is the newer word: a listing can still show a file as it was
   * half a minute ago (its old modified time, which is how a cached copy is
   * judged up to date), or show one that has since gone.
   */
  async #listFolder(folderId: string, feed: Feed | null): Promise<FileMeta[]> {
    // Held already, and nothing but the listing to say it is current: a
    // change of the last moments can pass for no change. Looked at again
    // soon, with the feed alongside by then, rather than in five minutes.
    const blind = !feed && this.#files.size > 0;
    let start: string | null = this.#changeToken;
    if (!start) {
      try {
        const res = await authFetch(`${API}/changes/startPageToken`);
        start = ((await res.json()) as { startPageToken?: string }).startPageToken ?? null;
      } catch (e) {
        // Without a starting point every poll lists in full, as it used to;
        // the listing below says whether Drive is reachable at all.
        console.warn('[NotezZz] changes feed unavailable, listing instead', e);
      }
    }
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    let listed: FileMeta[] = [];
    let pageToken: string | undefined;
    do {
      const page = pageToken ? `&pageToken=${pageToken}` : '';
      const res = await authFetch(
        `${API}/files?q=${q}&fields=nextPageToken,files(id,name,modifiedTime)&pageSize=1000${page}`
      );
      const body = (await res.json()) as { files?: FileMeta[]; nextPageToken?: string };
      listed.push(...(body.files ?? []).filter((f) => String(f.name).endsWith('.json')));
      pageToken = body.nextPageToken;
    } while (pageToken);

    if (feed) {
      listed = listed.filter((f) => !feed.gone.has(f.id)).map((f) => feed.seen.get(f.id) ?? f);
      const there = new Set(listed.map((f) => f.id));
      for (const f of feed.seen.values()) if (!there.has(f.id)) listed.push(f);
    }
    const liveIds = new Set(listed.map((f) => f.id));
    // A file this device knows that the listing lacks is not necessarily
    // gone: the listing is a search, and a file made moments ago, here or
    // on another device, is not in the index yet (for half a minute, at
    // times for longer). Asked for by id, Drive knows it at once, and only
    // its answer says gone. A window used to take the listing's word for
    // it, and the sticky of a note pinned right after it was made closed
    // itself 20 s on, the note being "deleted".
    for (const id of new Set([...this.#files.keys(), ...this.#ids.values()])) {
      if (liveIds.has(id)) continue;
      const meta = await this.#fileMeta(id);
      if (meta && !meta.trashed && meta.parents?.includes(folderId) && String(meta.name).endsWith('.json')) {
        listed.push({ id: meta.id, name: meta.name, modifiedTime: meta.modifiedTime });
        liveIds.add(id);
      } else this.#forgetFile(id);
    }
    this.#changeToken = start;
    this.#listedAt = blind ? Date.now() - FULL_LIST_EVERY + RECHECK_AFTER : Date.now();
    return listed.filter((f) => this.#files.get(f.id)?.modifiedTime !== f.modifiedTime);
  }

  /**
   * What moved since the last look (the last poll, or the last launch),
   * from Drive's changes feed: the notes that changed, as they are now,
   * and the files trashed, deleted or moved out of the folder, forgotten
   * on the way. Null when Drive no longer honours the token: the caller
   * lists in full instead. Other failures (the network, Drive itself) are
   * the caller's, as a listing's would be.
   */
  async #readChanges(folderId: string): Promise<Feed | null> {
    type Change = {
      fileId: string;
      removed?: boolean;
      file?: { id: string; name: string; modifiedTime: string; parents?: string[]; trashed?: boolean };
    };
    // A file changed more than once since last time is in the feed more
    // than once: only where it ended up counts.
    const seen = new Map<string, FileMeta>();
    const gone = new Set<string>();
    let token = this.#changeToken!;
    for (;;) {
      let body: { changes?: Change[]; nextPageToken?: string; newStartPageToken?: string };
      try {
        const res = await authFetch(
          `${API}/changes?pageToken=${token}&pageSize=1000&includeRemoved=true` +
            `&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,modifiedTime,parents,trashed))`
        );
        body = await res.json();
      } catch (e) {
        if (!/Drive API (400|404|410)/.test(String(e))) throw e;
        this.#changeToken = null;
        return null;
      }
      for (const c of body.changes ?? []) {
        const f = c.file;
        const ours =
          !c.removed && f && !f.trashed && (f.parents ?? []).includes(folderId) && String(f.name).endsWith('.json');
        if (ours) {
          seen.set(f.id, { id: f.id, name: f.name, modifiedTime: f.modifiedTime });
          gone.delete(f.id);
        } else {
          seen.delete(c.fileId);
          gone.add(c.fileId);
          this.#forgetFile(c.fileId);
        }
      }
      if (!body.nextPageToken) {
        this.#changeToken = body.newStartPageToken ?? token;
        break;
      }
      token = body.nextPageToken;
    }
    // (Held already at that modified time, this device's own writes among
    // them, means nothing to fetch: the caller's to sort out.)
    return { seen, gone };
  }

  /** A file that is gone, trashed or no longer a note: out of the cache. */
  #forgetFile(fileId: string) {
    this.#unhold(fileId);
    for (const [noteId, id] of this.#ids) if (id === fileId) this.#ids.delete(noteId);
    this.#rememberIds();
  }

  /** One file's metadata by id; null when Drive has no such file for us. */
  async #fileMeta(
    id: string
  ): Promise<{ id: string; name: string; modifiedTime: string; parents?: string[]; trashed?: boolean } | null> {
    try {
      const res = await authFetch(`${API}/files/${id}?fields=id,name,modifiedTime,parents,trashed`);
      return (await res.json()) as { id: string; name: string; modifiedTime: string; parents?: string[]; trashed?: boolean };
    } catch (e) {
      if (/Drive API 404/.test(String(e))) return null;
      throw e;
    }
  }

  /** Fetch one file into the cache. Retries once; a corrupt file is skipped,
   *  and one that is no longer there (the listing runs behind) is forgotten. */
  async #download(f: { id: string; modifiedTime: string }): Promise<'ok' | 'gone' | 'failed' | 'failed-net' | 'corrupt'> {
    let net = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await authFetch(`${API}/files/${f.id}?alt=media`, {}, BIG);
        const text = await res.text();
        let note: Note | null = null;
        try {
          note = JSON.parse(text) as Note;
        } catch {
          console.warn('[NotezZz] skipping unreadable note file', f.id);
          this.#unhold(f.id);
          return 'corrupt';
        }
        if (!note?.id) return 'corrupt';
        this.#hold(f.id, f.modifiedTime, note);
        return 'ok';
      } catch (e) {
        if (isGone(e)) {
          this.#forgetFile(f.id);
          return 'gone';
        }
        // A timeout or a dropped connection, or something Drive refused?
        const name = (e as { name?: string } | null)?.name ?? '';
        net = net && (name === 'TimeoutError' || name === 'AbortError' || e instanceof TypeError);
        /* try once more */
      }
    }
    return net ? 'failed-net' : 'failed';
  }

  async getNote(id: string): Promise<Note | null> {
    const folderId = await this.#notesFolder();
    const fileId = this.#ids.get(id) ?? (await this.#findByName(`${id}.json`, folderId));
    if (!fileId) return null;
    const res = await authFetch(`${API}/files/${fileId}?alt=media`, {}, BIG);
    const note = (await res.json()) as Note;
    this.#know(id, fileId);
    return note?.id ? note : null;
  }

  /**
   * Before a write: one small request for the file's modified time. Unchanged
   * since this device last read or wrote it means we already hold everything
   * in it; otherwise it is downloaded to merge with (a note with images can
   * be megabytes, so only then).
   */
  async storedCopy(id: string): Promise<Note | null> {
    const folderId = await this.#notesFolder();
    const fileId = this.#ids.get(id) ?? (await this.#findByName(`${id}.json`, folderId));
    if (!fileId) return null;
    this.#know(id, fileId);
    let res: Response;
    try {
      res = await authFetch(`${API}/files/${fileId}?fields=modifiedTime`);
    } catch (e) {
      // Deleted on another device since this one last looked: nothing is
      // stored. (Thrown on, the write failed with Drive's "File not found"
      // on screen, again at every retry until a poll had noticed.)
      if (!isGone(e)) throw e;
      this.#forgetFile(fileId);
      return null;
    }
    const { modifiedTime } = (await res.json()) as { modifiedTime: string };
    // Unchanged: the copy held here is the stored one. It is handed over
    // all the same, not answered "you have seen it": a poll that failed
    // part-way had read it without the store ever getting it, and the next
    // edit put the note back without what another device had changed.
    const have = this.#files.get(fileId);
    if (modifiedTime && have?.modifiedTime === modifiedTime) return have.note;
    const got = await this.#download({ id: fileId, modifiedTime });
    this.#persist();
    if (got === 'corrupt' || got === 'gone') return null; // unreadable, or deleted meanwhile: ours replaces it
    if (got !== 'ok') {
      const err = new Error(`Couldn't read note ${id} before saving it — will retry`);
      err.name = got === 'failed-net' ? 'NetworkError' : 'RetryableError';
      throw err;
    }
    return this.#files.get(fileId)?.note ?? null;
  }

  async saveNote(note: Note): Promise<void> {
    const folderId = await this.#notesFolder();
    let fileId = this.#ids.get(note.id) ?? (await this.#findByName(`${note.id}.json`, folderId));
    let modifiedTime: string | null = null;
    if (fileId) {
      try {
        modifiedTime = await this.#update(fileId, note);
      } catch (e) {
        // Its file went (deleted elsewhere) between the look and the write.
        if (!isGone(e)) throw e;
        this.#forgetFile(fileId);
        fileId = null;
      }
    }
    if (!fileId || modifiedTime === null) {
      ({ id: fileId, modifiedTime } = await this.#create(`${note.id}.json`, folderId, note));
    }
    this.#know(note.id, fileId);
    // Our own write must not look like a remote change on the next poll.
    this.#hold(fileId, modifiedTime, note);
    this.#persist();
  }

  async deleteNote(id: string): Promise<void> {
    const folderId = await this.#notesFolder();
    const fileId = this.#ids.get(id) ?? (await this.#findByName(`${id}.json`, folderId));
    if (fileId) {
      try {
        await authFetch(`${API}/files/${fileId}`, { method: 'DELETE' });
      } catch (e) {
        if (!isGone(e)) throw e; // deleted already, from another device: done
      }
      this.#unhold(fileId);
      this.#persist();
    }
    this.#ids.delete(id);
    this.#rememberIds();
  }

  /** settings.json's modified time when this device last read or wrote it. */
  #settingsSeen: string | null = null;

  /**
   * settings.json and its modified time; null when there is none. Its id is
   * remembered between launches now, so it is no longer certain to be the
   * file a search would find: one that is gone or in the bin is forgotten
   * and looked up by name again.
   */
  async #settingsFile(): Promise<{ id: string; modifiedTime: string | null } | null> {
    const folderId = await this.#folder();
    for (;;) {
      const remembered = this.#settingsId;
      const id = remembered ?? (await this.#findByName('settings.json', folderId));
      if (!id) return null;
      let meta: { modifiedTime?: string; trashed?: boolean } | null = null;
      try {
        const res = await authFetch(`${API}/files/${id}?fields=modifiedTime,trashed`);
        meta = (await res.json()) as { modifiedTime?: string; trashed?: boolean };
      } catch (e) {
        if (!remembered || !isGone(e)) throw e;
      }
      if (meta && !(remembered && meta.trashed)) {
        this.#settingsId = id;
        return { id, modifiedTime: meta.modifiedTime ?? null };
      }
      this.#settingsId = null;
    }
  }

  async #readSettings(file: { id: string; modifiedTime: string | null }): Promise<Settings> {
    const res = await authFetch(`${API}/files/${file.id}?alt=media`, {}, BIG);
    const settings = (await res.json()) as Settings;
    this.#settingsSeen = file.modifiedTime;
    return settings;
  }

  async loadSettings(): Promise<Settings | null> {
    const file = await this.#settingsFile();
    return file ? this.#readSettings(file) : null;
  }

  /** One small request; the file itself only when someone else wrote it. */
  async storedSettings(): Promise<Settings | null | 'seen'> {
    const file = await this.#settingsFile();
    if (!file) return null;
    if (file.modifiedTime && file.modifiedTime === this.#settingsSeen) return 'seen';
    return this.#readSettings(file);
  }

  async saveSettings(settings: Settings): Promise<void> {
    const folderId = await this.#folder();
    if (this.#settingsId) this.#settingsSeen = await this.#update(this.#settingsId, settings);
    else {
      const made = await this.#create('settings.json', folderId, settings);
      this.#settingsId = made.id;
      this.#settingsSeen = made.modifiedTime;
    }
  }
}
