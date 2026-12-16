// What typing, searching and idling may cost. Each of these was found by
// measuring an account with pictures in it (megabytes of note text), where
// work that reads or copies "the note" is work on megabytes:
//
//   - the store copied a note's whole text at every key ($state.snapshot),
//     and every note's at every look for changes
//   - the list measured a row (a forced layout) at every key
//   - a search re-read every note's HTML at every letter
//   - the write queue's mirror was written twice per save
//   - the pattern drift searched the page 20 times a second, patterns or not
//   - every pause in typing sent the whole note again, on mobile data too
import { test, expect, type Page } from '@playwright/test';
import { FakeDrive, openWithDrive } from './fakeDrive';

test.beforeEach(async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  await page.route('**://accounts.google.com/**', (r) => r.abort());
  await page.goto('/?local');
  await page.evaluate(() => localStorage.clear());
});

async function open(page: Page) {
  await page.reload();
  await expect(page.getByTestId('open-settings')).toBeVisible();
}

async function newNote(page: Page, title: string, text: string) {
  await page.getByTestId('new-note').click();
  await expect(page.getByTestId('note-pane')).toBeVisible();
  if (title) await page.getByTestId('title-input').fill(title);
  const pm = page.locator('.ProseMirror');
  await pm.click();
  if (text) await pm.pressSequentially(text);
  return pm;
}

test('a plain copy of a note is a new object holding the very same strings', async ({ page }) => {
  await open(page);
  const got = await page.evaluate(async () => {
    const { plain } = (await import(/* @vite-ignore */ '/src/lib/plain.ts' as string)) as { plain: <T>(v: T) => T };
    const note = {
      id: 'a',
      contentHtml: '<p>' + 'x'.repeat(1000) + '</p>',
      win: null,
      pinned: false,
      remindAt: undefined,
      fieldAt: { title: 3, contentHtml: 5 },
      appliedShares: ['s1', 's2'],
    };
    const copy = plain(note);
    copy.fieldAt.title = 99;
    copy.appliedShares.push('s3');
    return {
      same: JSON.stringify(plain(note)) === JSON.stringify(note),
      apart: copy !== note && copy.fieldAt !== note.fieldAt && copy.appliedShares !== note.appliedShares,
      untouched: note.fieldAt.title === 3 && note.appliedShares.length === 2,
      keys: Object.keys(plain(note)).join(),
    };
  });
  expect(got).toEqual({ same: true, apart: true, untouched: true, keys: 'id,contentHtml,win,pinned,remindAt,fieldAt,appliedShares' });
});

test('typing in a note does not measure the list again at every key', async ({ page }) => {
  // Count the reads that force a layout of the list's rows.
  await page.addInitScript(() => {
    const w = window as unknown as { __rowReads: number };
    w.__rowReads = 0;
    const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!;
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset?.testid === 'note-item') w.__rowReads += 1;
        return d.get!.call(this);
      },
    });
  });
  await open(page);
  await newNote(page, 'One', 'first');
  const pm = await newNote(page, '', 'second');
  await expect(page.getByTestId('note-item')).toHaveCount(2);
  await page.waitForTimeout(600);
  const before = await page.evaluate(() => (window as unknown as { __rowReads: number }).__rowReads);
  expect(before).toBeGreaterThan(0); // the rows were measured as they appeared
  await pm.pressSequentially(' and twenty more keys.');
  // The untitled note's row follows the typing...
  await expect(page.getByTestId('note-title').first()).toHaveText('second and twenty more keys.');
  await page.waitForTimeout(600);
  // ...and no row was measured for it.
  expect(await page.evaluate(() => (window as unknown as { __rowReads: number }).__rowReads)).toBe(before);
  // A row more is a reason to measure.
  await page.getByTestId('new-note').click();
  await expect(page.getByTestId('note-item')).toHaveCount(3);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __rowReads: number }).__rowReads)).toBeGreaterThan(before);
});

