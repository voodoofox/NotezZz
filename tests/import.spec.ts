import { test, expect, type Page } from '@playwright/test';
import { makeZip, TINY_PNG } from './zipFixture';
import { FakeDrive, openWithDrive, type Line } from './fakeDrive';

// "Import notes" (Settings): the files other apps hand out, read in the
// browser and turned into notes. Local mode, like the rest of the suite.
test.beforeEach(async ({ page }) => {
  await page.route('**://accounts.google.com/**', (r) => r.abort());
  await page.goto('/?local');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('open-settings')).toBeVisible();
});

const usec = (iso: string) => Date.parse(iso) * 1000;
const ZIP = 'application/zip';

interface Stored {
  id: string;
  title: string;
  contentHtml: string;
  paletteId: string;
  fontSize: number;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  folder?: string;
  remindAt?: number;
}

/** The notes as they are stored, by title. */
async function stored(page: Page): Promise<Record<string, Stored>> {
  const all = await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith('notezzz:note:'))
      .map((k) => JSON.parse(localStorage.getItem(k)!))
  );
  return Object.fromEntries(all.map((n: Stored) => [n.title, n]));
}

/** The folders as they are stored: name → id. */
async function folders(page: Page): Promise<Record<string, string>> {
  const list = await page.evaluate(() => JSON.parse(localStorage.getItem('notezzz:settings') ?? '{}').folders ?? []);
  return Object.fromEntries(list.filter((f: { gone?: boolean }) => !f.gone).map((f: { id: string; name: string }) => [f.name, f.id]));
}

async function pick(page: Page, ...files: { name: string; mimeType: string; buffer: Buffer }[]) {
  if (!(await page.getByTestId('import-section').isVisible())) await page.getByTestId('open-settings').click();
  await page.getByTestId('import-file').setInputFiles(files);
}

/** A Keep download as Takeout writes it: a JSON and an HTML per note, the
 *  pictures beside them, a list of labels, and Takeout's own index page. */
function keepTakeout(): Buffer {
  const note = (o: object) =>
    JSON.stringify({ color: 'DEFAULT', isTrashed: false, isPinned: false, isArchived: false, ...o });
  return makeZip([
    { name: 'Takeout/archive_browser.html', data: '<html></html>' },
    { name: 'Takeout/Keep/Labels.txt', data: 'Recipes\nShopping\nHome\n' },
    {
      name: 'Takeout/Keep/Pancakes.json',
      data: note({
        title: 'Pancakes',
        textContent: 'Two eggs\nA cup of flour\n\nhttps://example.com/pancakes',
        color: 'YELLOW',
        isPinned: true,
        labels: [{ name: 'Recipes' }],
        createdTimestampUsec: usec('2021-03-01T10:00:00Z'),
        userEditedTimestampUsec: usec('2021-03-02T10:00:00Z'),
      }),
    },
    { name: 'Takeout/Keep/Pancakes.html', data: '<html><body>Pancakes</body></html>' },
    {
      name: 'Takeout/Keep/Weekend shop.json',
      data: note({
        title: 'Weekend shop',
        listContent: [
          { text: 'Milk', isChecked: false },
          { text: 'Eggs <dozen>', isChecked: true },
        ],
        labels: [{ name: 'Shopping' }, { name: 'Recipes' }],
        createdTimestampUsec: usec('2022-01-05T08:00:00Z'),
        userEditedTimestampUsec: usec('2022-01-06T08:00:00Z'),
      }),
    },
    {
      name: 'Takeout/Keep/Old plans.json',
      data: note({
        title: 'Old plans',
        textContent: 'Paint the fence',
        isArchived: true,
        labels: [{ name: 'Home' }],
        createdTimestampUsec: usec('2019-06-01T08:00:00Z'),
        userEditedTimestampUsec: usec('2019-06-01T09:00:00Z'),
      }),
    },
    {
      name: 'Takeout/Keep/Binned.json',
      data: note({
        title: 'Binned',
        textContent: 'gone',
        isTrashed: true,
        createdTimestampUsec: usec('2020-01-01T08:00:00Z'),
        userEditedTimestampUsec: usec('2020-01-01T08:00:00Z'),
      }),
    },
    {
      name: 'Takeout/Keep/Holiday.json',
      data: note({
        title: 'Holiday',
        textContent: 'The beach',
        color: 'BLUE',
        // Keep says .jpeg here and writes .jpg on disk.
        attachments: [
          { filePath: 'photo1.jpeg', mimetype: 'image/jpeg' },
          { filePath: 'memo.3gp', mimetype: 'audio/3gp' },
        ],
        annotations: [{ url: 'https://example.com/hotel', title: 'The hotel', source: 'WEBLINK' }],
        createdTimestampUsec: usec('2023-07-01T08:00:00Z'),
        userEditedTimestampUsec: usec('2023-07-02T08:00:00Z'),
      }),
    },
    { name: 'Takeout/Keep/photo1.jpg', data: TINY_PNG },
    { name: 'Takeout/Keep/memo.3gp', data: 'not really audio' },
    {
      name: 'Takeout/Keep/Rich.json',
      data: note({
        title: 'Rich',
        textContent: 'Big news\nvery bold',
        textContentHtml:
          '<h1 dir="ltr"><span style="font-weight:400">Big news</span></h1>' +
          '<p dir="ltr" style="margin:0"><span style="font-weight:700;color:#000" onclick="x()">very bold</span></p>' +
          '<script>alert(1)</script>',
        createdTimestampUsec: usec('2024-02-01T08:00:00Z'),
        userEditedTimestampUsec: usec('2024-02-02T08:00:00Z'),
      }),
    },
  ]);
}

