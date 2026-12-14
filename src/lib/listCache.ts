// The list as it was last on screen, kept on the device so a launch shows
// the notes at once and Drive's answer only adds what is new. One record a
// note: a save writes that note, not the whole list.
//
// It used to be one string in localStorage, the whole list written again at
// every save. localStorage holds some five million characters for the whole
// app; an account with a few photos in its notes was at 3.6 million. Past
// the limit the write fails, silently, and every launch from then on would
// have shown the list as it was the day it last fitted.

import type { Note } from './types';
import { asked, done, openOwned, patient } from './deviceDb';

const DB_NAME = 'notezzz-list';
const NOTES = 'notes';

export class ListCache {
  #db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  /** The account's list on this device; null when there can be none. */
  static async open(account: string): Promise<ListCache | null> {
    const db = await openOwned(DB_NAME, { [NOTES]: 'id' }, account);
    return db ? new ListCache(db) : null;
  }

  async read(): Promise<Note[]> {
    const tx = this.#db.transaction(NOTES, 'readonly');
    const notes = await patient(asked(tx.objectStore(NOTES).getAll() as IDBRequest<Note[]>));
    return notes.filter((n) => n?.id);
  }

  /** False when it could not be written (all of it, or none). */
  async write(put: Note[], drop: string[]): Promise<boolean> {
    try {
      const tx = this.#db.transaction(NOTES, 'readwrite');
      const notes = tx.objectStore(NOTES);
      for (const id of drop) notes.delete(id);
      for (const note of put) notes.put(note);
      await done(tx);
      return true;
    } catch (e) {
      console.warn('[NotezZz] list not kept on this device', e);
      return false;
    }
  }
}