test('a search follows the text as it changes: what was typed is found, what was removed is not', async ({ page }) => {
  await open(page);
  await newNote(page, 'Shopping', 'apples and pears');
  const pm = await newNote(page, '', 'call the plumber');
  await page.getByTestId('search-toggle').click();
  await page.getByTestId('search-input').fill('plumber');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('note-title')).toHaveText('call the plumber');
  // The same search again (the text is remembered between them)...
  await page.getByTestId('search-input').fill('plumbe');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await page.getByTestId('search-toggle').click();
  // ...and after the note is rewritten, the old word is gone, the new one found.
  await pm.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('call the electrician');
  await expect(page.getByTestId('note-title').first()).toHaveText('call the electrician');
  await page.getByTestId('search-toggle').click();
  await page.getByTestId('search-input').fill('plumber');
  await expect(page.getByTestId('note-item')).toHaveCount(0);
  await page.getByTestId('search-input').fill('electrician');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await page.getByTestId('search-input').fill('pears');
  await expect(page.getByTestId('note-title')).toHaveText('Shopping');
});

test("the write queue's copy on the device is written once for a save, and gone when it has landed", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __mirror: string[] };
    w.__mirror = [];
    const set = Storage.prototype.setItem;
    const remove = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k === 'notezzz:outbox') w.__mirror.push('set');
      return set.call(this, k, v);
    };
    Storage.prototype.removeItem = function (k: string) {
      if (k === 'notezzz:outbox') w.__mirror.push('remove');
      return remove.call(this, k);
    };
  });
  await open(page);
  const pm = await newNote(page, '', '');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('notezzz:outbox'))).toBeNull();
  await page.evaluate(() => ((window as unknown as { __mirror: string[] }).__mirror.length = 0));
  await pm.pressSequentially('one save');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __mirror: string[] }).__mirror.join())).toContain('remove');
  await page.waitForTimeout(700);
  // Written as the save was queued, removed as it landed: not written
  // again in between (it was, the whole note each time).
  expect(await page.evaluate(() => (window as unknown as { __mirror: string[] }).__mirror)).toEqual(['set', 'remove']);
  expect(await page.evaluate(() => localStorage.getItem('notezzz:outbox'))).toBeNull();
});

test('patterns drift a pixel at a time, and nothing searches the page for them when there are none', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __patLooks: number };
    w.__patLooks = 0;
    const q = Document.prototype.querySelectorAll;
    Document.prototype.querySelectorAll = function (this: Document, sel: string) {
      if (typeof sel === 'string' && sel.includes('.nz-pat-checker')) w.__patLooks += 1;
      return q.call(this, sel);
    } as typeof q;
  });
  await open(page);
  await newNote(page, 'Plain', 'no pattern here');
  await page.waitForTimeout(300);
  const looks = () => page.evaluate(() => (window as unknown as { __patLooks: number }).__patLooks);
  const from = await looks();
  await page.waitForTimeout(2500);
  // Once a second or so (it was 20 times a second).
  expect((await looks()) - from).toBeLessThanOrEqual(4);

  // A pattern on screen moves, step by step.
  await page.getByTestId('note-more').click();
  await page.getByTestId('menu-color').click();
  await page.locator('[data-testid="palette-chip"][data-palette="pattern:stripes"]').click();
  const topbar = page.getByTestId('note-pane').locator('.topbar');
  await expect(topbar).toHaveClass(/nz-pat-stripes/);
  const step = () => topbar.evaluate((el) => (el as HTMLElement).style.getPropertyValue('--pat-step'));
  await expect.poll(step, { timeout: 3000 }).not.toBe('');
  const seen = new Set<string>();
  for (let i = 0; i < 12; i++) {
    seen.add(await step());
    await page.waitForTimeout(100);
  }
  // Stripes move a pixel every 160 ms: 1.2 s is seven steps, give or take.
  expect(seen.size).toBeGreaterThanOrEqual(5);
  // Each is a whole pixel within the tile.
  for (const s of seen) expect(Number(s)).toBeGreaterThanOrEqual(0), expect(Number(s)).toBeLessThan(10), expect(Number.isInteger(Number(s))).toBe(true);
});

