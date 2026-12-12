// "Import notes": what the picked files hold, as notes this app can take.
//
// Read here: a Google Keep download (Takeout: one JSON per note, pictures
// beside them), a NotezZz export, a Simplenote export, and Markdown or text
// files, loose or zipped with their folders (Obsidian, Notion, Joplin,
// Bear…). Reading changes nothing: it only says what is there (a Plan), so
// the app can show it before anything is added.

import type { Note } from '$lib/types';
import { openZip } from './unzip';
import { checklistHtml, cleanHtml, esc, markdownToHtml, safeHref, textToHtml, wordsOf } from './html';

export interface Incoming {
  /** Where it comes from, in words for the screen. */
  source: 'Google Keep' | 'NotezZz' | 'Simplenote' | 'Files';
  /** The same note from the same place always gets the same id, so picking
   *  a file a second time adds nothing. */
  id: string;
  title: string;
  /** The text, in the editor's HTML. A picture stands in it as
   *  <img src="import:N"> until `pictures[N]` is read. */
  html: string;
  pictures: (() => Promise<Blob | null>)[];
  createdAt: number;
  updatedAt: number;
  /** The folder it belongs in, by name (a Keep label, a tag, a directory). */
  folder?: string;
  paletteId?: string;
  fontSize?: number;
  keepTicked?: boolean;
  archived?: boolean;
  /** In the other app's bin: counted, never brought over. */
  binned?: boolean;
  /** Recordings and other attachments a note here can't hold. */
  left: number;
}

export interface Plan {
  items: Incoming[];
  /** Picked files with nothing in them this can read, by name. */
  unread: string[];
}

interface Entry {
  path: string;
  /** Which picked file it came from. */
  origin: number;
  size: number;
  modified: number;
  bytes(): Promise<Uint8Array>;
}

// ---- small tools ----------------------------------------------------------------

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const extOf = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? '';

const PICTURE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

/** 24 hex characters from any text (cyrb128): the shape of the app's own ids. */
export function hashId(text: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < text.length; i++) {
    const k = text.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  return [h1, h2, h3].map((h) => (h >>> 0).toString(16).padStart(8, '0')).join('');
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
}

/** "a/b/../c/./d.png" → "a/c/d.png". */
function normalise(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

/** Finds the files notes point to: by path, then by name alone. */
class Shelf {
  #byPath = new Map<string, Entry>();
  #byName = new Map<string, Entry>();
  constructor(entries: Entry[]) {
    for (const e of entries) {
      this.#byPath.set(e.path.toLowerCase(), e);
      this.#byName.set(baseOf(e.path).toLowerCase(), e);
    }
  }
  find(dir: string, ref: string): Entry | null {
    let name = ref;
    try {
      name = decodeURIComponent(ref);
    } catch {
      /* a % that is just a % */
    }
    const path = normalise(dir ? `${dir}/${name}` : name).toLowerCase();
    // Keep names a picture ".jpeg" in the note and ".jpg" on disk (and the
    // other way round), depending on the year of the download.
    const twins = [path, path.replace(/\.jpeg$/, '.jpg'), path.replace(/\.jpg$/, '.jpeg')];
    for (const p of twins) {
      const hit = this.#byPath.get(p) ?? this.#byName.get(baseOf(p));
      if (hit) return hit;
    }
    return null;
  }
  picture(dir: string, ref: string): () => Promise<Blob | null> {
    return async () => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return null; // on the web: not fetched
      const entry = this.find(dir, ref);
      if (!entry) return null;
      const type = PICTURE_TYPES[extOf(entry.path)] ?? '';
      return new Blob([(await entry.bytes()) as BlobPart], { type });
    };
  }
}

// ---- Google Keep ----------------------------------------------------------------

