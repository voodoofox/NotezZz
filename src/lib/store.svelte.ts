// Central app store (Svelte 5 runes). Holds notes + settings in reactive state
// and persists changes through whichever StorageBackend is active.
//
// Writes go through the Outbox (./outbox.ts): one in flight per note, retried
// on failure, mirrored to localStorage. Every merge in this file asks the
// outbox whether a note's latest local change has landed, and keeps the local
// copy while it hasn't. Typing is debounced 400ms BEFORE it reaches the
// outbox — that debounce is a keystroke coalescer, not part of durability,
// which is why flush() exists for page-hide.

import { isDriveAccessError } from './drive/driveAccess';
import { UNKNOWN_ACCOUNT } from './drive/account';
import { BASE_FONT_PX, DEFAULT_NOTE_PX, DEFAULT_SETTINGS, cryptoId, newNote, rollTilt, type Folder, type Note, type Settings } from './types';
import { welcomeNotes } from './welcome';
import { Outbox, type OutboxOp } from './outbox';
import { mergeNotes, newerIn, noteRev, patchNote, withShare } from './noteMerge';
import { mergeFolders, mergeSettings, patchSettings, sameSettings, settingsNewerIn } from './settingsMerge';
import type { StorageBackend } from './storage/backend';
import { isTauri, isDesktop } from './storage/backend';
import { noteLabel } from './text';
import { logDiag } from './diag';
import { ListCache } from './listCache';
import { plain } from './plain';
import { metered } from './metered';
import { LocalBackend } from './storage/localBackend';
import { openSticky, closeSticky, hideSticky, broadcastChange, onRemoteChange } from './desktop';

/**
 * Newest-first, one note per id. Duplicate ids (Drive "(1)" copies, file-sync
 * artifacts) would crash the keyed note list, so filter them defensively no
 * matter which backend produced the data.
 */
function dedupeById(notes: Note[]): Note[] {
  const sorted = [...notes].sort((a, b) => b.updatedAt - a.updatedAt);
  const seen = new Set<string>();
  return sorted.filter((n) => !seen.has(n.id) && (seen.add(n.id), true));
}

/**
 * Sort by a remembered arrangement. Notes not in it lead, newest first, so a
 * new note never hides at the bottom. Used both for the user's manual order
 * and for holding the on-screen order steady across a refresh (any edit bumps
 * updatedAt, and a pure newest-first sort would yank the note you just
 * touched to the top while you're looking at it).
 */
/** Newest first: by when a note was made, never by when it was last edited
 *  (that moved notes around on every sync and every reload). */
const newestFirst = (a: Note, b: Note) =>
  (b.createdAt || b.updatedAt) - (a.createdAt || a.updatedAt) ||
  // Made in the same moment (the welcome notes): by id, the same way round
  // on every device. It used to be whichever happened to arrive first.
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function orderedBy(anchor: string[]): (a: Note, b: Note) => number {
  const pos = new Map(anchor.map((id, i) => [id, i]));
  return (a, b) => {
    const ai = pos.get(a.id);
    const bi = pos.get(b.id);
    if (ai === undefined && bi === undefined) return newestFirst(a, b);
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    return ai - bi;
  };
}

async function pickBackend(): Promise<StorageBackend> {
  if (isTauri()) {
    // Signed in on desktop? Talk to Drive directly, so notes carry the app's
    // identity and are visible to every other device. Otherwise fall back to
    // the local sync folder (offline / not signed in).
    const { desktopAuthConfigured, desktopAccount } = await import('./drive/desktopAuth');
    if (desktopAuthConfigured() && (await desktopAccount())) {
      const { DriveBackend } = await import('./drive/driveBackend');
      return new DriveBackend();
    }
    const { FsBackend } = await import('./storage/fsBackend');
    return new FsBackend();
  }
  const { isDriveAuthed, hasPriorAuth } = await import('./drive/auth');
  // hasPriorAuth: even if the cached token expired, this browser IS a Drive
  // user — go Drive and let the token renew silently, instead of silently
  // dropping into an (empty) localStorage mode that looks like data loss.
  if (isDriveAuthed() || hasPriorAuth()) {
    const { DriveBackend } = await import('./drive/driveBackend');
    return new DriveBackend();
  }
  return new LocalBackend();
}

/** Where the list was kept before it moved to the device's database
 *  (listCache.ts): read once more, to carry it over, and then removed. */
const CACHE_KEY = 'notezzz:cache:notes';
/** Cached settings — theme/palette apply immediately, not after the network. */
const SETTINGS_CACHE_KEY = 'notezzz:cache:settings';
/** Whose notes the cache holds: it is only ever shown to that account. */
const CACHE_ACCOUNT_KEY = 'notezzz:cache:account';
/** A note this long (its text: pictures and voice memos are in it) is a
 *  big upload, and on a metered connection waits PATIENT_MS, not 0.4 s. */
const BIG_NOTE = 150_000;
const PATIENT_MS = 2500;
/** Marks that this launch already retried itself — never reload twice. */
const REBOOT_KEY = 'notezzz:reboot';

/** How long network trouble lasts before it is mentioned (tests shorten it
 *  through a storage key, as with the other test hooks). */
function offlineGrace(): number {
  try {
    const t = localStorage.getItem('notezzz:test:offlineGrace');
    if (t !== null) return Number(t);
  } catch {
    /* no storage */
  }
  return 45_000;
}

/** What a run of network failures says, instead of the browser's wording. */
const OFFLINE_MESSAGE = "Can't reach Google Drive. Your notes are kept here and will sync when the connection is back.";

class AppStore {
  notes = $state<Note[]>([]);
  // The theme app.html chose before the first paint (from the cache)
  // carries over: applying the default 'light' first flashed a light app
  // for the moment until the cached settings were read.
  settings = $state<Settings>({ ...DEFAULT_SETTINGS, appTheme: earlyTheme() });
  activeId = $state<string | null>(null);
  loaded = $state(false);

  // Sync status for the UI. 'local' = this-browser/device only (no cloud);
  // 'loading'/'saving'/'synced' = Drive; 'error' = last op failed.
  syncStatus = $state<'local' | 'loading' | 'saving' | 'synced' | 'error'>('local');
  /** A refresh from storage is under way (the background poll included). */
  pulling = $state(false);
  syncError = $state<string>('');

  /** Phone layout: true while the note is expanded fullscreen (over the 40/60 split). */
  mobileOpen = $state(false);
  /** The folder the list is showing (null: the main list). A new note goes in it. */
  openFolder = $state<string | null>(null);
  /**
   * A tool the next editor for this note should open by itself: the voice and
   * draw buttons on the Android quick-add widget. The Editor showing note
   * `id` takes it (and clears it) once it has mounted.
   */
  requestedTool = $state<{ id: string; tool: 'voice' | 'draw' } | null>(null);

