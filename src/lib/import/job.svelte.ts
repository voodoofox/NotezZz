// "Import notes" as the app runs it: read the picked files, show what is in
// them, and on a yes add the notes a few at a time.
//
// It lives outside Settings, so closing Settings (or looking at the notes as
// they arrive) doesn't stop it. A few at a time, because each note is a
// write of its own to the user's storage: a thousand at once would queue a
// thousand uploads, and the queue is mirrored on the device with every
// change. If the connection drops, it stops with what is in; the same file
// picked again carries on where it left off (a note already here is skipped).
//
// And it can be undone: until its result is closed, the notes this run added
// (and the folders it made, if they are empty again) can be taken back out.
// There is no other way to delete three hundred notes at once.

import { store } from '$lib/store.svelte';
import { newNote, type Note } from '$lib/types';
import { imageToDataUrl } from '$lib/editor/pasteImage';
import { readPicked, type Incoming, type Plan } from './sources';

/** Notes written together; the next few wait for these to land. */
const BATCH = 4;

export interface Choice {
  /** What a yes would add, oldest first. */
  fresh: Incoming[];
  /** Read, but already among the user's notes. */
  already: number;
  /** In the other app's bin: never brought over. */
  binned: number;
  /** Archived there (among `fresh` only if they are wanted). */
  archived: number;
  /** The folders `fresh` would be sorted into, A to Z. */
  folders: string[];
  /** Where the notes come from. */
  sources: string[];
}

/** A folder's name as the app would store it. */
const folderName = (name: string | undefined) => (name ?? '').trim().slice(0, 60);

export function choose(plan: Plan, opts: { folders: boolean; archived: boolean }, have: Set<string>): Choice {
  const live = plan.items.filter((i) => !i.binned);
  const wanted = live.filter((i) => !have.has(i.id));
  const fresh = wanted.filter((i) => opts.archived || !i.archived).sort((a, b) => a.updatedAt - b.updatedAt);
  const names = new Map<string, string>();
  if (opts.folders) {
    for (const i of fresh) {
      const name = folderName(i.folder);
      if (name && !i.archived && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
  }
  return {
    fresh,
    already: live.length - wanted.length,
    binned: plan.items.length - live.length,
    archived: wanted.filter((i) => i.archived).length,
    folders: [...names.values()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })),
    sources: [...new Set(plan.items.map((i) => i.source))],
  };
}

/** The note's pictures read, shrunk like any picture put in a note, and set in its text. */
async function withPictures(item: Incoming): Promise<{ html: string; lost: number }> {
  let html = item.html;
  let lost = 0;
  for (const [i, read] of item.pictures.entries()) {
    let src = '';
    try {
      const blob = await read();
      if (blob) src = await imageToDataUrl(new File([blob], 'picture', { type: blob.type }));
    } catch {
      /* not a picture the browser can open */
    }
    if (!src) lost++;
    html = html.replace(`<img src="import:${i}">`, () => (src ? `<img src="${src}">` : ''));
  }
  // A picture alone on its line is a block of its own, not a paragraph.
  html = html.replace(/<p>\s*(<img [^>]*>)\s*<\/p>/g, '$1').replace(/<p><\/p>$/, '');
  return { html, lost };
}

class ImportJob {
  phase = $state<'idle' | 'reading' | 'ready' | 'running' | 'done' | 'undoing'>('idle');
  plan = $state.raw<Plan | null>(null);
  /** Sort into folders by label, tag or directory. */
  folders = $state(true);
  /** Bring archived notes too (into the archive). */
  archived = $state(true);
  read = $state(0);
  readOf = $state(0);
  done = $state(0);
  total = $state(0);
  /** How it ended, for the screen. */
  added = $state(0);
  lostPictures = $state(0);
  leftFiles = $state(0);
  /** Stopped early: the notes written last have not reached storage. */
  stalled = $state(false);
  error = $state('');
  /** A word after the fact ("taken out again"). */
  message = $state('');
  /** What this run added and made, for Undo. */
  #addedIds: string[] = [];
  #madeFolders: string[] = [];

