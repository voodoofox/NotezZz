// Is this device on a connection that counts the megabytes?
//
// A note is one file: an edit to one with pictures or voice memos in it
// sends all of it again (the largest in a real account: 757 KB), and the
// app sends at every 0.4 s pause in typing. On Wi-Fi and on a PC that is
// the right thing, and what makes another device show the change at once.
// On mobile data it is megabytes for a sentence, so there a big note waits
// a little longer for the typing to stop (store.svelte.ts).
//
// Only what is known counts: the Android app asks the system (a metered
// hotspot counts too); a browser on a phone says "cellular", or that the
// user asked to save data. Anything else is not metered, and nothing waits.

type Bridge = { metered?: () => boolean };
type Connection = { type?: string; saveData?: boolean };

export function metered(): boolean {
  try {
    const bridge = (window as unknown as { NotezzzAndroid?: Bridge }).NotezzzAndroid;
    if (typeof bridge?.metered === 'function') return !!bridge.metered();
    const c = (navigator as unknown as { connection?: Connection }).connection;
    return !!c && (c.saveData === true || c.type === 'cellular');
  } catch {
    return false;
  }
}