test("the app's own typeface loads (it is a WOFF2 file now)", async ({ page }) => {
  await open(page);
  await newNote(page, 'Typeface', 'some text');
  const loaded = await page.evaluate(async () => {
    await document.fonts.load("16px 'Sofia Sans Condensed'");
    await document.fonts.load("italic 16px 'Sofia Sans Condensed'");
    const faces = [...document.fonts].filter((f) => f.family.replace(/['"]/g, '') === 'Sofia Sans Condensed');
    return faces.map((f) => `${f.style} ${f.status}`).sort();
  });
  expect(loaded).toEqual(['italic loaded', 'normal loaded']);
});

// ---- a note with pictures, on mobile data ----------------------------------
// Every send is the whole note. On a connection known to be metered, a big
// note waits 2.5 s for the typing to stop (0.4 s anywhere else, and for any
// other note); leaving the note sends it at once.
test.describe('a big note on a metered connection', () => {
  const picture = `<img src="data:image/png;base64,${'A'.repeat(200_000)}">`;
  const note = (id: string, title: string, html: string, at: number) => ({
    id,
    title,
    contentHtml: html,
    paletteId: 'paper',
    fontSize: 18,
    pinned: false,
    opacity: 1,
    win: null,
    createdAt: at,
    updatedAt: at,
  });
  const account = () => {
    const drive = new FakeDrive();
    drive.putNote(note('big', 'With a picture', `<p>caption</p>${picture}`, 1));
    drive.putNote(note('small', 'Words only', '<p>words</p>', 2));
    return drive;
  };
  const cellular = (page: Page) =>
    page.addInitScript(() => {
      Object.defineProperty(navigator, 'connection', { value: { type: 'cellular' }, configurable: true });
    });
  const stored = (drive: FakeDrive, id: string) => String(drive.noteBody(id)?.contentHtml ?? '');
  async function typeIn(page: Page, title: string, text: string) {
    await page.getByTestId('note-item').filter({ hasText: title }).getByTestId('note-pick').click();
    const pm = page.locator('.ProseMirror');
    await expect(pm).toContainText(title === 'With a picture' ? 'caption' : 'words');
    await pm.click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.type(text);
  }

  test('it waits for the typing to stop; a small note does not', async ({ page }) => {
    const drive = account();
    await cellular(page);
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);

    await typeIn(page, 'With a picture', 'first ');
    await page.waitForTimeout(1400);
    expect(stored(drive, 'big')).not.toContain('first'); // anywhere else it would be there by now
    await expect.poll(() => stored(drive, 'big'), { timeout: 5000 }).toContain('first');
    expect(stored(drive, 'big')).toContain('AAAA'); // and whole

    // Words only: sent as fast as ever.
    const began = Date.now();
    await typeIn(page, 'Words only', 'quick ');
    await expect.poll(() => stored(drive, 'small'), { timeout: 2000 }).toContain('quick');
    expect(Date.now() - began).toBeLessThan(2000);

    // Said once in Diagnostics, so a phone can show that it knows its connection.
    await page.getByTestId('open-settings').click();
    await expect(page.locator('pre.diag')).toContainText(/SAVE a note over 150 KB waits 2\.5s for typing to stop: metered connection/);
  });

  test('leaving the note sends it at once', async ({ page }) => {
    const drive = account();
    await cellular(page);
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    await typeIn(page, 'With a picture', 'then gone ');
    const left = Date.now();
    await page.getByTestId('note-item').filter({ hasText: 'Words only' }).getByTestId('note-pick').click();
    await expect.poll(() => stored(drive, 'big'), { timeout: 2000 }).toContain('then gone');
    expect(Date.now() - left).toBeLessThan(2000);
  });

  test('on any other connection it is sent as fast as a small one', async ({ page }) => {
    const drive = account();
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    const began = Date.now();
    await typeIn(page, 'With a picture', 'at once ');
    await expect.poll(() => stored(drive, 'big'), { timeout: 2000 }).toContain('at once');
    expect(Date.now() - began).toBeLessThan(2000);
  });
});

test("the PC's daily backup takes every note under a safe name, and the settings", async ({ page }) => {
  await open(page);
  const files = await page.evaluate(async () => {
    const { backupFiles } = (await import(/* @vite-ignore */ '/src/lib/backup.ts' as string)) as {
      backupFiles: (notes: unknown[], settings: unknown) => [string, string][];
    };
    return backupFiles(
      [
        { id: 'abc123', title: 'One', contentHtml: '<p>one</p>' },
        { id: 'keep-9_x', title: 'Two', contentHtml: '<p>two</p>' },
        { id: '../../evil', title: 'Three', contentHtml: '' },
        { id: '///', title: 'No name left', contentHtml: '' },
      ],
      { appTheme: 'dark' }
    );
  });
  expect(files.map(([name]) => name)).toEqual(['abc123.json', 'keep-9_x.json', 'evil.json', 'settings.json']);
  expect(JSON.parse(files[0][1])).toEqual({ id: 'abc123', title: 'One', contentHtml: '<p>one</p>' });
  expect(JSON.parse(files[3][1])).toEqual({ appTheme: 'dark' });
});