const takeout = () => ({ name: 'takeout-20240517T093000Z-001.zip', mimeType: ZIP, buffer: keepTakeout() });

test('a Google Keep download: what is in it is shown first, then it comes in sorted', async ({ page }) => {
  await pick(page, takeout());
  const summary = page.getByTestId('import-summary');
  await expect(summary).toContainText('Google Keep: 5 notes to add');
  // The archived note's label is no folder: archived notes sit in the archive.
  await expect(summary).toContainText('Sorted into 2 folders: Recipes, Shopping');
  await expect(summary).toContainText('1 archived note: into the archive here too');
  await expect(summary).toContainText('1 note in the bin there: left out');
  // Nothing is added until asked.
  expect(Object.keys(await stored(page))).not.toContain('Pancakes');

  await page.getByTestId('import-run').click();
  const result = page.getByTestId('import-result');
  await expect(result).toContainText('Added 5 notes.');
  await expect(result).toContainText('1 recording or other attachment left behind');

  await expect.poll(async () => Object.keys(await stored(page))).toContain('Rich');
  const notes = await stored(page);
  const dirs = await folders(page);
  expect(Object.keys(dirs).sort()).toEqual(['Recipes', 'Shopping']);
  expect(notes['Binned']).toBeUndefined();

  // Text: a paragraph a line, the address a link; colour, label, dates.
  const pancakes = notes['Pancakes'];
  expect(pancakes.contentHtml).toBe(
    '<p>Two eggs</p><p>A cup of flour</p><p></p><p><a href="https://example.com/pancakes">https://example.com/pancakes</a></p>'
  );
  expect(pancakes.paletteId).toBe('sunflower');
  expect(pancakes.folder).toBe(dirs['Recipes']);
  expect(pancakes.createdAt).toBe(Date.parse('2021-03-01T10:00:00Z'));
  expect(pancakes.updatedAt).toBe(Date.parse('2021-03-02T10:00:00Z'));
  // Pinned in Keep is not pinned here: that would put it on the desktop.
  expect(pancakes.pinned).toBe(false);

  // A checklist stays one, ticks and all; the first of two labels is its folder.
  const shop = notes['Weekend shop'];
  expect(shop.contentHtml).toContain('<ul data-type="taskList">');
  expect(shop.contentHtml).toContain('<li data-checked="false" data-type="taskItem">');
  expect(shop.contentHtml).toContain('<li data-checked="true" data-type="taskItem">');
  expect(shop.contentHtml).toContain('<p>Eggs &lt;dozen&gt;</p>');
  expect(shop.folder).toBe(dirs['Shopping']);

  expect(notes['Old plans'].archived).toBe(true);
  expect(notes['Old plans'].folder).toBeUndefined();

  // The picture is in the note (found as .jpg though the note says .jpeg),
  // the link Keep kept beside it too; the recording is not.
  const holiday = notes['Holiday'];
  expect(holiday.paletteId).toBe('sky');
  expect(holiday.contentHtml).toContain('<p>The beach</p>');
  expect(holiday.contentHtml).toContain('<a href="https://example.com/hotel">The hotel</a>');
  expect(holiday.contentHtml).toMatch(/<img src="data:image\/[a-z]+;base64,[^"]+">/);
  expect(holiday.contentHtml).not.toContain('import:');

  // Formatting comes along, rebuilt: none of the file's own markup does.
  expect(notes['Rich'].contentHtml).toBe('<h1>Big news</h1><p><strong>very bold</strong></p>');

  // On screen: the newest on top, the folders in the list, the archive apart.
  await page.getByTestId('import-done').click();
  await page.getByTestId('settings-close').click();
  await expect(page.getByTestId('folder-title').filter({ hasText: 'Recipes' })).toBeVisible();
  await expect(page.getByTestId('folder-title').filter({ hasText: 'Shopping' })).toBeVisible();
  const titles = await page.getByTestId('note-title').allTextContents();
  expect(titles.indexOf('Rich')).toBeGreaterThanOrEqual(0);
  expect(titles.indexOf('Rich')).toBeLessThan(titles.indexOf('Holiday'));
  expect(titles).not.toContain('Old plans');
  // The checklist opens as a checklist.
  await page.getByTestId('folder-title').filter({ hasText: 'Shopping' }).click();
  await page.getByTestId('note-pick').filter({ hasText: 'Weekend shop' }).click();
  await expect(page.locator('.ProseMirror ul[data-type="taskList"] > li')).toHaveCount(2);
  await expect(page.locator('.ProseMirror ul[data-type="taskList"] > li').nth(1)).toHaveAttribute('data-checked', 'true');
});