/** Keep's colours, as the nearest of this app's. DEFAULT takes the user's own default. */
const KEEP_COLOURS: Record<string, string> = {
  RED: 'coral',
  ORANGE: 'coral',
  YELLOW: 'sunflower',
  GREEN: 'lime',
  TEAL: 'teal',
  BLUE: 'sky',
  CERULEAN: 'sky',
  DARK_BLUE: 'sky',
  PURPLE: 'lavender',
  PINK: 'rose',
  BROWN: 'sunflower',
  GRAY: 'paper',
};

function isKeepNote(j: any): boolean {
  return (
    !!j &&
    typeof j === 'object' &&
    !Array.isArray(j) &&
    ('userEditedTimestampUsec' in j || 'createdTimestampUsec' in j) &&
    ('textContent' in j || 'listContent' in j || 'attachments' in j || 'title' in j)
  );
}

function keepNote(j: any, entry: Entry, shelf: Shelf): Incoming | null {
  const title = str(j.title).trim();
  const pictures: Incoming['pictures'] = [];
  let html = '';
  let words = '';
  if (Array.isArray(j.listContent)) {
    const items = arr(j.listContent)
      .filter((i) => i && typeof i.text === 'string')
      .map((i) => ({ text: i.text as string, checked: !!i.isChecked }));
    html = checklistHtml(items);
    words = items.map((i) => i.text).join('\n');
  } else if (str(j.textContent).trim()) {
    words = str(j.textContent);
    html = textToHtml(words);
    // Newer downloads carry the note's formatting too. Taken only when it
    // says the same words: the plain text is the one that is always right.
    if (str(j.textContentHtml)) {
      const rich = cleanHtml(str(j.textContentHtml));
      if (rich && wordsOf(rich) === wordsOf(html)) html = rich;
    }
  }
  // Links Keep kept beside the note (its link previews), unless the text has them.
  for (const a of arr(j.annotations)) {
    const href = safeHref(str(a?.url));
    if (href && !words.includes(href)) html += `<p><a href="${esc(href)}">${esc(str(a?.title).trim() || href)}</a></p>`;
  }
  let left = 0;
  const dir = dirOf(entry.path);
  for (const a of arr(j.attachments)) {
    const file = str(a?.filePath);
    if (!file) continue;
    if (str(a?.mimetype).startsWith('image/') || PICTURE_TYPES[extOf(file)]) {
      html += `<img src="import:${pictures.length}">`;
      pictures.push(shelf.picture(dir, file));
    } else left++; // a voice recording: no player for its format here
  }
  if (!title && !html) return null;

  const created = Number(j.createdTimestampUsec) || 0;
  const edited = Number(j.userEditedTimestampUsec) || 0;
  const fallback = entry.modified || Date.now();
  const label = arr(j.labels)
    .map((l) => str(l?.name).trim())
    .find(Boolean);
  return {
    source: 'Google Keep',
    id: hashId(created ? `keep:${created}` : `keep:${baseOf(entry.path)}:${title}`),
    title,
    html,
    pictures,
    createdAt: Math.round((created || edited) / 1000) || fallback,
    updatedAt: Math.round((edited || created) / 1000) || fallback,
    folder: label,
    paletteId: KEEP_COLOURS[str(j.color).toUpperCase()],
    archived: !!j.isArchived,
    binned: !!j.isTrashed,
    left,
  };
}

// ---- a NotezZz export -----------------------------------------------------------

function isOwnNote(j: any): boolean {
  return !!j && typeof j.id === 'string' && typeof j.contentHtml === 'string' && typeof j.paletteId === 'string';
}

/** The note as it was exported, minus what belongs to a device or a moment:
 *  it does not come back pinned to the desktop, or with a reminder set. */
function ownNote(n: Note, folderName: string | undefined): Incoming | null {
  if (n.deleted) return null;
  const now = Date.now();
  return {
    source: 'NotezZz',
    id: /^[\w-]{6,64}$/.test(n.id) ? n.id : hashId(`notezzz:${n.id}`),
    title: str(n.title),
    html: n.contentHtml,
    pictures: [],
    createdAt: Number(n.createdAt) || now,
    updatedAt: Number(n.updatedAt) || now,
    folder: folderName,
    paletteId: n.paletteId.length <= 64 ? n.paletteId : undefined,
    fontSize: Number(n.fontSize) || undefined,
    keepTicked: n.keepTicked === true ? true : undefined,
    archived: !!n.archived,
    left: 0,
  };
}