  get busy(): boolean {
    return this.phase === 'reading' || this.phase === 'running' || this.phase === 'undoing';
  }

  get choice(): Choice | null {
    if (!this.plan) return null;
    return choose(this.plan, { folders: this.folders, archived: this.archived }, new Set(store.notes.map((n) => n.id)));
  }

  async pick(files: File[]) {
    if (files.length === 0 || this.busy) return;
    this.reset();
    this.phase = 'reading';
    try {
      this.plan = await readPicked(files, (read, of) => {
        this.read = read;
        this.readOf = of;
      });
      this.phase = 'ready';
    } catch (e) {
      console.error('import: read', e);
      this.error = 'Those files could not be read.';
      this.phase = 'idle';
    }
  }

  async run() {
    const choice = this.choice;
    if (this.phase !== 'ready' || !choice || choice.fresh.length === 0) return;
    this.phase = 'running';
    this.total = choice.fresh.length;
    this.done = 0;
    try {
      const had = new Set(store.folders.map((f) => f.id));
      const folderIds = store.ensureFolders(choice.folders);
      this.#madeFolders = [...folderIds.values()].filter((id) => !had.has(id));
      for (let at = 0; at < choice.fresh.length; at += BATCH) {
        const notes: Note[] = [];
        for (const item of choice.fresh.slice(at, at + BATCH)) {
          const { html, lost } = await withPictures(item);
          this.lostPictures += lost;
          this.leftFiles += item.left;
          const folder = item.archived ? undefined : folderIds.get(folderName(item.folder).toLowerCase());
          notes.push(
            newNote({
              id: item.id,
              title: item.title,
              contentHtml: html,
              paletteId: item.paletteId ?? store.settings.defaultPaletteId,
              fontSize: item.fontSize ?? store.settings.defaultFontSize,
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
              ...(item.archived ? { archived: true } : {}),
              ...(item.keepTicked ? { keepTicked: true } : {}),
              ...(folder ? { folder } : {}),
            })
          );
        }
        const owed = await store.importNotes(notes);
        this.#addedIds.push(...notes.map((n) => n.id));
        this.done += notes.length;
        this.added += notes.length;
        if (owed > 0) {
          this.stalled = true;
          break;
        }
      }
    } catch (e) {
      console.error('import: run', e);
      this.error = 'Something went wrong part of the way. Pick the same file again to carry on.';
    }
    this.phase = 'done';
  }

  /** Take out again what this run added. */
  async undo() {
    if (this.phase !== 'done' || this.#addedIds.length === 0) return;
    const ids = this.#addedIds;
    this.phase = 'undoing';
    this.total = ids.length;
    this.done = 0;
    try {
      for (let at = 0; at < ids.length; at += BATCH) {
        const batch = ids.slice(at, at + BATCH);
        await Promise.all(batch.map((id) => store.remove(id)));
        this.done += batch.length;
      }
      // The folders it made go too, unless something has been put in them.
      for (const id of this.#madeFolders) if (!store.notes.some((n) => n.folder === id)) store.deleteFolder(id);
    } catch (e) {
      console.error('import: undo', e);
    }
    const count = ids.length;
    this.phase = 'done';
    this.reset();
    this.message = `Taken out again: ${count} ${count === 1 ? 'note' : 'notes'}.`;
  }

  reset() {
    if (this.busy) return;
    this.phase = 'idle';
    this.message = '';
    this.#addedIds = [];
    this.#madeFolders = [];
    this.plan = null;
    this.read = this.readOf = this.done = this.total = 0;
    this.added = this.lostPictures = this.leftFiles = 0;
    this.stalled = false;
    this.error = '';
  }
}

export const importJob = new ImportJob();