  #backend: StorageBackend | null = null;
  /** Keystroke debounce per note — edits waiting to enter the outbox. */
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #outbox = new Outbox(
    (op) => this.#perform(op),
    (ok, e) => this.#settled(ok, e)
  );
  #reloading = false;
  #lastReload = 0;
  /** Notes whose stored copy lacks a change made here (see #merge). */
  #owedBack = new Set<string>();
  /** Note fields that change in one click, so their saves don't wait. */
  static #SWITCHES = new Set(['tucked', 'paletteId', 'archived', 'remindAt', 'tilt', 'keepTicked', 'folder']);
  #autoTimer: ReturnType<typeof setInterval> | undefined;
  /** Refresh backoff after failed polls, so a rate limit isn't hammered. */
  #pollFailures = 0;
  #pollBackoffUntil = 0;
  /**
   * Tombstones for deletes that have LANDED: the backend may take a moment to
   * stop listing the file, and a refresh in that window would resurrect it.
   * A delete that hasn't landed is still in the outbox, which is the durable
   * tombstone.
   */
  #deleted = new Map<string, number>();
  static #TOMBSTONE_MS = 120_000;
  /** Resolves once init has settled, so writes can queue behind it. */
  #markReady!: () => void;
  #ready = new Promise<void>((resolve) => (this.#markReady = resolve));

  active = $derived(this.notes.find((n) => n.id === this.activeId) ?? null);

  /** Anything travelling to or from storage right now: the header's arrows. */
  get syncing(): boolean {
    return this.pulling || this.syncStatus === 'loading' || this.syncStatus === 'saving';
  }

  get isCloud(): boolean {
    return this.#backend?.kind === 'drive';
  }

  /** What is on its way to storage or back, or owed to it: nothing, when
   *  the app is at rest (the many-devices test waits for that before it
   *  compares the devices, and names what never finished). */
  get unsettled(): string[] {
    const out: string[] = [];
    if (this.#starting) out.push(this.#starting);
    if (!this.loaded) out.push('loading');
    if (this.#timers.size) out.push('typing');
    if (this.#outbox.failedCount) out.push('failed writes');
    else if (this.#outbox.busy) out.push('writes');
    if (this.#lanes.size) out.push(`lanes ${[...this.#lanes.keys()].join(' ')}`);
    if (this.#reloading) out.push('a reload');
    if (this.#settingsOwed) out.push('settings owed');
    return out;
  }

  /** True while this note has a local change that hasn't landed in storage. */
  #pending(id: string): boolean {
    return this.#timers.has(id) || this.#outbox.has(id);
  }

  #isDeleted(id: string): boolean {
    return this.#deleted.has(id) || this.#outbox.isDeleting(id);
  }

  /** How far a launch has got, while there is one: the list can be up
   *  (from this device's own copy) long before it is over. */
  #starting: 'choosing storage' | 'first load' | null = null;

  async init() {
    this.#starting = 'choosing storage';
    try {
      await this.#start();
    } finally {
      this.#starting = null;
    }
  }

  async #start() {
    this.#settingsChanged = false;
    this.#landed = false;
    // Where a launch's time goes, for Diagnostics (a slow start on a phone
    // can be read off the screen afterwards, step by step).
    const began = performance.now();
    const secs = (from: number) => ((performance.now() - from) / 1000).toFixed(1);
    const steps: string[] = [];
    // A returning Drive user's notes are already on this device. Paint them
    // BEFORE anything that can touch the network: choosing the backend below
    // is a chunk fetch, and on a phone with a slow radio it can take the
    // whole 20s guard — during which the screen used to be a bare spinner
    // over an empty list, indistinguishable from the app being broken.
    if (!isTauri()) {
      const { hasPriorAuth } = await import('./drive/auth'); // static elsewhere: no fetch
      this.#account = webAccount();
      if (hasPriorAuth()) await this.#paintCache();
    } else {
      // The apps the same: signed in (tokens on this device, a local check,
      // no network) means a Drive user whose notes are cached here. Before,
      // the PC showed nothing until the whole Drive list had arrived.
      await this.paintCachedNow();
    }
    // Choosing a backend does dynamic imports, which are network fetches: on a
    // phone waking with the radio asleep — or on a page restored from cache
    // after a deploy, whose chunks are gone from the server — this rejects or
    // never settles. It used to sit outside any guard, so the app was left on
    // its "Loading notes…" spinner with no error and no way out.
    try {
      this.#backend = await Promise.race([
        pickBackend(),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Couldn't reach storage — tap Reconnect.")), 20_000)
        ),
      ]);
    } catch (e) {
      // A reload is what the user would (and did) do by hand, and it fixes
      // both causes. Do it for them, once, before giving up and showing why.
      if (this.#rebootOnce()) return;
      await this.#paintCache();
      this.#fail(e, this.notes.length > 0);
      this.loaded = true;
      this.#markReady();
      return;
    }
    this.#clearReboot();
    steps.push(`storage ${secs(began)}`);
    this.#starting = 'first load';
    const cloud = this.#backend.kind === 'drive';
    if (cloud && !this.#account) {
      // Who is this? (PC/Android: the stored sign-in; web: the email Drive
      // reported, once known.)
      if (isTauri()) {
        const { desktopAccount } = await import('./drive/desktopAuth');
        this.#account = await desktopAccount().catch(() => null);
      } else {
        this.#account = webAccount();
      }
    }
    this.syncStatus = cloud ? 'loading' : 'local';
    // Cloud mode: paint cached notes + settings instantly; the Drive refresh
    // replaces them when it lands. Kills the startup loading screen and the
    // late theme/palette flip.
    if (cloud) await this.#paintCache();
    // What this device read from Drive at earlier launches, file by file:
    // with it the load below fetches what has changed, not every note again.
    let mark = performance.now();
    if (cloud) await this.#backend.useDeviceCache?.(this.#account);
    steps.push(`kept copy ${secs(mark)}`);
    // Writes a previous page load never finished (closed mid-upload, offline)
    // go first, so the list we fetch below already reflects them where it can.
    mark = performance.now();
    this.#outbox.restore();
    // Let them land before we read, or the list comes back without them and
    // the screen shows the old copy until the next poll. Bounded: offline,
    // they fail fast and the merge keeps them as pending instead.
    await this.#outbox.idle(3000);
    steps.push(`unsent ${secs(mark)}`);
    mark = performance.now();
    let ended = 'failed';
    try {
      // Watchdog: whatever goes wrong below, "Loading…" may never be forever —
      // surface an error (with its Reconnect button) instead.
      // The settings are taken in the moment they arrive, not once the
      // notes are in as well: the backend fetches them again only when
      // they have changed since, so from a load whose notes then failed
      // (or took too long) this device never got them.
      const backend = this.#backend;
      const load = Promise.all([
        backend.listNotes().finally(() => steps.push(`notes ${secs(mark)}`)),
        backend
          .loadSettings()
          .finally(() => steps.push(`settings ${secs(mark)}`))
          .then((settings) => {
            if (this.#backend === backend) this.#takeSettings(settings);
          }),
      ]);
      const watchdog = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('Loading timed out — check your connection and retry.')), 45_000)
      );
      const [notes] = await Promise.race([load, watchdog]);
      this.#landed = true;
      this.notes = this.#merge(notes);
      if (!this.activeId && this.notes.length) this.activeId = this.#defaultNote();
      if (!this.#outbox.busy) this.syncStatus = cloud ? 'synced' : 'local';
      this.#cacheNotes();
      this.#recovered();
      ended = 'done';
    } catch (e) {
      this.#fail(e, this.notes.length > 0);
    }
    if (cloud) logDiag(`START ${ended} in ${secs(began)}s: ${steps.join(', ')}`);
    this.loaded = true;
    this.#markReady();
  }

  /**
   * The stored settings, as a launch finds them (null: none stored yet).
   * What is stored is the truth for this account (what's in memory may be
   * another account's: a sign-out re-inits here), except changes of ours:
   * ones the network dropped (a reorder, say), and ones made while this
   * load was on its way (the list paints from the cache first, and a folder
   * made in those seconds was wiped here, its note back in the main list;
   * and with this device then sure it had seen the newest copy, it never
   * came back). Merged in, newer, and sent again if the stored copy lacks
   * them. The same for this account's settings as this device last had
   * them (its cache): a folder made, and the app closed or the connection
   * gone before it was sent, was in the cache and nowhere else, and the
   * next launch dropped it for the stored copy.
   */
  #takeSettings(settings: Settings | null) {
    const known = !!this.#account && this.#settingsOf === this.#account;
    if (settings) {
      const mine = plain(this.settings);
      const changed = this.#settingsOwed || this.#settingsChanged;
      this.settings = changed ? mergeSettings(mine, settings) : known ? mergeSettings(settings, mine) : settings;
      if ((changed || known) && settingsNewerIn(mine, settings)) void this.saveSettings({});
    }
    this.#settingsOf = this.#account;
    this.#migrateSettings();
    // The order lives here. The notes are sorted by it when they arrive;
    // the ones on screen till then (or for good, if they don't) are now.
    const sorted = [...this.notes].sort(orderedBy(this.settings.noteOrder ?? []));
    if (sorted.some((n, i) => n.id !== this.notes[i].id)) this.notes = sorted;
    if (known) this.#cacheNotes();
  }

  /**
   * First run only: leave a few notes that explain the app. Call after init.
   *
   * The guards matter more than the notes do — seeding into an account that
   * already has notes would scatter three files across the user's Drive for
   * them to clean up, so anything short of "we definitely saw an empty
   * account" declines and tries again next launch.
   */
  async seedWelcome() {
    if (this.settings.seeded || !this.loaded) return;
    if (this.syncStatus === 'error') return; // empty because the load FAILED
    if (this.notes.length) return void this.saveSettings({ seeded: true });

    const notes = welcomeNotes(this.settings.defaultFontSize, this.isCloud);
    this.notes = notes;
    this.activeId ??= notes[0].id;
    await Promise.all(notes.map((note) => this.#save(note)));
    await this.saveSettings({ seeded: true });
  }

  /**
   * Paint this device's cached notes without touching the network. The share
   * sheet uses it so its "append to..." list is there on the first frame,
   * before any sign-in or Drive fetch. Cloud users only — a local-mode user
   * must never be shown notes from an account they didn't open.
   */
  showCachedNotes(): Promise<void> {
    return this.#paintCache();
  }

  /** A sticky window's queue is mirrored apart from the main window's (Outbox.isolate). */
  isolateOutbox(label: string) {
    this.#outbox.isolate(label);
  }

  /** Resolves when init has settled (either way). */
  whenReady(): Promise<void> {
    return this.#ready;
  }

  /**
   * The app (PC, Android): paint the cached notes now if this device is
   * signed in to Drive. Cheap and safe to call more than once; the page
   * calls it first so pinned stickies can open from the cache at once.
   */
  async paintCachedNow(): Promise<boolean> {
    if (!isTauri() || this.notes.length) return this.notes.length > 0;
    // Android: the account is a synchronous bridge call, so the cached
    // settings (the theme, the order) are in before anything async, and the
    // list right after: one read of this device's database.
    const b = (window as unknown as { NotezzzAndroid?: { googleAccount?(): string } }).NotezzzAndroid;
    if (typeof b?.googleAccount === 'function') {
      try {
        const a = JSON.parse(b.googleAccount()) as { signedIn?: boolean; email?: string };
        if (a.signedIn) {
          this.#account = a.email || UNKNOWN_ACCOUNT;
          await this.#paintCache();
        }
        return this.notes.length > 0;
      } catch {
        /* fall through to the async path */
      }
    }
    try {
      const { desktopAccount } = await import('./drive/desktopAuth');
      this.#account = await desktopAccount();
      if (this.#account) await this.#paintCache();
    } catch {
      /* no account: the load decides */
    }
    return this.notes.length > 0;
  }

  /**
   * Show the last known settings and notes from this device's cache: the
   * settings at once (they are small, and the theme and the order are in
   * them), the list after one read of the device's database.
   */
  async #paintCache() {
    if (this.notes.length) return;
    const account = this.#account;
    try {
      // Another account's notes and settings (its "welcome notes done", its
      // order) must never be shown — or kept — for this one: a new account
      // signed in on a used device got no welcome notes. A cache with no
      // owner (written before owners were recorded) is skipped the same way.
      const owner = localStorage.getItem(CACHE_ACCOUNT_KEY);
      if (!account || owner !== account) {
        if (owner && account && owner !== account) {
          localStorage.removeItem(CACHE_KEY);
          localStorage.removeItem(SETTINGS_CACHE_KEY);
          localStorage.removeItem(CACHE_ACCOUNT_KEY);
        }
      } else {
        // Settings first: the order lives there.
        const cachedSettings = localStorage.getItem(SETTINGS_CACHE_KEY);
        if (cachedSettings) {
          this.settings = { ...this.settings, ...JSON.parse(cachedSettings) };
          this.#settingsOf = owner;
        }
      }
    } catch {
      /* corrupt cache — the network load will rebuild it */
    }
    if (!account) return;
    const cached = await this.#keptList(account);
    // Whatever arrived while that was read (Drive's answer, another
    // account) is newer than the copy.
    if (this.notes.length || this.#landed || this.#account !== account || !cached.length) return;
    // In the order the list settles on after the load, so the load only
    // adds and updates; it never reshuffles what is already showing.
    this.notes = dedupeById(cached).sort(orderedBy(this.settings.noteOrder ?? []));
    if (!this.activeId) this.activeId = this.#defaultNote();
    this.loaded = true;
  }

  /** Drive has answered in this launch: its list is the one on screen. */
  #landed = false;

  // ---- the list as kept on this device (listCache.ts) ------------------------
  #list: { account: string; cache: Promise<ListCache | null>; read: Promise<Note[]> | null } | null = null;
  /** Each note as this window last read or wrote it there. */
  #listSigs = new Map<string, string>();
  #listWriting: Promise<void> = Promise.resolve();

  #listOf(account: string) {
    if (this.#list?.account !== account) {
      this.#listSigs = new Map();
      this.#list = { account, cache: ListCache.open(account), read: null };
    }
    return this.#list;
  }

  /** The account's list as last kept here, read once a launch. */
  #keptList(account: string): Promise<Note[]> {
    const list = this.#listOf(account);
    return (list.read ??= (async () => {
      const began = performance.now();
      let notes: Note[] = [];
      try {
        const cache = await list.cache;
        if (cache) notes = await cache.read();
        if (this.#list === list) for (const n of notes) this.#listSigs.set(n.id, listSig(n));
      } catch (e) {
        console.warn('[NotezZz] kept list not read', e);
      }
      if (!notes.length) {
        // From before the move: carried over by the first write, which
        // then removes it (#cacheNotes).
        try {
          if (localStorage.getItem(CACHE_ACCOUNT_KEY) === account) {
            notes = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '[]') as Note[];
          }
        } catch {
          notes = [];
        }
      }
      if (notes.length) logDiag(`LIST ${notes.length} kept notes read in ${Math.round(performance.now() - began)} ms`);
      return notes;
    })());
  }

  /**
   * Reload the page once per launch to shake off a startup that couldn't get
   * off the ground. Guarded by sessionStorage so a persistent failure shows
   * its error instead of reloading forever.
   */
  #rebootOnce(): boolean {
    try {
      if (sessionStorage.getItem(REBOOT_KEY)) return false;
      sessionStorage.setItem(REBOOT_KEY, '1');
      location.reload();
      return true;
    } catch {
      return false; // private mode: fall through to the visible error
    }
  }

  #clearReboot() {
    try {
      sessionStorage.removeItem(REBOOT_KEY);
    } catch {
      /* nothing to clear */
    }
  }

  /**
   * Keep the instant-start cache in step with reality (cloud mode only):
   * the settings, and the notes that have changed since this window last
   * wrote or read them (the others are not touched, nor looked at beyond
   * their stamps). Resolves once it is on the device: a window opened after
   * that (a sticky) finds it there.
   */
  #cacheNotes(): Promise<void> {
    // Unknown owner, no cache: it could end up shown to someone else.
    const account = this.#account;
    if (this.#backend?.kind !== 'drive' || !account) return Promise.resolve();
    try {
      localStorage.setItem(CACHE_ACCOUNT_KEY, account);
      localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(plain(this.settings)));
    } catch {
      /* quota — cache is best-effort */
    }
    const list = this.#listOf(account);
    const put: Note[] = [];
    const now = new Map<string, string>();
    for (const n of this.notes) {
      const sig = listSig(n);
      now.set(n.id, sig);
      if (this.#listSigs.get(n.id) !== sig) put.push(plain(n) as Note);
    }
    const drop = [...this.#listSigs.keys()].filter((id) => !now.has(id));
    if (!put.length && !drop.length) return this.#listWriting;
    this.#listSigs = now;
    this.#listWriting = this.#listWriting.then(async () => {
      const cache = await list.cache;
      if (cache && (await cache.write(put, drop))) {
        try {
          localStorage.removeItem(CACHE_KEY); // the copy from before the move
        } catch {
          /* nothing to remove */
        }
      } else if (this.#list === list) {
        // Not written: these count as changed again at the next call.
        for (const n of put) if (this.#listSigs.get(n.id) === now.get(n.id)) this.#listSigs.delete(n.id);
        for (const id of drop) if (!this.#listSigs.has(id)) this.#listSigs.set(id, '');
      }
    });
    return this.#listWriting;
  }

  /** The signed-in account (its email), owner of what gets cached. */
  #account: string | null = null;

  /** Network failures since the connection last worked. */
  #offlineStreak = 0;
  /** When that run of failures began (0 = the connection is fine). */
  #offlineSince = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryStep = 0;
  /** A settings save the network dropped, sent again once it's back. */
  #settingsOwed = false;
  /** A setting changed since this load began (see init). */
  #settingsChanged = false;
  /** Whose settings are in memory: the account they were cached or loaded
   *  for (null: nobody's yet, or not a Drive account's). */
  #settingsOf: string | null = null;

  /**
   * Show a sync error. Network trouble on background work (polls, queued
   * writes, settings, a start-up with notes already on screen) is retried
   * quickly and only said once it has lasted: a connection that drops for
   * a second, while a few notes happen to be syncing, used to fail three
   * requests at once and put the message up at once. Refusals (sign-in,
   * permissions) show straight away. Network trouble is said in words.
   */
  #fail(e: unknown, background = false) {
    console.error('[NotezZz sync]', e);
    const transient = isTransient(e);
    if (transient && background) {
      this.#offlineStreak += 1;
      if (!this.#offlineSince) this.#offlineSince = Date.now();
      this.#retrySoon();
      if (this.#offlineStreak < 3 || Date.now() - this.#offlineSince < offlineGrace()) return;
    }
    this.syncStatus = 'error';
    // A retryable failure that wasn't the network (a few notes Drive would
    // not hand over) keeps its own words; network trouble gets ours.
    const own = (e as { name?: string } | null)?.name === 'RetryableError';
    this.syncError = transient && !own ? OFFLINE_MESSAGE : e instanceof Error ? e.message : String(e);
  }

  /** The connection is back: send what's owed and catch up, now. */
  backOnline() {
    this.#outbox.retryAll();
    void this.syncNow();
  }

  /** Try again soon after a dropped connection (3s, 8s, 15s, then every
   *  30s while it lasts), not on the slower heartbeat. */
  #retrySoon() {
    if (this.#retryTimer) return;
    const delays = [3_000, 8_000, 15_000, 30_000];
    const wait = delays[Math.min(this.#retryStep++, delays.length - 1)];
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.backOnline();
    }, wait);
  }

  /** Drive answered: the run of failures is over, and its message with it. */
  #recovered() {
    this.#offlineStreak = 0;
    this.#offlineSince = 0;
    this.#retryStep = 0;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    if (this.#settingsOwed) {
      this.#settingsOwed = false;
      void this.saveSettings({});
    }
    if (this.syncError === OFFLINE_MESSAGE && !this.#outbox.failedCount) {
      this.syncError = '';
      if (this.syncStatus === 'error') this.syncStatus = this.isCloud ? 'synced' : 'local';
    }
  }

  /** User-initiated recovery from a sync error: interactive sign-in (allowed,
   *  it's a real click) followed by a full re-init. */
  async reconnect() {
    this.syncStatus = 'loading';
    this.syncError = '';
    let driveRefused: unknown = null;
    try {
      if (isTauri()) {
        // Desktop tokens are managed by Rust — never the browser popup flow,
        // which simply fails inside the app window.
        const { desktopToken, desktopSignIn, desktopAuthConfigured } = await import('./drive/desktopAuth');
        // A dead refresh token can't be refreshed; Reconnect is a real click,
        // so it may open the system browser for a fresh sign-in. Declining
        // that (or being offline) falls back to local files below.
        await desktopToken().catch(async () => {
          if (desktopAuthConfigured()) {
            await desktopSignIn().catch((e) => {
              // Signed in without Drive: say so after the re-init below,
              // instead of quietly settling for local files.
              if (isDriveAccessError(e)) driveRefused = e;
            });
          }
        });
      } else if (this.#backend?.kind !== 'local') {
        // Local mode has no account to reconnect; re-init and retry is all
        // "Reconnect" can mean there.
        const { signIn } = await import('./drive/auth');
        await signIn(true);
      }
      this.#pollFailures = 0;
      this.#pollBackoffUntil = 0;
      await this.init();
      if (driveRefused) {
        this.#fail(driveRefused);
        return;
      }
      // The user asked, so retry everything that failed without waiting out
      // its backoff.
      this.#outbox.retryAll();
    } catch (e) {
      this.#fail(e);
    }
  }

  /**
   * First desktop sign-in: push notes that only exist as local files up to
   * Drive, so nothing disappears when the app switches backends (and so the
   * app — not Google Drive for Desktop — becomes their owner, which is what
   * makes them visible on other devices).
   */
  async migrateLocalToDrive(): Promise<number> {
    if (!isTauri()) return 0;
    const { FsBackend } = await import('./storage/fsBackend');
    const { DriveBackend } = await import('./drive/driveBackend');
    const local = await new FsBackend().listNotes();
    if (!local.length) return 0;
    const drive = new DriveBackend();
    const remote = new Set((await drive.listNotes()).map((n) => n.id));
    let moved = 0;
    for (const note of local) {
      if (remote.has(note.id)) continue;
      await drive.saveNote(note);
      moved += 1;
    }
    return moved;
  }

  // ---- writes ---------------------------------------------------------------

  /** Queue a note write. Resolves when the outbox has drained past it. */
  #save(note: Note): Promise<void> {
    // Mirror into this app's other windows straight away — they must not wait
    // on the cloud round-trip, or on their own poll, to show current state.
    void broadcastChange({ note });
    if (this.isCloud) this.syncStatus = 'saving';
    return this.#outbox.push({ kind: 'save', note });
  }

  /** The outbox's executor: the only place that calls the backend to write. */
  async #perform(op: OutboxOp) {
    // A write can be queued before init has picked a backend — the share
    // sheet lets the user act on the first paint. Wait rather than drop.
    if (!this.#backend) await this.#ready;
    if (!this.#backend) throw new Error('No storage available');
    // One note's writes run one at a time: each reads what is stored, merges
    // and writes, and two at once would each miss what the other added.
    return this.#inLane(op.kind === 'save' ? op.note.id : op.id, () => this.#performNow(op));
  }

  #lanes = new Map<string, Promise<unknown>>();
  #inLane<T>(id: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.#lanes.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    this.#lanes.set(id, turn);
    void turn.then(
      () => this.#lanes.get(id) === turn && this.#lanes.delete(id),
      () => this.#lanes.get(id) === turn && this.#lanes.delete(id)
    );
    return turn;
  }

  async #performNow(op: OutboxOp) {
    const backend = this.#backend!;
    if (op.kind === 'delete') return backend.deleteNote(op.id);
    if (op.kind === 'append') return this.#performAppend(op);
    // A save that was queued before the note was deleted must not resurrect
    // it: this was the "deleted notes come back" bug in its original form.
    if (this.#isDeleted(op.note.id)) return;
    // A share still on its way to this note goes first. The note on screen
    // already shows it (painted the moment it was shared), so saved before
    // the share lands, it would put the share there, and the share would
    // then add itself a second time. Retried, quietly, the moment it lands.
    if (this.#outbox.appendPendingFor(op.note.id)) {
      throw Object.assign(new Error('Waiting for a share to land'), { name: 'Deferred' });
    }
    this.#cacheNotes(); // instant-start cache stays current even if Drive lags
    // What this device knows now, which may be more than when the write was
    // queued (a merge since, another window's change).
    const local = this.notes.find((n) => n.id === op.note.id);
    const mine = local ? mergeNotes(plain(local), op.note) : op.note;
    // Read before writing: what is stored may hold changes made elsewhere
    // (the phone, another window). Merged field by field, this write adds
    // its own changes without undoing theirs.
    const stored = await this.#storedCopy(op.note.id);
    const merged = stored ? mergeNotes(mine, stored) : mine;
    // Into the note on screen before the write, not after: a write that
    // fails must not take what was read for it down with it.
    if (merged !== op.note) this.#adopt(merged);
    await backend.saveNote(merged);
  }

  /**
   * Fetch the note as storage has it NOW, add the text, write it back. Never
   * from the on-screen list: an op restored on a fresh launch runs before the
   * list has loaded, and the screen copy can be stale on any launch.
   */
  async #performAppend(op: Extract<OutboxOp, { kind: 'append' }>) {
    if (!this.#backend || this.#isDeleted(op.id)) return;
    const fresh = this.#backend.getNote
      ? await this.#backend.getNote(op.id)
      : ((await this.#backend.listNotes()).find((n) => n.id === op.id) ?? null);
    if (!fresh) return; // deleted elsewhere meanwhile: nothing to append to
    // Landed already: the app closed after writing it but before it could
    // note that, and this is the retry. Once is enough.
    if (op.shareId && fresh.appliedShares?.includes(op.shareId)) {
      this.#adopt(fresh);
    } else {
      const next = withShare(plain(fresh), op.html, op.shareId, op.pin, rollTilt);
      await this.#backend.saveNote(next);
      // Show the result and tell the other windows; a pin arriving this way
      // needs its sticky opened, same as one that arrived from another device.
      this.#adopt(next);
      if (op.pin && !fresh.pinned) void openSticky(next);
    }
    // A save of this note that waited for the share can go now: on the next
    // turn, once the queue has finished with the share.
    setTimeout(() => this.#outbox.retryNow(op.id), 0);
  }

  /** What is stored for this note, when it may hold changes made elsewhere. */
  async #storedCopy(id: string): Promise<Note | null> {
    const backend = this.#backend!;
    if (backend.storedCopy) return backend.storedCopy(id);
    return backend.getNote ? backend.getNote(id) : null;
  }

  /**
   * Changes that came back with a write (made elsewhere meanwhile): into the
   * note on screen, field by field, and on to this app's other windows. A pin
   * or unpin among them opens or closes the sticky, as a poll would.
   */
  #adopt(stored: Note) {
    const idx = this.notes.findIndex((n) => n.id === stored.id);
    if (idx === -1) return;
    const prev = plain(this.notes[idx]);
    const next = mergeNotes(prev, stored);
    if (noteRev(next) === noteRev(prev) && next.contentHtml === prev.contentHtml) return;
    this.notes[idx] = next;
    this.#cacheNotes();
    void broadcastChange({ note: next });
    if (isDesktop() && !!next.pinned !== !!prev.pinned) {
      void (next.pinned ? openSticky(next) : closeSticky(next.id));
    }
  }

  /**
   * Append text to a note without waiting for anything: the share sheet's
   * "…or append to" path. Queued like any write, so it lands when the
   * network does and survives the page closing.
   */
  appendTo(id: string, html: string, pin = false): Promise<void> {
    if (this.isCloud) this.syncStatus = 'saving';
    // Optimistic paint so the note reads right immediately; the queued op
    // re-derives from fresh content when it runs.
    // (Unstamped: it shows the share at once but is no edit of its own, so a
    // fresher copy of the note from elsewhere still wins until the share has
    // landed on it.)
    const idx = this.notes.findIndex((n) => n.id === id);
    if (idx !== -1) {
      const n = this.notes[idx];
      this.notes[idx] = { ...n, contentHtml: (n.contentHtml || '') + html, pinned: n.pinned || pin };
    }
    return this.#outbox.push({ kind: 'append', id, html, pin, shareId: cryptoId() });
  }

  #settled(ok: boolean, e?: unknown) {
    // A save waiting its turn behind a share is no failure.
    if (!ok && (e as { name?: string } | null)?.name === 'Deferred') return;
    if (!ok) return this.#fail(e, true);
    this.#recovered();
    // One success doesn't clear the error while other writes are still failed;
    // a fully drained queue does.
    if (!this.#outbox.busy && this.#outbox.failedCount === 0 && this.isCloud) {
      this.syncStatus = 'synced';
    }
  }

  /** A new note, in `folder` when one is given (the list's + inside a folder). */
  create(inFolder: string | null = null): Note {
    const folder = this.folderById(inFolder)?.id;
    const note = newNote({
      paletteId: this.settings.defaultPaletteId,
      fontSize: this.settings.defaultFontSize,
      ...(folder ? { folder } : {}),
    });
    this.notes = [note, ...this.notes];
    this.activeId = note.id;
    this.#persistNote(note, /* immediate */ true);
    return note;
  }

  /**
   * Notes brought in from a file (Import notes): into the list, the newest
   * on top, and to storage like any new note. One that is already here (the
   * same id: the same note from the same file) is left as it is. Resolves
   * once each has landed or failed, with how many have not landed (no
   * connection: they stay queued, and are sent when it is back).
   */
  async importNotes(notes: Note[]): Promise<number> {
    const have = new Set(this.notes.map((n) => n.id));
    const fresh = notes.filter((n) => !have.has(n.id));
    if (fresh.length === 0) return 0;
    // One deleted a moment ago (an import undone, then wanted after all) is
    // asked for again: its delete no longer stands in the way of its save.
    for (const n of fresh) this.#deleted.delete(n.id);
    this.notes = [...[...fresh].sort((a, b) => b.updatedAt - a.updatedAt), ...this.notes];
    await Promise.all(fresh.map((n) => this.#save(n)));
    return fresh.filter((n) => this.#outbox.has(n.id)).length;
  }

  /**
   * A note born pinned: the + on a sticky's title bar. Written before its
   * window is created, like any pin, and opened beside the sticky that asked.
   */
  async createPinned(near?: { x: number; y: number }): Promise<Note> {
    const note = newNote({
      paletteId: this.settings.defaultPaletteId,
      fontSize: this.settings.defaultFontSize,
      pinned: true,
      tilt: rollTilt(),
    });
    this.notes = [note, ...this.notes];
    const saved = this.#save(note);
    // Cloud: a sticky paints from this device's cache as it boots — so the
    // window can open as soon as the note is in there (a moment), instead
    // of after the upload round-trip (the "delay when adding" from a
    // sticky). Local files have no cache: wait there.
    if (!this.isCloud) await saved;
    else await this.#cacheNotes();
    await openSticky(note, near);
    return note;
  }

  /** Patch a note in place and schedule a debounced save. */
  update(id: string, patch: Partial<Note>) {
    const idx = this.notes.findIndex((n) => n.id === id);
    if (idx === -1) return;
    // Each pin gets its own lean, so putting a note back up looks like
    // putting a note back up.
    if (patch.pinned && !this.notes[idx].pinned) patch = { ...patch, tilt: rollTilt() };
    // Unpinned is untucked: pinning it again brings the sticky up in full.
    if ('pinned' in patch && !patch.pinned && this.notes[idx].tucked) patch = { ...patch, tucked: false };
    // Each changed field remembers when, so copies merge field by field.
    const updated = patchNote(plain(this.notes[idx]), patch);
    this.notes[idx] = updated;
    // Pin/unpin spawns or closes the desktop sticky window (no-op on web and
    // Android: the window calls in desktop.ts return early off the desktop).
    // A switch (tuck, colour, archive, reminder) goes out at once, to the
    // other windows and to storage; only typing and sliders wait to settle.
    const switchOnly = Object.keys(patch).every((k) => AppStore.#SWITCHES.has(k));
    if (!('pinned' in patch)) return this.#persistNote(updated, switchOnly);
    void (patch.pinned ? this.#pin(updated) : this.#unpin(updated));
  }

  /**
   * The sticky must boot into the pinned state (its new lean above all), not
   * the previous one with a snap to follow. With Drive, it paints from this
   * device's cache as it boots (paintCachedNow) and takes the write's result
   * over the bus, so the cache is written and the window opened at once; the
   * Drive round-trip (a read-merge-write, 1–3 s) runs alongside. It used to
   * run first, and that was the whole wait between the click and the note.
   * Local files are read straight from disk, so there the write still goes
   * first: it is a local write, and quick.
   */
  async #pin(note: Note) {
    this.#cancelDebounce(note.id);
    const copy = plain(note);
    if (this.#backend?.kind !== 'drive') {
      await this.#save(copy);
      await openSticky(note);
      return;
    }
    const cached = this.#cacheNotes();
    const saving = this.#save(copy);
    await cached;
    await openSticky(note);
    await saving;
  }

  /**
   * The mirror image: the sticky calls this from inside the window being
   * closed, and closing it destroys the webview mid-request. Write first, so
   * the server doesn't keep `pinned: true` and bring the sticky back on the
   * next launch.
   */
  async #unpin(note: Note) {
    this.#cancelDebounce(note.id);
    // Off the screen immediately; the window is destroyed only once the
    // write has landed (closing it mid-request would abort the request).
    void hideSticky(note.id);
    await this.#save(plain(note));
    // Pinned again while the write was out: the pin showed this same hidden
    // window again, and it stays. (The wait above runs until the note's
    // queue is empty, so it also covered the pin's own write; closing here
    // took the sticky away from a note still pinned.)
    if (this.notes.find((n) => n.id === note.id)?.pinned) return;
    await closeSticky(note.id);
  }

  #cancelDebounce(id: string) {
    const t = this.#timers.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      this.#timers.delete(id);
    }
  }

  /**
   * This window is a sticky and its note is no longer pinned (unpinned or
   * archived here, in the main window, on the phone): off the screen at
   * once, and closed as soon as nothing of this window's own is still on
   * its way to storage (closing a window ends its requests). A sticky used
   * to hide and leave the closing to whichever window had unpinned it. One
   * that learned of the unpin any other way stayed, hidden, for anything
   * that shows windows to bring back.
   */
  async putAwaySticky(id: string) {
    if (this.#puttingAway) return;
    this.#puttingAway = true;
    try {
      await hideSticky(id).catch(() => {});
      this.flush();
      // As long as an upload may take, and a little more.
      await this.#outbox.idle(150_000);
      // Pinned again meanwhile: that showed this window again, and it stays.
      if (this.notes.find((n) => n.id === id)?.pinned) return;
      await closeSticky(id);
    } finally {
      this.#puttingAway = false;
    }
  }
  #puttingAway = false;

  /**
   * Mirror an edit made in another window of this app (desktop only), from
   * the moment this window has a list to mirror it in, not once its load is
   * over. Resolves when the window is listening; safe to call again.
   *
   * It used to start after the load. A note archived on its sticky while the
   * main window was still loading (the first minute of a cold start, with a
   * big account) went unheard there; the load read the copy from before, and
   * the main window then opened the "missing" sticky of a pinned note again,
   * until its next look at Drive closed it.
   */
  listenForChanges(): Promise<void> {
    // One that could not start listening may try again.
    return (this.#listening ??= this.#listen().catch((e) => {
      this.#listening = null;
      throw e;
    }));
  }
  #listening: Promise<void> | null = null;

  #listen(): Promise<void> {
    return onRemoteChange((change) => {
      // Nothing on screen yet (no copy of the notes on this device, and the
      // load not in): the load brings it. Taken in now, a single note would
      // stand where the cached list was about to be painted.
      if (!this.loaded) return;
      if (change.settings) this.#adoptSettings(change.settings, false);
      const n = change.note;
      if (!n) return;
      const idx = this.notes.findIndex((x) => x.id === n.id);
      // A note this window has never seen (created from a sticky's + button)
      // joins the list now rather than on the next poll.
      if (idx === -1) {
        if (!this.#isDeleted(n.id)) this.notes = [n, ...this.notes];
        return;
      }
      // Field by field, as everywhere: this window's unsaved typing keeps
      // its text, and the other window's tuck or colour still lands. (It used
      // to be skipped whole while this window had anything unsaved, and that
      // save then put the old tuck back.)
      const cur = plain(this.notes[idx]);
      const next = mergeNotes(cur, n);
      if (noteRev(next) !== noteRev(cur) || next.contentHtml !== cur.contentHtml) this.notes[idx] = next;
    });
  }

  /** Commit a drag-and-drop rearrangement (one settings write, not N). */
  async reorder(ids: string[]) {
    // Put down where it was picked up: nothing was reordered. (Saved as an
    // order, it was a later one than the order another device had just
    // made, and undid it.)
    if (ids.join() === this.notes.map((n) => n.id).join()) return;
    const byId = new Map(this.notes.map((n) => [n.id, n]));
    this.notes = ids.map((id) => byId.get(id)).filter((n): n is Note => !!n);
    await this.saveSettings({ noteOrder: ids });
  }

  /** Drive folder and settings file ids, when syncing through Drive (Android widgets). */
  driveIds(): { notesFolderId: string | null; settingsId: string | null } | null {
    return this.#backend?.driveIds?.() ?? null;
  }

  /** Set or clear (null) a note's reminder. */
  setReminder(id: string, at: number | null) {
    this.update(id, { remindAt: at ?? undefined });
  }

  /**
   * PC app: reminders that have come due pin their note as a sticky, once.
   * Clearing remindAt in the same write is what makes it once, on every
   * device. Only the desktop acts; phones notify but leave the note alone,
   * so a phone that fires first can't steal the pin from the PC.
   */
  fireDueReminders(now = Date.now()) {
    for (const n of this.notes) {
      if (!n.remindAt || n.remindAt > now || n.archived) continue;
      if (!n.pinned) {
        // Up in full, whatever its window remembers (a note from before the
        // tucked flag would otherwise reopen tucked).
        this.update(n.id, { pinned: true, tucked: false, remindAt: undefined });
        continue;
      }
      // Already a sticky: bring it out of its tuck and to the front, so the
      // reminder is seen either way.
      this.update(n.id, n.tucked ? { remindAt: undefined, tucked: false } : { remindAt: undefined });
      void openSticky(n);
    }
  }

  /** The earliest reminder set (past or not); what the PC's alarm waits for. */
  get nextReminderAt(): number | null {
    let at: number | null = null;
    for (const n of this.notes) {
      if (n.remindAt && !n.archived && (at === null || n.remindAt < at)) at = n.remindAt;
    }
    return at;
  }

  /**
   * Archive or restore a note. An archived note leaves the list, the widgets
   * and the share targets but stays searchable; a pinned one comes down off
   * the desktop first. The selection moves on to the next note in view.
   */
  setArchived(id: string, on: boolean) {
    const note = this.notes.find((n) => n.id === id);
    if (!note) return;
    const patch: Partial<Note> = { archived: on };
    if (on && note.pinned) patch.pinned = false;
    // What Undo puts back: visible again, and on the desktop if it was.
    this.undoArchive = on ? { id, label: noteLabel(note), pinned: !!note.pinned } : null;
    this.update(id, patch);
    if (on && this.activeId === id) {
      this.activeId = this.#nextBeside(note);
      this.mobileOpen = false;
    }
  }

  // ---- folders ---------------------------------------------------------
  // One level of folders. The list of them is a setting, merged folder by
  // folder (each remembers when it changed; a deleted one stays in the
  // stored list, marked gone, so the delete travels too). Which folder a
  // note is in is a field of the note, merged like its colour. A note whose
  // folder is gone is in the main list.

  /** The folders, A to Z (numbers in order: "Week 2" before "Week 10"). */
  get folders(): Folder[] {
    return (this.settings.folders ?? [])
      .filter((f) => !f.gone)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  }

  folderById(id: string | null | undefined): Folder | null {
    if (!id) return null;
    return (this.settings.folders ?? []).find((f) => f.id === id && !f.gone) ?? null;
  }

  /** The stored list with one folder changed (or added), stamped now. */
  #foldersWith(folder: Folder): Folder[] {
    const all = plain(this.settings.folders ?? []);
    const was = all.find((f) => f.id === folder.id);
    const next = { ...folder, at: Math.max(Date.now(), (was?.at ?? 0) + 1) };
    // Through the merge for its order: the same folders are the same list.
    return mergeFolders(all, [next]);
  }

  /** The folder a note is in, if that folder still exists. */
  folderOf(note: Note): Folder | null {
    return this.folderById(note.folder);
  }

  /** A new folder by this name (or the one already called that). */
  createFolder(name: string): Folder | null {
    const clean = name.trim().slice(0, 60);
    if (!clean) return null;
    const same = this.folders.find((f) => f.name.toLowerCase() === clean.toLowerCase());
    if (same) return same;
    const folder = { id: cryptoId(), name: clean };
    void this.saveSettings({ folders: this.#foldersWith(folder) });
    return folder;
  }

  /**
   * Folders by these names, made in one go where there is none yet (the
   * labels of an import: one change to the settings, not one a folder).
   * Returns every folder's id by its name in lower case.
   */
  ensureFolders(names: string[]): Map<string, string> {
    const ids = new Map<string, string>();
    for (const f of this.folders) ids.set(f.name.toLowerCase(), f.id);
    let all: Folder[] | null = null;
    for (const name of names) {
      const clean = name.trim().slice(0, 60);
      if (!clean || ids.has(clean.toLowerCase())) continue;
      const folder = { id: cryptoId(), name: clean, at: Date.now() };
      all = mergeFolders(all ?? plain(this.settings.folders ?? []), [folder]);
      ids.set(clean.toLowerCase(), folder.id);
    }
    if (all) void this.saveSettings({ folders: all });
    return ids;
  }

  renameFolder(id: string, name: string) {
    const clean = name.trim().slice(0, 60);
    if (!clean || !this.folderById(id)) return;
    void this.saveSettings({ folders: this.#foldersWith({ id, name: clean }) });
  }

  /** The folder goes; its notes stay, back in the main list. */
  deleteFolder(id: string) {
    const folder = this.folderById(id);
    if (!folder) return;
    for (const n of this.notes) if (n.folder === id) this.update(n.id, { folder: null });
    void this.saveSettings({ folders: this.#foldersWith({ id, name: folder.name, gone: true }) });
    if (this.openFolder === id) this.openFolder = null;
  }

  /**
   * The note to open when none is chosen (a launch, the open one deleted
   * elsewhere): the first in the main list, else the first in use. The list
   * shows where the open note lives, so this decides where a launch lands.
   */
  #defaultNote(): string | null {
    const live = this.notes.filter((n) => !n.archived);
    return (live.find((n) => !this.folderOf(n)) ?? live[0])?.id ?? null;
  }

  /**
   * After the open note leaves (archived, or deleted from the archive): the
   * next one where it was — its folder, the main list, the archive — or
   * none. Any note at all could be in another folder, and the list would
   * follow it there.
   */
  #nextBeside(gone: Note): string | null {
    const where = (n: Note) => (n.archived ? 'archive' : (this.folderOf(n)?.id ?? ''));
    const at = where(gone);
    return this.notes.find((n) => n.id !== gone.id && where(n) === at)?.id ?? null;
  }

  /**
   * Into a folder, or out of any (null). An archived note filed in a folder
   * comes back out of the archive: it is wanted again, and a folder lists
   * only the notes in use (it used to stay archived, and its folder looked
   * empty).
   */
  moveToFolder(noteId: string, folderId: string | null) {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    const revive = !!folderId && !!note.archived;
    if ((note.folder ?? null) === folderId && !revive) return;
    this.update(noteId, revive ? { folder: folderId, archived: false } : { folder: folderId });
  }

  /** The note just archived, while its Undo is on offer (UndoToast). */
  undoArchive = $state<{ id: string; label: string; pinned: boolean } | null>(null);

  /** Undo the last archive: back in the list, selected, re-pinned if it was. */
  restoreArchived() {
    const offer = this.undoArchive;
    this.undoArchive = null;
    if (!offer || !this.notes.some((n) => n.id === offer.id)) return;
    this.update(offer.id, offer.pinned ? { archived: false, pinned: true } : { archived: false });
    this.activeId = offer.id;
  }

  async remove(id: string) {
    const gone = this.notes.find((n) => n.id === id);
    this.notes = this.notes.filter((n) => n.id !== id);
    if (this.activeId === id) {
      this.activeId = gone ? this.#nextBeside(gone) : this.#defaultNote();
      this.mobileOpen = false; // drop out of fullscreen after deleting on phones
    }
    // The debounce timer MUST die here. Left alive, it fired 400ms later,
    // found the note gone from the list, and wrote its captured copy back.
    this.#cancelDebounce(id);
    void closeSticky(id); // a deleted note must not leave a sticky behind
    this.#cacheNotes();
    // The queued delete is the tombstone until it lands; the in-memory one
    // covers the backend's propagation lag afterwards.
    await this.#outbox.push({ kind: 'delete', id });
    this.#deleted.set(id, Date.now());
  }

  async saveSettings(patch: Partial<Settings>) {
    this.#settingsChanged = true;
    // Each changed setting remembers when, so copies merge setting by setting.
    this.settings = patchSettings(plain(this.settings), patch);
    this.#cacheNotes();
    void broadcastChange({ settings: plain(this.settings) });
    try {
      // Read, merge, write, one at a time: a copy of the settings from before
      // another device's change must not put the old value back.
      await this.#inLane('settings', () => this.#writeSettings());
    } catch (e) {
      // Dropped by the network: kept here, sent again once Drive answers.
      if (isTransient(e)) this.#settingsOwed = true;
      this.#fail(e, isTransient(e));
    }
  }

  /**
   * Move every debounced edit into the outbox right now (page hide, window
   * close). The outbox mirrors itself to localStorage synchronously on push,
   * so even if the page dies before the request completes, the write runs on
   * the next launch.
   */
  flush() {
    for (const id of [...this.#timers.keys()]) this.#flushOne(id);
  }

  #flushOne(id: string) {
    this.#cancelDebounce(id);
    const n = this.notes.find((x) => x.id === id);
    if (n) void this.#save(plain(n));
  }

  #persistNote(note: Note, immediate = false) {
    this.#cancelDebounce(note.id);
    if (immediate) return this.#flushOne(note.id);
    // A big note on a metered connection waits longer for the typing to
    // stop: every send is the whole note (see metered.ts). Leaving the
    // note or the app sends it at once all the same (flush).
    const patient = this.isCloud && (note.contentHtml?.length ?? 0) > BIG_NOTE && metered();
    if (patient && !this.#saidPatient) {
      this.#saidPatient = true;
      logDiag(`SAVE a note over ${BIG_NOTE / 1000} KB waits ${PATIENT_MS / 1000}s for typing to stop: metered connection`);
    }
    this.#timers.set(
      note.id,
      setTimeout(() => this.#flushOne(note.id), patient ? PATIENT_MS : 400)
    );
  }
  #saidPatient = false;

  // ---- reads ----------------------------------------------------------------

  /**
   * Settings changes that must reach accounts which already saved the old
   * value, once each. Runs only after a successful load, so an offline start
   * can never write defaults over the real settings. v1 (0.22): list above
   * the note with automatic columns, and sticky tilt off. v2 (0.27): new
   * notes start at text size 22 instead of 18, unless someone chose
   * another size themselves.
   */
  #migrateSettings() {
    const v = this.settings.settingsVersion ?? 0;
    if (v >= 3) return;
    const patch: Partial<Settings> = { settingsVersion: 3 };
    if (v < 1) Object.assign(patch, { layout: 'top', listColumns: 'auto', stickyTilt: false });
    if (v < 2 && this.settings.defaultFontSize === BASE_FONT_PX) patch.defaultFontSize = DEFAULT_NOTE_PX;
    // v3: saved colours share the five custom slots with patterns. They
    // move into the free slots in order; notes keep their custom:<hex>.
    const colours = this.settings.customColors ?? [];
    if (colours.length) {
      const slots = Array.from({ length: 5 }, (_, i) => this.settings.customPatterns?.[i] ?? null);
      for (const hex of colours) {
        const free = slots.indexOf(null);
        if (free < 0) break;
        slots[free] = { px: '0'.repeat(64), tint: hex, bg: hex, solid: true };
      }
      patch.customPatterns = slots;
      patch.customColors = [];
    }
    void this.saveSettings(patch);
  }

  /** Manual "sync now" — bypasses the focus throttle and any backoff. */
  async syncNow() {
    this.#lastReload = 0;
    this.#pollBackoffUntil = 0;
    this.#settingsCheckedAt = 0;
    await this.reload();
  }

  /**
   * Background sync: pick up changes made on other devices (or in sticky
   * windows) without the user touching anything. Skipped while edits are
   * pending, so it never fights the typist.
   */
  startAutoSync(intervalMs: number) {
    if (this.#autoTimer) clearInterval(this.#autoTimer);
    this.#autoTimer = setInterval(() => {
      // A background browser tab — or the Android app behind another app —
      // has no business polling Drive. A desktop sticky is the opposite case:
      // it sits on the user's screen showing a note, and it is never the
      // focused window, so gating it on visibility is how it ends up
      // displaying stale content indefinitely.
      if (!isDesktop() && document.visibilityState !== 'visible') return;
      // Failed writes get their retry here, on the app's heartbeat.
      this.#outbox.retryDue();
      // Never refresh over work that hasn't landed yet: debounced edits or
      // uploads still in flight (this is what made a fresh note flicker away
      // and stole editor focus). Failed-and-waiting writes don't block a
      // refresh — offline for an hour must not also mean blind for an hour.
      if (this.#timers.size || this.#outbox.busy) return;
      if (Date.now() < this.#pollBackoffUntil) return;
      this.#lastReload = 0;
      void this.reload();
    }, intervalMs);
  }

  /** Look for changes now, not at the next tick: the app just came to the
   *  front, or a share wants the current notes to choose from. */
  syncSoon() {
    if (!this.#backend || Date.now() < this.#pollBackoffUntil) return;
    this.#lastReload = 0;
    this.#settingsCheckedAt = 0;
    void this.reload();
  }

  async #writeSettings() {
    const backend = this.#backend;
    if (!backend) return;
    const stored = await this.#storedSettings();
    const mine = plain(this.settings);
    const merged = stored ? mergeSettings(mine, stored) : mine;
    // Taken in before the write, not after: the stored copy is read once
    // (see storedSettings), and a write that failed left it read and kept
    // nowhere, so the next try sent this device's settings without it: a
    // folder made elsewhere was gone from Drive, and never showed up here.
    if (stored) this.#adoptSettings(merged);
    await backend.saveSettings(merged);
  }

  async #storedSettings(): Promise<Settings | null> {
    const backend = this.#backend!;
    if (backend.storedSettings) {
      const got = await backend.storedSettings();
      return got === 'seen' ? null : got;
    }
    return backend.loadSettings();
  }

  /** Settings from elsewhere (another device, another window): setting by
   *  setting into ours, the list re-sorted if its order changed. */
  #adoptSettings(stored: Settings, tell = true) {
    const cur = plain(this.settings);
    const next = mergeSettings(cur, stored);
    if (sameSettings(next, cur)) return;
    this.settings = next;
    if (JSON.stringify(next.noteOrder ?? []) !== JSON.stringify(cur.noteOrder ?? [])) {
      this.notes = [...this.notes].sort(orderedBy(next.noteOrder ?? []));
    }
    this.#cacheNotes();
    if (tell) void broadcastChange({ settings: next });
  }

  /** While running, look for settings changed elsewhere: at most every 9s
   *  (it's one small request when nothing changed), at once when asked. */
  #settingsCheckedAt = 0;
  async #pullSettings() {
    if (!this.#backend || Date.now() - this.#settingsCheckedAt < 9_000) return;
    this.#settingsCheckedAt = Date.now();
    try {
      const stored = await this.#storedSettings();
      if (!stored) return;
      const mine = plain(this.settings);
      this.#adoptSettings(stored);
      // Writes that crossed can leave the stored copy without a change made
      // here: write it back once.
      if (settingsNewerIn(mine, stored)) void this.saveSettings({});
    } catch (e) {
      console.warn('[NotezZz sync] settings check', e); // the notes poll carries on
    }
  }

  /** Re-read notes from the backend (e.g. after a sticky window edited a file). */
  async reload() {
    if (!this.#backend || this.#reloading) return;
    // Focus events fire in bursts (main <-> sticky windows trade focus);
    // reloading on each is churn the app doesn't need.
    if (Date.now() - this.#lastReload < 3000) return;
    this.#lastReload = Date.now();
    this.#reloading = true;
    this.pulling = true;
    try {
      await this.#doReload();
      this.#pollFailures = 0;
      this.#recovered();
    } catch (e) {
      // Back off doubling from 30s to 5min: a rate limit that is polled
      // through every 6s never clears.
      this.#pollFailures += 1;
      const wait = Math.min(30_000 * 2 ** (this.#pollFailures - 1), 300_000);
      this.#pollBackoffUntil = Date.now() + wait;
      this.#fail(e, true);
    } finally {
      this.#reloading = false;
      this.pulling = false;
    }
  }

  /**
   * Merge a fetched list into what's on screen rather than replacing it. A
   * note created/edited moments ago may not be on the server yet (upload in
   * flight, or another device hasn't seen it): blindly taking the server list
   * made new notes flicker away and reverted fresh pin toggles. Local wins
   * while it is newer or still unlanded; deleted ids never come back.
   */
  #merge(fetched: Note[]): Note[] {
    const merged = new Map(
      dedupeById(fetched.filter((n) => !this.#isDeleted(n.id))).map((n) => [n.id, n])
    );
    const FRESH_MS = 20_000;
    // Writes the outbox still owes count as local copies too — otherwise a
    // save restored from a previous page load stays invisible until it lands
    // AND the next poll comes round.
    const owed = this.#outbox.pendingNotes().filter((n) => !this.notes.some((l) => l.id === n.id));
    for (const local of [...this.notes, ...owed]) {
      const remote = merged.get(local.id);
      const unlanded = this.#pending(local.id);
      const recent = Date.now() - local.updatedAt < FRESH_MS;
      if (!remote) {
        if (unlanded || recent) merged.set(local.id, plain(local));
      } else {
        // Field by field: what this device changed and what changed
        // elsewhere both stay, whichever is newer per field.
        const mine = plain(local);
        merged.set(local.id, mergeNotes(mine, remote));
        // Writes that crossed (both read before either wrote) can leave the
        // stored copy without a change this device made. Nothing is waiting
        // to write it, so write it back once; the stores then agree.
        if (!unlanded && newerIn(mine, remote)) this.#owedBack.add(local.id);
      }
    }
    // A manual arrangement wins; otherwise newest first. Never "where it was
    // on screen": that depended on what happened to be painted at the time,
    // so a reconnect or a cold start could show a different order.
    return [...merged.values()].sort(orderedBy(this.settings.noteOrder ?? []));
  }

  async #doReload() {
    if (!this.#backend) return;
    // Debounced edits enter the outbox before we fetch, so the merge sees them
    // as unlanded and keeps them. (They used to be written straight to the
    // backend here, outside the queue: no retry, and the first failure
    // abandoned every edit after it.)
    this.flush();
    const prevPinned = new Set(this.notes.filter((n) => n.pinned).map((n) => n.id));
    const prevStamp = new Map(this.notes.map((n) => [n.id, noteRev(n)]));
    const prevIds = new Set(this.notes.map((n) => n.id));
    for (const [id, at] of this.#deleted) {
      if (Date.now() - at > AppStore.#TOMBSTONE_MS) this.#deleted.delete(id);
    }
    this.#owedBack.clear();
    const notes = this.#merge(await this.#backend.listNotes());

    // Skip the update when nothing actually changed — reassigning the array
    // remounts the editor and steals focus mid-typing.
    const sig = (list: Note[]) => list.map((n) => `${n.id}:${noteRev(n)}:${n.pinned}`).join('|');
    if (sig(notes) !== sig(this.notes)) {
      this.notes = notes;
      if (this.activeId && !this.notes.some((n) => n.id === this.activeId)) {
        this.activeId = this.#defaultNote();
      }
      this.#cacheNotes();
      // Hand what we just learned to this app's other windows. Whichever
      // window notices a remote edit first updates the rest, so an open
      // sticky no longer depends on its own poll coming round.
      for (const n of this.notes) {
        if (prevStamp.get(n.id) !== noteRev(n)) void broadcastChange({ note: plain(n) });
      }
      // Desktop: honor pin changes that arrived from other devices — a note
      // pinned on the phone becomes a sticky here on the next refresh. (The
      // phone itself has no windows; its pins are for the PC to pick up.)
      if (isDesktop()) {
        const liveIds = new Set(this.notes.map((n) => n.id));
        for (const n of this.notes) {
          if (n.pinned && !prevPinned.has(n.id)) void openSticky(n);
          if (!n.pinned && prevPinned.has(n.id)) void closeSticky(n.id);
        }
        // A note deleted elsewhere disappears from the list entirely, so its
        // sticky window has to be closed here too.
        for (const id of prevIds) if (!liveIds.has(id)) void closeSticky(id);
      }
    }
    for (const id of this.#owedBack) this.#flushOne(id);
    this.#owedBack.clear();
    await this.#pullSettings();
    // A successful poll with nothing unlanded means we're in sync — the error
    // badge used to stick until the next successful WRITE, however many polls
    // succeeded in between.
    if (this.isCloud && !this.#outbox.busy && this.#outbox.failedCount === 0) {
      this.syncStatus = 'synced';
    }
  }
}

export const store = new AppStore();

/**
 * What tells one copy of a note from another, for the kept list: every
 * field but the text itself, which only its length stands for (it can be
 * megabytes, and no change to it leaves the stamps beside it alone).
 */
function listSig(n: Note): string {
  const { contentHtml, ...rest } = n;
  return `${contentHtml?.length ?? 0}:${JSON.stringify(rest)}`;
}

/** The theme app.html's early script set from the cache ('' when none). */
function earlyTheme(): 'light' | 'dark' {
  try {
    return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/** The web sign-in's account email (auth.ts remembers it), if known yet. */
function webAccount(): string | null {
  try {
    return localStorage.getItem('notezzz:acct');
  } catch {
    return null;
  }
}

/**
 * The network failing (a timeout, no connection, a dropped request) rather
 * than Google refusing something. Worth retrying quietly: a phone waking up
 * often sends its first request before its connection is back.
 */
function isTransient(e: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = e instanceof Error ? e.message : String(e);
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    name === 'NetworkError' ||
    name === 'RetryableError' ||
    /timed out|failed to fetch|network ?error|load failed|connection/i.test(msg)
  );
}