// ---- Simplenote -----------------------------------------------------------------

function simplenote(n: any, binned: boolean): Incoming | null {
  const content = str(n?.content).replace(/\r\n?/g, '\n');
  if (!content.trim()) return null;
  const cut = content.indexOf('\n');
  const title = (cut < 0 ? content : content.slice(0, cut)).replace(/^#+\s*/, '').trim();
  const body = cut < 0 ? '' : content.slice(cut + 1).replace(/^\n+/, '');
  const now = Date.now();
  return {
    source: 'Simplenote',
    id: hashId(`simplenote:${str(n.id) || content}`),
    title: title.slice(0, 200),
    html: n.markdown ? markdownToHtml(body).html.replace(/<img src="import:\d+">/g, '') : textToHtml(body),
    pictures: [],
    createdAt: Date.parse(str(n.creationDate)) || now,
    updatedAt: Date.parse(str(n.lastModified)) || now,
    folder: arr(n.tags)
      .map((t) => str(t).trim())
      .find(Boolean),
    binned,
    left: 0,
  };
}

// ---- Markdown and text files ------------------------------------------------------

function textNote(text: string, entry: Entry, shelf: Shelf): Incoming | null {
  const md = extOf(entry.path) !== 'txt';
  let title = baseOf(entry.path).replace(/\.[a-z0-9]+$/i, '');
  let body = text.replace(/\r\n?/g, '\n');
  // Front matter (Obsidian, Jekyll, Bear): only its title is of use here.
  const front = /^---\n([\s\S]*?)\n---[ \t]*(\n|$)/.exec(body);
  if (front) {
    body = body.slice(front[0].length);
    const named = /^title:\s*(.+?)\s*$/m.exec(front[1]);
    if (named) title = named[1].replace(/^(['"])(.*)\1$/, '$2');
  }
  if (md) {
    // A first-line "# Heading" is the note's title, not part of its text.
    const heading = /^\s*#\s+(.+?)\s*#*\s*(\n|$)/.exec(body);
    if (heading) {
      title = heading[1];
      body = body.slice(heading[0].length);
    }
  }
  if (!body.trim()) return null;
  const dir = dirOf(entry.path);
  const { html, images } = md ? markdownToHtml(body) : { html: textToHtml(body.replace(/^\n+/, '')), images: [] };
  const when = entry.modified || Date.now();
  return {
    source: 'Files',
    id: hashId(`file:${entry.path}\n${text}`),
    title: title.trim().slice(0, 200),
    html,
    pictures: images.map((src) => shelf.picture(dir, src)),
    createdAt: when,
    updatedAt: when,
    left: 0,
  };
}

/**
 * A text file's folder: the directories it sits in, under the one all the
 * files share (the vault, the export's own top folder). Folders here are
 * one level, so "Projects/2024" becomes the folder "Projects / 2024".
 */
function nameFolders(found: { item: Incoming; entry: Entry }[]): void {
  const byOrigin = new Map<number, { item: Incoming; entry: Entry }[]>();
  for (const f of found) byOrigin.set(f.entry.origin, [...(byOrigin.get(f.entry.origin) ?? []), f]);
  for (const group of byOrigin.values()) {
    const dirs = group.map((f) => dirOf(f.entry.path).split('/').filter(Boolean));
    let shared = 0;
    while (dirs.every((d) => d.length > shared && d[shared] === dirs[0][shared])) shared++;
    group.forEach((f, i) => {
      const own = dirs[i].slice(shared).join(' / ');
      if (own) f.item.folder = own;
    });
  }
}

// ---- reading the picked files -----------------------------------------------------

const TEXT_EXT = new Set(['md', 'markdown', 'txt']);
/** Larger than any note: not read at all. */
const MAX_JSON = 64_000_000;
const MAX_TEXT = 2_000_000;

export async function readPicked(files: File[], onProgress: (read: number, of: number) => void = () => {}): Promise<Plan> {
  const entries: Entry[] = [];
  const unread: string[] = [];
  for (const [origin, file] of files.entries()) {
    if (extOf(file.name) === 'zip' || /zip/.test(file.type)) {
      try {
        for (const z of await openZip(file)) entries.push({ path: z.name, origin, size: z.size, modified: z.modified, bytes: z.bytes });
      } catch {
        unread.push(file.name);
      }
    } else {
      entries.push({
        path: file.webkitRelativePath || file.name,
        origin,
        size: file.size,
        modified: file.lastModified,
        bytes: async () => new Uint8Array(await file.arrayBuffer()),
      });
    }
  }

  const shelf = new Shelf(entries);
  const items: Incoming[] = [];
  // Which picked files turned out to hold an app's own export: the text
  // files beside those notes are that export's second copy of them (ours
  // has a markdown/ folder, Simplenote a .txt per note, Keep a Labels.txt).
  const exports = new Set<number>();
  const ownNotes: { note: Note; origin: number }[] = [];
  const ownFolders = new Map<number, Map<string, string>>();

  const json = entries.filter((e) => extOf(e.path) === 'json' && e.size <= MAX_JSON);
  const texts = entries.filter((e) => TEXT_EXT.has(extOf(e.path)) && e.size <= MAX_TEXT);
  const total = json.length + texts.length;
  let read = 0;

  for (const entry of json) {
    onProgress(read++, total);
    let j: any;
    try {
      j = JSON.parse(decode(await entry.bytes()));
    } catch {
      continue; // not JSON after all, or cut short
    }
    if (isKeepNote(j)) {
      exports.add(entry.origin);
      const item = keepNote(j, entry, shelf);
      if (item) items.push(item);
    } else if (isOwnNote(j)) {
      exports.add(entry.origin);
      ownNotes.push({ note: j as Note, origin: entry.origin });
    } else if (j && Array.isArray(j.folders) && 'defaultPaletteId' in j) {
      // Our settings.json: the names of the folders the notes point to.
      const names = new Map<string, string>();
      for (const f of arr(j.folders)) if (f && !f.gone && str(f.id) && str(f.name)) names.set(f.id, f.name);
      ownFolders.set(entry.origin, names);
    } else if (j && (Array.isArray(j.activeNotes) || Array.isArray(j.trashedNotes))) {
      exports.add(entry.origin);
      for (const n of arr(j.activeNotes)) {
        const item = simplenote(n, false);
        if (item) items.push(item);
      }
      for (const n of arr(j.trashedNotes)) {
        const item = simplenote(n, true);
        if (item) items.push(item);
      }
    }
  }
  for (const { note, origin } of ownNotes) {
    const item = ownNote(note, note.folder ? ownFolders.get(origin)?.get(note.folder) : undefined);
    if (item) items.push(item);
  }

  const found: { item: Incoming; entry: Entry }[] = [];
  for (const entry of texts) {
    onProgress(read++, total);
    if (exports.has(entry.origin)) continue;
    let item: Incoming | null = null;
    try {
      item = textNote(decode(await entry.bytes()), entry, shelf);
    } catch {
      /* unreadable: left out */
    }
    if (item) found.push({ item, entry });
  }
  nameFolders(found);
  for (const f of found) items.push(f.item);

  // A picked file nothing came out of is worth a word.
  const fruitful = new Set<number>([...exports, ...found.map((f) => f.entry.origin)]);
  files.forEach((file, origin) => {
    if (!fruitful.has(origin) && !unread.includes(file.name)) unread.push(file.name);
  });

  // The same note twice in one pick (two parts of a download that overlap).
  const seen = new Set<string>();
  return { items: items.filter((i) => !seen.has(i.id) && seen.add(i.id)), unread };
}