test('the same download a second time adds nothing', async ({ page }) => {
  await pick(page, takeout());
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 5 notes.');
  await page.getByTestId('import-done').click();
  const before = Object.keys(await stored(page)).length;

  await pick(page, takeout());
  const summary = page.getByTestId('import-summary');
  await expect(summary).toContainText('Nothing new to add.');
  await expect(summary).toContainText('5 notes already here: left as they are');
  await expect(page.getByTestId('import-run')).toHaveCount(0);
  await page.getByTestId('import-cancel').click();
  await expect(summary).toHaveCount(0);
  expect(Object.keys(await stored(page)).length).toBe(before);
});

test('an import can be undone, and done again', async ({ page }) => {
  await pick(page, takeout());
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 5 notes.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('Rich');
  await page.getByTestId('import-undo').click();
  await expect(page.getByTestId('import-message')).toHaveText('Taken out again: 5 notes.');
  await expect(page.getByTestId('import-result')).toHaveCount(0);
  await expect
    .poll(async () => Object.keys(await stored(page)).filter((t) => ['Pancakes', 'Weekend shop', 'Old plans', 'Holiday', 'Rich'].includes(t)))
    .toEqual([]);
  expect(await folders(page)).toEqual({}); // the folders it made, too

  // Wanted after all: the same file brings them back.
  await pick(page, takeout());
  await expect(page.getByTestId('import-summary')).toContainText('Google Keep: 5 notes to add');
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 5 notes.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('Pancakes');
  expect(Object.keys(await folders(page)).sort()).toEqual(['Recipes', 'Shopping']);
});

