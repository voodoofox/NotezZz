// The app's own databases on this device (IndexedDB), each the property of
// one signed-in account: what it holds is thrown away before another
// account can read it. Two are kept, and both are conveniences (a device
// without them still works, by asking Drive for everything):
//   drive/fileCache.ts  the note files as read from Drive
//   listCache.ts        the list as it was last on screen

/** A database that neither opens nor fails must not hold a launch up. */
const PATIENCE = 4000;

export function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
  });
}

export function asked<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function patient<T>(work: Promise<T>, ms = PATIENCE): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('device storage: no answer')), ms)),
  ]);
}

/** The store every one of these databases has: its owner, and odds and ends. */
export const META = 'meta';

function open(name: string, stores: Record<string, string | null>): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [store, keyPath] of Object.entries(stores)) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, keyPath ? { keyPath } : undefined);
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onsuccess = () => {
      // Another window upgrading it one day must not be kept waiting.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('device storage: blocked'));
  });
}

/**
 * The account's database by that name (`stores`: each one's key path, null
 * for keys given by hand); null when there can be none (no IndexedDB, or it
 * won't open). Another account's is emptied first.
 */
export async function openOwned(
  name: string,
  stores: Record<string, string | null>,
  account: string
): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await patient(open(name, stores));
    const tx = db.transaction([...Object.keys(stores), META], 'readwrite');
    const meta = tx.objectStore(META);
    const owner = await asked(meta.get('owner'));
    if (owner !== account) {
      for (const store of Object.keys(stores)) tx.objectStore(store).clear();
      meta.clear();
      meta.put(account, 'owner');
    }
    await patient(done(tx));
    return db;
  } catch (e) {
    console.warn(`[NotezZz] no ${name} on this device`, e);
    return null;
  }
}
