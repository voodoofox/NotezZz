// The PC's daily backup, when the app is signed in to Drive.
//
// The PC side copies its local notes folder once a day (backup.rs), and
// that is the backup for an app that keeps its notes in that folder. Signed
// in to Drive, the notes are not there: the copy was of nothing, or of what
// the folder held before the sign-in. So the app hands over the notes it
// holds, and the PC side keeps the first hand-over of each day (seven days
// of them, beside the folder copies).
//
// The first hand-over of a launch is this device's own copy, before Drive
// has been asked for anything: whatever that session's sync does, the day's
// backup is from before it.

import { isDesktop } from './storage/backend';
import type { Note, Settings } from './types';

/** The day (UTC, as the PC side names its folders) already handed over. */
let doneDay = '';
let busy: Promise<void> | null = null;

const today = () => new Date().toISOString().slice(0, 10);

/** What goes into the day's folder: a file per note, and the settings. */
export function backupFiles(notes: Note[], settings: Settings): [string, string][] {
  const files: [string, string][] = [];
  for (const n of notes) {
    // The names the PC side takes (as its own note files are named).
    const id = n.id.replace(/[^A-Za-z0-9_-]/g, '');
    if (id) files.push([`${id}.json`, JSON.stringify(n)]);
  }
  files.push(['settings.json', JSON.stringify(settings)]);
  return files;
}

/** Hand the notes over for today's backup, if today has none from the app
 *  yet. PC only; cheap to call again (it remembers the day). */
export function backupToday(notes: Note[], settings: Settings): Promise<void> {
  if (!isDesktop() || !notes.length || today() === doneDay) return Promise.resolve();
  return (busy ??= (async () => {
    const day = today();
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('backup_notes', { files: backupFiles(notes, settings) });
      doneDay = day;
    } catch (e) {
      console.error('[NotezZz] backup', e); // tried again at the next call
    } finally {
      busy = null;
    }
  })());
}

/** Show the backups folder (Settings). */
export async function openBackups(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('open_backups');
}