test('folders and the archive are a choice', async ({ page }) => {
  await pick(page, takeout());
  const summary = page.getByTestId('import-summary');
  await page.getByTestId('import-folders').uncheck();
  await expect(summary).not.toContainText('Sorted into');
  await page.getByTestId('import-archived').uncheck();
  await expect(summary).toContainText('Google Keep: 4 notes to add');
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 4 notes.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('Rich');
  const notes = await stored(page);
  expect(notes['Old plans']).toBeUndefined();
  expect(notes['Pancakes'].folder).toBeUndefined();
  expect(await folders(page)).toEqual({});
});

test('a ZIP of Markdown and text files: directories are folders, Markdown is formatting', async ({ page }) => {
  const zip = makeZip([
    {
      name: 'Vault/Ideas/Trip.md',
      data: [
        '# Trip to Lisbon',
        '',
        'Pack **light**, _really_.',
        'Second line.',
        '',
        '- [ ] Passport',
        '- [x] Tickets',
        '  - seat 12A',
        '',
        '1. Fly',
        '2. Walk',
        '',
        '![map](img/map.png)',
        '',
        'See [the guide](https://example.com/guide) and [[Other note|that note]].',
        'Not a link: [bad](javascript:alert(1))',
        '',
      ].join('\n'),
    },
    { name: 'Vault/Ideas/img/map.png', data: TINY_PNG },
    { name: 'Vault/Inbox.txt', data: 'Buy stamps\r\nCall Ana <soon>\r\n' },
    { name: 'Vault/Work/2024/Plan.md', data: '---\ntitle: "Q3 plan"\ntags: [a, b]\n---\nShip it.\n' },
    { name: 'Vault/.obsidian/app.json', data: '{"theme":"dark"}' },
  ]);
  await pick(page, { name: 'vault.zip', mimeType: ZIP, buffer: zip });
  const summary = page.getByTestId('import-summary');
  await expect(summary).toContainText('Files: 3 notes to add');
  await expect(summary).toContainText('Sorted into 2 folders: Ideas, Work / 2024');
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 3 notes.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('Q3 plan');

  const notes = await stored(page);
  const dirs = await folders(page);
  const trip = notes['Trip to Lisbon'];
  expect(trip.folder).toBe(dirs['Ideas']);
  expect(trip.contentHtml).toContain('<p>Pack <strong>light</strong>, <em>really</em>.<br>Second line.</p>');
  expect(trip.contentHtml).toContain(
    '<ul data-type="taskList"><li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label><div><p>Passport</p></div></li>'
  );
  expect(trip.contentHtml).toContain('<div><p>Tickets</p><ul><li><p>seat 12A</p></li></ul></div>');
  expect(trip.contentHtml).toContain('<ol><li><p>Fly</p></li><li><p>Walk</p></li></ol>');
  expect(trip.contentHtml).toMatch(/<\/ol><img src="data:image\/[a-z]+;base64,[^"]+"><p>See/);
  expect(trip.contentHtml).toContain('<a href="https://example.com/guide">the guide</a> and that note.');
  expect(trip.contentHtml).not.toContain('javascript:');
  // The date is the file's own.
  expect(new Date(trip.updatedAt).getFullYear()).toBe(2024);

  expect(notes['Inbox'].contentHtml).toBe('<p>Buy stamps</p><p>Call Ana &lt;soon&gt;</p>');
  expect(notes['Inbox'].folder).toBeUndefined();
  expect(notes['Q3 plan'].contentHtml).toBe('<p>Ship it.</p>');
  expect(notes['Q3 plan'].folder).toBe(dirs['Work / 2024']);
});

