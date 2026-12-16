// A plain copy of reactive state: what $state.snapshot gives, without what
// it costs. $state.snapshot runs structuredClone on every value it meets,
// strings included, and a note's text is megabytes once it holds pictures.
// The store copied the open note at every key typed, and every note in the
// account at every look for changes (each few seconds): the whole account's
// text, read and written out again, to change nothing.
//
// Notes and settings are JSON: objects, arrays and plain values. The objects
// and arrays are copied (the copy is no longer reactive, and safe to hand to
// the device's database or another window); everything else is passed on as
// it is, so a text stays the one string it was.

export function plain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(plain) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = plain((value as Record<string, unknown>)[key]);
    return out as T;
  }
  return value;
}
