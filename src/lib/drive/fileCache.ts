// What this device has already read from Drive, kept between launches: each
// note file with the modified time it was read (or written) at, the place in
// Drive's changes feed that copy is good up to, and where the notes folder
// is. With it a launch asks Drive what changed since and fetches only that.
//
// Before, none of it outlived the page: every start of the app, and every
// sticky window as it opened, downloaded every note in the account again
// before a note made on another device could show (98 files on the account
// this was found on: the phone took most of a minute on mobile data).
//
// Kept in IndexedDB, not localStorage: notes carry pictures and voice memos
// (megabytes), and every window of the app shares it. It is a convenience
// and nothing more: a browser without it, a full disk or a database that
// won't open means a launch that downloads everything, as it used to.
//
// Each entry is exactly what Drive held at that modified time, never this
// device's unsent edits: the listing at every launch can then tell, by the
// time alone, which entries are out of date.

import type { Note } from '../types';

export interface HeldFile {
  fileId: string;
  modifiedTime: string;
  note: Note;
}

/** Where the notes live in Drive, as found at an earlier launch. */
export interface Place {
  /** The folder picked by hand when this was found (null: found by name). */
  adopted: string | null;
  folderId: string;
  notesFolderId: string;
  settingsId: string | null;
}

export interface Held {
  files: HeldFile[];
  /** The changes feed position the files are good up to. */
  token: string | null;
  place: Place | null;
}

export interface CacheWrite {
  put?: HeldFile[];
  drop?: string[];
  /** Left as it is when absent. */
  token?: string | null;
  place?: Place | null;
}

const DB_NAME = 'notezzz-drive';
const FILES = 'files';
const META = 'meta';
/** A database that neither opens nor fails must not hold a launch up. */
const PATIENCE = 4000;

type Row = { fileId: string; modifiedTime: string; json: string };

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
  });
}

function asked<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function patient<T>(work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('file cache: no answer')), PATIENCE)),
  ]);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: 'fileId' });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onsuccess = () => {
      // Another window upgrading it one day must not be kept waiting.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('file cache: blocked'));
  });
}

export class FileCache {
  #db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  /**
   * This device's copy of the account's files; null when there can be none
   * (no IndexedDB, or it won't open). Another account's copy is thrown away
   * first: it is only ever read by the account it was made for.
   */
  static async open(account: string): Promise<FileCache | null> {
    if (typeof indexedDB === 'undefined') return null;
    try {
      const db = await patient(openDb());
      const tx = db.transaction([FILES, META], 'readwrite');
      const meta = tx.objectStore(META);
      const owner = await asked(meta.get('owner'));
      if (owner !== account) {
        tx.objectStore(FILES).clear();
        meta.clear();
        meta.put(account, 'owner');
      }
      await patient(done(tx));
      return new FileCache(db);
    } catch (e) {
      console.warn('[NotezZz] no file cache on this device', e);
      return null;
    }
  }

  async read(): Promise<Held> {
    const tx = this.#db.transaction([FILES, META], 'readonly');
    const [rows, token, place] = await patient(
      Promise.all([
        asked(tx.objectStore(FILES).getAll() as IDBRequest<Row[]>),
        asked(tx.objectStore(META).get('token') as IDBRequest<string | undefined>),
        asked(tx.objectStore(META).get('place') as IDBRequest<Place | undefined>),
      ])
    );
    const files: HeldFile[] = [];
    for (const row of rows) {
      try {
        const note = JSON.parse(row.json) as Note;
        if (note?.id && row.modifiedTime) files.push({ fileId: row.fileId, modifiedTime: row.modifiedTime, note });
      } catch {
        /* an entry that can't be read is one to download again */
      }
    }
    return { files, token: token ?? null, place: place ?? null };
  }

  /** All of it or none of it: the feed position never lands without the
   *  files it vouches for. False when it could not be written. */
  async write(w: CacheWrite): Promise<boolean> {
    try {
      const tx = this.#db.transaction([FILES, META], 'readwrite');
      const files = tx.objectStore(FILES);
      const meta = tx.objectStore(META);
      for (const id of w.drop ?? []) files.delete(id);
      for (const f of w.put ?? []) {
        files.put({ fileId: f.fileId, modifiedTime: f.modifiedTime, json: JSON.stringify(f.note) } satisfies Row);
      }
      if (w.token !== undefined) {
        if (w.token) meta.put(w.token, 'token');
        else meta.delete('token');
      }
      if (w.place !== undefined) {
        if (w.place) meta.put(w.place, 'place');
        else meta.delete('place');
      }
      await done(tx);
      return true;
    } catch (e) {
      console.warn('[NotezZz] file cache not written', e);
      return false;
    }
  }
}