test('loose files, several at once', async ({ page }) => {
  await pick(
    page,
    { name: 'Song ideas.md', mimeType: 'text/markdown', buffer: Buffer.from('Verse, then chorus\n') },
    { name: 'todo.txt', mimeType: 'text/plain', buffer: Buffer.from('water the plants') }
  );
  await expect(page.getByTestId('import-summary')).toContainText('Files: 2 notes to add');
  await expect(page.getByTestId('import-folders')).toHaveCount(0); // nothing to sort by
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 2 notes.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('todo');
  const notes = await stored(page);
  expect(notes['Song ideas'].contentHtml).toBe('<p>Verse, then chorus</p>');
  expect(notes['todo'].contentHtml).toBe('<p>water the plants</p>');
});

test("NotezZz's own export comes back as it was, less what belongs to a device", async ({ page }) => {
  const note = {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'From a backup',
    contentHtml: '<p>hello <span style="font-size: 1.5em">big</span></p>',
    paletteId: 'teal',
    fontSize: 20,
    pinned: true,
    opacity: 1,
    win: { x: 10, y: 10, w: 300, h: 300 },
    createdAt: Date.parse('2025-01-01T00:00:00Z'),
    updatedAt: Date.parse('2025-01-02T00:00:00Z'),
    folder: 'f1',
    remindAt: Date.parse('2025-01-03T00:00:00Z'),
  };
  const zip = makeZip([
    { name: 'notes/aaaaaaaaaaaaaaaaaaaaaaaa.json', data: JSON.stringify(note), stored: true },
    { name: 'notes/bbbbbbbbbbbbbbbbbbbbbbbb.json', data: JSON.stringify({ ...note, id: 'bbbbbbbbbbbbbbbbbbbbbbbb', title: 'Deleted', deleted: true }), stored: true },
    { name: 'markdown/From a backup.md', data: '# From a backup\n\nhello big\n', stored: true },
    { name: 'settings.json', data: JSON.stringify({ defaultPaletteId: 'paper', folders: [{ id: 'f1', name: 'Projects' }] }), stored: true },
  ]);
  await pick(page, { name: 'notezzz-export-2025-01-04.zip', mimeType: ZIP, buffer: zip });
  // One note: the Markdown copy of it in the export is not a second one.
  await expect(page.getByTestId('import-summary')).toContainText('NotezZz: 1 note to add');
  await expect(page.getByTestId('import-summary')).toContainText('Sorted into 1 folder: Projects');
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 1 note.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('From a backup');
  const back = (await stored(page))['From a backup'];
  expect(back.id).toBe(note.id);
  expect(back.contentHtml).toBe(note.contentHtml);
  expect(back.paletteId).toBe('teal');
  expect(back.fontSize).toBe(20);
  expect(back.createdAt).toBe(note.createdAt);
  expect(back.folder).toBe((await folders(page))['Projects']);
  expect(back.pinned).toBe(false);
  expect(back.remindAt).toBeUndefined();
});

test('a Simplenote export: the first line is the title, the first tag the folder', async ({ page }) => {
  const zip = makeZip([
    {
      name: 'source/notes.json',
      data: JSON.stringify({
        activeNotes: [
          {
            id: 's1',
            content: 'Books to read\r\n\r\nDune\r\nEmma',
            creationDate: '2020-01-01T00:00:00.000Z',
            lastModified: '2020-02-01T00:00:00.000Z',
            tags: ['reading', 'later'],
          },
        ],
        trashedNotes: [{ id: 's2', content: 'old thing', creationDate: '2019-01-01T00:00:00.000Z', lastModified: '2019-01-01T00:00:00.000Z' }],
      }),
    },
    { name: 'Books to read.txt', data: 'Books to read\r\n\r\nDune\r\nEmma' },
  ]);
  await pick(page, { name: 'notes.zip', mimeType: ZIP, buffer: zip });
  const summary = page.getByTestId('import-summary');
  await expect(summary).toContainText('Simplenote: 1 note to add');
  await expect(summary).toContainText('1 note in the bin there: left out');
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-result')).toContainText('Added 1 note.');
  await expect.poll(async () => Object.keys(await stored(page))).toContain('Books to read');
  const note = (await stored(page))['Books to read'];
  expect(note.contentHtml).toBe('<p>Dune</p><p>Emma</p>');
  expect(note.updatedAt).toBe(Date.parse('2020-02-01T00:00:00.000Z'));
  expect(note.folder).toBe((await folders(page))['reading']);
});

test('files with no notes in them say so, and add nothing', async ({ page }) => {
  await pick(page, { name: 'photos.zip', mimeType: ZIP, buffer: makeZip([{ name: 'a/b.pdf', data: 'pdf' }]) });
  await expect(page.getByTestId('import-summary')).toContainText('No notes found in that file.');
  await expect(page.getByTestId('import-run')).toHaveCount(0);
  await page.getByTestId('import-cancel').click();
  // Not a ZIP at all, whatever its name says.
  await pick(page, { name: 'broken.zip', mimeType: ZIP, buffer: Buffer.from('this is not a zip file') });
  await expect(page.getByTestId('import-summary')).toContainText('No notes found in that file.');
});

test.describe('with Google Drive', () => {
  const own = {
    id: 'n1',
    title: 'Already there',
    contentHtml: '<p>mine</p>',
    paletteId: 'paper',
    fontSize: 18,
    pinned: false,
    opacity: 1,
    win: null,
    createdAt: 1,
    updatedAt: 1,
  };
  /** The titles of the notes Drive holds. */
  const onDrive = (drive: FakeDrive) =>
    [...drive.files.values()]
      .filter((f) => f.parents.includes(drive.notesFolder) && !f.trashed)
      .map((f) => JSON.parse(f.body).title as string)
      .sort();

  test('imported notes and their folders reach Drive, a file each', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(own); // not an empty account: no welcome notes
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await pick(page, takeout());
    await page.getByTestId('import-run').click();
    await expect(page.getByTestId('import-result')).toContainText('Added 5 notes.');
    await expect.poll(() => onDrive(drive)).toEqual(['Already there', 'Holiday', 'Old plans', 'Pancakes', 'Rich', 'Weekend shop']);
    const settings = [...drive.files.values()].find((f) => f.name === 'settings.json');
    await expect
      .poll(() => (JSON.parse(settings?.body || '{}').folders ?? []).map((f: { name: string }) => f.name).sort())
      .toEqual(['Recipes', 'Shopping']);
    // And nothing is left waiting to be sent.
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
  });

  test('the connection gone part of the way: it stops, says so, and the same file carries on', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(own);
    const line: Line = { offline: false };
    await openWithDrive(page, drive, line);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await pick(page, takeout());
    await expect(page.getByTestId('import-summary')).toContainText('5 notes to add');
    line.offline = true;
    await page.getByTestId('import-run').click();
    const result = page.getByTestId('import-result');
    // The first few were written and wait for the connection; the rest were not started.
    await expect(result).toContainText('Added 4 of 5.');
    await expect(result).toContainText('The connection dropped part of the way');
    expect(onDrive(drive)).toEqual(['Already there']);
    await page.getByTestId('import-done').click();

    line.offline = false;
    await pick(page, takeout());
    await expect(page.getByTestId('import-summary')).toContainText('1 note to add');
    await expect(page.getByTestId('import-summary')).toContainText('4 notes already here');
    await page.getByTestId('import-run').click();
    await expect(page.getByTestId('import-result')).toContainText('Added 1 note.');
    // The four that waited go out too, once the app tries again.
    await page.getByTestId('import-done').click();
    await page.getByTestId('settings-close').click();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect
      .poll(() => onDrive(drive), { timeout: 30_000 })
      .toEqual(['Already there', 'Holiday', 'Old plans', 'Pancakes', 'Rich', 'Weekend shop']);
  });
});
