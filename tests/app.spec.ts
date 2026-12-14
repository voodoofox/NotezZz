import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { FakeDrive, openWithDrive } from './fakeDrive';

// Start each test on a clean slate: local mode + empty storage.
test.beforeEach(async ({ page }) => {
  page.on('dialog', (d) => d.accept()); // auto-accept the delete confirm()
  // Keep the suite offline: tests that hit '/' (no ?local) would otherwise
  // pull the real Google Identity Services script. Nothing here needs it --
  // ?local never signs in, and the one test that exercises GIS stubs
  // window.google itself, which makes the loader skip the script tag.
  await page.route('**://accounts.google.com/**', (r) => r.abort());
  await page.goto('/?local');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('open-settings')).toBeVisible(); // app mounted
});

/** Create a note and return the ProseMirror editor locator. */
async function createNote(page: Page) {
  await page.getByTestId('new-note').click();
  await expect(page.getByTestId('note-pane')).toBeVisible();
  return page.locator('.ProseMirror');
}

/** Open an entry of the note's ⋯ menu (the same on every screen). */
async function menu(page: Page, item: 'color' | 'size' | 'opacity' | 'remind' | 'archive' | 'delete') {
  await page.getByTestId('note-more').click();
  await page.getByTestId(`menu-${item}`).click();
}

/** Delete the open note the way the app offers it: archive it, open it
 *  from the archive, delete it forever there. */
async function archiveAndDelete(page: Page) {
  await menu(page, 'archive');
  await page.getByTestId('archive-toggle').click();
  await page.getByTestId('note-pick').first().click();
  await menu(page, 'delete');
}

async function typeInEditor(page: Page, text: string) {
  const pm = page.locator('.ProseMirror');
  await pm.click();
  await pm.pressSequentially(text);
}

/**
 * Run a sync and wait for it to land. The app has no sync button any more
 * (it syncs by itself); the dev build exposes store.syncNow for tests, and
 * awaiting it is a deterministic "the refresh has landed" signal.
 */
async function syncAndSettle(page: Page) {
  await page.evaluate(() => (window as unknown as { __nzSyncNow: () => Promise<void> }).__nzSyncNow());
}

test('starts with an empty state', async ({ page }) => {
  await expect(page.getByTestId('empty-state')).toBeVisible();
  await expect(page.getByTestId('pane-empty')).toBeVisible();
  await expect(page.getByTestId('note-item')).toHaveCount(0);
});

test('creates a note and opens the editor', async ({ page }) => {
  await createNote(page);
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('pane-empty')).toBeHidden();
  await expect(page.locator('.ProseMirror')).toBeVisible();
});

test('typing a title updates the sidebar live (reactivity regression)', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Groceries');
  await expect(page.getByTestId('note-title')).toHaveText('Groceries');
});

test('typing in the editor is reflected and previewed in the sidebar', async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'buy milk');
  await expect(page.locator('.ProseMirror')).toContainText('buy milk');
  await expect(page.getByTestId('note-title')).toHaveText('buy milk');
});

test('bold formatting wraps the selection', async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'important');
  await page.locator('.ProseMirror').press('ControlOrMeta+a');
  await page.getByTestId('fmt-bold').click();
  await expect(page.locator('.ProseMirror strong')).toHaveText('important');
});

test('italic and underline apply', async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'styled');
  await page.locator('.ProseMirror').press('ControlOrMeta+a');
  await page.getByTestId('fmt-italic').click();
  await page.getByTestId('fmt-underline').click();
  await expect(page.locator('.ProseMirror em')).toHaveCount(1);
  await expect(page.locator('.ProseMirror u')).toHaveCount(1);
});

test('bullet list toggles', async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'item one');
  await page.getByTestId('fmt-bullet').click();
  await expect(page.locator('.ProseMirror ul li')).toHaveCount(1);
});

test('changing palette updates the note color live (the frozen-UI bug)', async ({ page }) => {
  await createNote(page);
  const pane = page.getByTestId('note-pane');
  await expect(pane).toHaveAttribute('data-palette', 'paper');
  await menu(page, 'color'); // open the color popover
  await page.locator('[data-testid="palette-chip"][data-palette="sky"]').click();
  await expect(pane).toHaveAttribute('data-palette', 'sky');
  // Sky bg (#C2D9F0) actually paints:
  await expect(pane).toHaveCSS('background-color', 'rgb(194, 217, 240)');
  // And the sidebar swatch recolors too:
  await expect(page.getByTestId('note-swatch')).toHaveCSS('background-color', 'rgb(194, 217, 240)');
});

test('image import inserts a picture into the note', async ({ page }) => {
  await createNote(page);
  // 1x1 red PNG.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  await page.getByTestId('image-input').setInputFiles({
    name: 'test.png',
    mimeType: 'image/png',
    buffer: png,
  });
  const img = page.locator('.ProseMirror img');
  await expect(img).toHaveCount(1);
  expect(await img.getAttribute('src')).toContain('data:image/webp'); // smaller than PNG, keeps transparency
});

test('custom color sliders recolor the note', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.getByTestId('custom-hue').fill('200');
  await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', /custom:#/);
});

test('voice memo: record inserts a playable audio track', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('fmt-record').click();
  await expect(page.getByTestId('fmt-record')).toHaveClass(/recording/);
  await page.waitForTimeout(1500); // not a UI wait: actually records 1.5s of (fake) audio
  await page.getByTestId('fmt-record').click();
  // The custom player replaces the browser widget; the <audio> lives in the
  // saved HTML rather than the DOM.
  const player = page.locator('.ProseMirror .nz-audio');
  await expect(player).toHaveCount(1);
  await expect(player.locator('.nz-audio-play')).toBeVisible();
  await expect(player.locator('.nz-audio-track')).toBeVisible();
  // Persists across reload like all note content.
  await page.goto('/?local');
  await expect(page.locator('.ProseMirror .nz-audio')).toHaveCount(1);
});

test('share intake: "pin it to my desktop" creates a pinned note', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'send this to the big screen'));
  await page.reload();
  await expect(page.getByTestId('share-overlay')).toBeVisible();
  await page.getByTestId('share-pin').check();
  await page.getByTestId('share-new').click();
  await expect(page.getByTestId('note-pin')).toHaveClass(/on/);
  await expect(page.locator('.ProseMirror')).toContainText('send this to the big screen');
});

test('share intake: search filters append targets', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Groceries');
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Work plan');
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'find me a home'));
  await page.reload();
  await expect(page.getByTestId('share-append-item')).toHaveCount(2);
  await page.getByTestId('share-search').fill('work');
  await expect(page.getByTestId('share-append-item')).toHaveCount(1);
  await expect(page.getByTestId('share-append-item')).toContainText('Work plan');
  await page.getByTestId('share-cancel').click();
});

test('search filters the note list live', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Groceries');
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Work plan');
  await expect(page.getByTestId('note-item')).toHaveCount(2);

  await page.getByTestId('search-toggle').click();
  await page.getByTestId('search-input').fill('groc');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('note-title')).toHaveText('Groceries');

  // Toggling search off restores the full list.
  await page.getByTestId('search-toggle').click();
  await expect(page.getByTestId('note-item')).toHaveCount(2);
});

test('base font-size slider (in tools popover) updates its readout', async ({ page }) => {
  await createNote(page);
  await menu(page, 'size');
  // A new note starts at 22, on a slider that stands upright.
  await expect(page.getByTestId('size-value')).toHaveText('22');
  const box = (await page.getByTestId('size-slider').boundingBox())!;
  expect(box.height).toBeGreaterThan(box.width * 3);
  await page.getByTestId('size-slider').fill('28');
  await expect(page.getByTestId('size-value')).toHaveText('28');
  await page.getByTestId('note-more').click();
  await expect(page.getByTestId('menu-size')).toContainText('28');
});

test('an account still on the old default text size moves to 22, once', async ({ page }) => {
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.includes('settings')) ?? 'notezzz:settings';
    const cur = JSON.parse(localStorage.getItem(key) ?? '{}');
    localStorage.setItem(key, JSON.stringify({ ...cur, defaultFontSize: 18, settingsVersion: 1 }));
  });
  await page.reload();
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('set-fontsize')).toHaveValue('22');
  // A size someone picked themselves is left alone.
  await page.getByTestId('set-fontsize').fill('30');
  await page.getByTestId('set-fontsize').press('Tab');
  await page.reload();
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('set-fontsize')).toHaveValue('30');
});

test('delete is only offered in the archive', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('note-more').click();
  await expect(page.getByTestId('menu-archive')).toBeVisible();
  await expect(page.getByTestId('menu-delete')).toHaveCount(0);
  await page.getByTestId('menu-archive').click();
  await page.getByTestId('archive-toggle').click();
  await page.getByTestId('note-pick').first().click();
  await page.getByTestId('note-more').click();
  await expect(page.getByTestId('menu-delete')).toHaveText('Delete forever');
});

test('the desktop header is the phone header: title, pin, ⋯', async ({ page }) => {
  await createNote(page);
  for (const gone of ['note-color', 'tools-toggle', 'note-archive', 'note-delete', 'note-remind']) {
    await expect(page.getByTestId(gone)).toHaveCount(0);
  }
  const more = (await page.getByTestId('note-more').boundingBox())!;
  await page.getByTestId('note-more').click();
  const box = (await page.getByTestId('note-menu').boundingBox())!;
  expect(Math.round(box.x + box.width)).toBe(Math.round(more.x + more.width));
  // It clears the bar by the same distance the button keeps from the bar's top.
  const bar = (await page.locator('.topbar').boundingBox())!;
  expect(Math.abs(box.y - (bar.y + bar.height) - (more.y - bar.y))).toBeLessThan(1);
});

test('the formatting toolbar sits at the bottom of the note, on the desktop too', async ({ page }) => {
  await createNote(page);
  const bar = (await page.getByTestId('fmt-bold').boundingBox())!;
  const text = (await page.locator('.ProseMirror').boundingBox())!;
  expect(bar.y).toBeGreaterThan(text.y);
});

test('a pinned note on the desktop has its own transparency control', async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500); // per-note save debounce
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.goto(`/sticky?id=${id}`);
  await page.getByTestId('sticky-more').click(); // transparency lives in the sticky's ⋯, as on the note
  await page.getByTestId('sticky-opacity').click();
  const slider = page.getByTestId('sticky-opacity-slider');
  await expect(slider).toBeVisible();
  const b = (await slider.boundingBox())!;
  expect(b.height).toBeGreaterThan(b.width * 3); // upright
  await slider.fill('50');
  await page.waitForTimeout(600);
  const saved = await page.evaluate((k) => JSON.parse(localStorage.getItem(`notezzz:note:${k}`)!).opacity, id);
  expect(saved).toBe(0.5);
});

test('corners are concentric: a sticky hugs its corner buttons, the ⋯ menu its items', async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500);
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  const radius = (sel: string) =>
    page.locator(sel).first().evaluate((el) => parseFloat(getComputedStyle(el).borderBottomLeftRadius));
  for (const width of [300, 420]) {
    await page.setViewportSize({ width, height: 400 });
    await page.goto(`/sticky?id=${id}`);
    const card = (await page.locator('.sticky').boundingBox())!;
    const btn = (await page.getByTestId('fmt-bold').boundingBox())!;
    const side = btn.x - card.x;
    const bottom = card.y + card.height - (btn.y + btn.height);
    expect(Math.abs(side - bottom), `width ${width}`).toBeLessThan(1);
    expect(Math.abs((await radius('.sticky')) - ((await radius('[data-testid="fmt-bold"]')) + side))).toBeLessThan(1);
  }
  // The same rule for a balloon that holds buttons.
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto('/?local');
  await page.getByTestId('note-item').first().click();
  await page.getByTestId('note-more').click();
  const menu = (await page.getByTestId('note-menu').boundingBox())!;
  const item = (await page.getByTestId('menu-color').boundingBox())!;
  const inset = item.x - menu.x - 1; // inside the 1px border
  const outer = await radius('[data-testid="note-menu"]');
  const inner = await radius('[data-testid="menu-color"]');
  expect(Math.abs(outer - (inner + inset + 1))).toBeLessThan(1.5);
  // Balloons: a short, tight shadow (no blur over 8px).
  const shadow = await page.getByTestId('note-menu').evaluate((el) => getComputedStyle(el).boxShadow);
  const blurs = [...shadow.matchAll(/(-?\d+(?:\.\d+)?)px (-?\d+(?:\.\d+)?)px (\d+(?:\.\d+)?)px/g)].map((m) => +m[3]);
  expect(Math.max(...blurs)).toBeLessThanOrEqual(8);
});

test('buttons have no outline', async ({ page }) => {
  for (const id of ['search-toggle', 'open-settings', 'new-note']) {
    const w = await page.getByTestId(id).evaluate((el) => getComputedStyle(el).borderTopWidth);
    expect(w, id).toBe('0px');
  }
});

test('the note header buttons match the formatting toolbar', async ({ page }) => {
  await createNote(page);
  const top = page.getByTestId('pane-pin');
  const bottom = page.getByTestId('fmt-bold');
  const [t, b] = await Promise.all([top.boundingBox(), bottom.boundingBox()]);
  expect(Math.round(t!.height)).toBe(Math.round(b!.height));
  expect(Math.round(t!.width)).toBe(Math.round(t!.height)); // square, not a rectangle
  expect(Math.round(b!.width)).toBe(Math.round(b!.height));
  const look = (l: typeof top) => l.evaluate((el) => {
    const cs = getComputedStyle(el);
    return `${cs.opacity} ${cs.color}`;
  });
  expect(await look(top)).toBe(await look(bottom));
});

test('opacity control is desktop-only (hidden on web)', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('pane-pin').click();
  await menu(page, 'size');
  await expect(page.getByTestId('size-slider')).toBeVisible();
  await expect(page.getByTestId('opacity-slider')).toHaveCount(0);
  await page.getByTestId('note-more').click();
  await expect(page.getByTestId('menu-opacity')).toHaveCount(0);
});

test('share intake: shared text goes into a new note', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'shared hello\nline two'));
  await page.reload();
  await expect(page.getByTestId('share-overlay')).toBeVisible();
  await page.getByTestId('share-new').click();
  await expect(page.getByTestId('share-overlay')).toBeHidden();
  await expect(page.locator('.ProseMirror')).toContainText('shared hello');
  await expect(page.locator('.ProseMirror')).toContainText('line two');
});

test('share intake: append to an existing note', async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'original');
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'appended bit'));
  await page.reload();
  await expect(page.getByTestId('share-overlay')).toBeVisible();
  await page.getByTestId('share-append-item').first().click();
  await expect(page.locator('.ProseMirror')).toContainText('original');
  await expect(page.locator('.ProseMirror')).toContainText('appended bit');
});

test('drawing: a sketch becomes an image in the note', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('fmt-draw').click();
  const surface = page.getByTestId('draw-surface');
  await expect(surface).toBeVisible();

  // Draw a squiggle.
  const box = (await surface.boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 120);
  await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 200, { steps: 12 });
  await page.mouse.move(box.x + 320, box.y + 130, { steps: 12 });
  await page.mouse.up();

  await page.getByTestId('draw-done').click();
  await expect(surface).toBeHidden();
  const img = page.locator('.ProseMirror img');
  await expect(img).toHaveCount(1);
  expect(await img.getAttribute('src')).toContain('data:image/svg+xml');

  // The sketch survives a reload (persisted in contentHtml).
  await page.goto('/?local');
  await expect(page.locator('.ProseMirror img')).toHaveCount(1);
});

test('drawing: eraser removes a stroke', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('fmt-draw').click();
  const surface = page.getByTestId('draw-surface');
  const box = (await surface.boundingBox())!;

  // Draw a line…
  await page.mouse.move(box.x + 100, box.y + 150);
  await page.mouse.down();
  await page.mouse.move(box.x + 250, box.y + 150, { steps: 10 });
  await page.mouse.up();
  await expect(page.getByTestId('draw-done')).toBeEnabled();

  // …then erase through it.
  await page.getByTestId('tool-erase').click();
  await page.mouse.move(box.x + 170, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(box.x + 170, box.y + 200, { steps: 10 });
  await page.mouse.up();

  // No strokes left -> Done disables again.
  await expect(page.getByTestId('draw-done')).toBeDisabled();
  await page.getByTestId('draw-cancel').click();
});

test('drawing: cancel inserts nothing', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('fmt-draw').click();
  await page.getByTestId('draw-cancel').click();
  await expect(page.locator('.ProseMirror img')).toHaveCount(0);
});

test('pinning a note marks it active in the list', async ({ page }) => {
  await createNote(page);
  const pin = page.getByTestId('note-pin');
  await expect(pin).not.toHaveClass(/on/);
  await pin.click();
  await expect(pin).toHaveClass(/on/);
  await pin.click();
  await expect(pin).not.toHaveClass(/on/);
});

test('selecting a different note switches the editor content', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('First');
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Second');
  await expect(page.getByTestId('note-item')).toHaveCount(2);

  // Click the row titled "First" and confirm the editor pane shows it.
  await page.getByTestId('note-pick').filter({ hasText: 'First' }).click();
  await expect(page.getByTestId('title-input')).toHaveValue('First');
});

test('deleting a note removes it', async ({ page }) => {
  await createNote(page);
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await archiveAndDelete(page);
  await expect(page.getByTestId('note-item')).toHaveCount(0);
  await expect(page.getByTestId('empty-state')).toBeVisible();
});

test('settings shows the version/build stamp', async ({ page }) => {
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('app-version')).toContainText(/v\d+\.\d+\.\d+ · built \d{4}-/);
});

test('settings: switching theme updates the document', async ({ page }) => {
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-close')).toBeVisible();
  await page.getByTestId('set-theme').locator('[data-value="dark"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByTestId('settings-close').click();
});

test('settings: default palette applies to newly created notes', async ({ page }) => {
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-palette').selectOption('sky');
  await page.getByTestId('settings-close').click();
  await createNote(page);
  await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', 'sky');
});

test.describe('mobile layout', () => {
  test.use({ viewport: { width: 400, height: 800 } });

  test('stacked split: list and note both visible', async ({ page }) => {
    await page.getByTestId('new-note').click();
    // 40/60 split: list (with the new-note button) AND editor pane visible.
    await expect(page.getByTestId('note-pane')).toBeVisible();
    await expect(page.getByTestId('new-note')).toBeVisible();
    await expect(page.getByTestId('note-item')).toBeVisible();
    // List sits above the pane (stacked layout).
    const list = await page.getByTestId('note-item').boundingBox();
    const pane = await page.getByTestId('note-pane').boundingBox();
    expect(list!.y).toBeLessThan(pane!.y);
  });

  test('fullscreen expands the note and back restores the split', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('note-fullscreen').click();
    await expect(page.getByTestId('new-note')).toBeHidden(); // list gone
    await expect(page.getByTestId('note-pane')).toBeVisible();
    await page.getByTestId('exit-fullscreen').click();
    await expect(page.getByTestId('new-note')).toBeVisible(); // split back
  });

  test('the text size button brings up two steps; each sizes the selection a step', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await typeInEditor(page, 'size me');
    const pm = page.locator('.ProseMirror');
    await pm.press('ControlOrMeta+a');
    // Nothing comes up for a selection by itself any more.
    await expect(page.getByTestId('format-row')).toHaveCount(0);
    await page.getByTestId('fmt-size').click();
    const menu = page.getByTestId('size-menu');
    await expect(menu.locator('button')).toHaveCount(2);
    const up = menu.getByRole('button', { name: 'Larger text' });
    const down = menu.getByRole('button', { name: 'Smaller text' });
    /** The size the text carries, as it is rendered: em of the note's own. */
    const size = () =>
      page.evaluate(() => document.querySelector<HTMLElement>('.ProseMirror span[style*="font-size"]')?.style.fontSize ?? 'none');
    await up.click();
    expect(await size()).toBe('1.1111em'); // 20 of 18
    // It stays up for the next step, and the text keeps focus and selection.
    await up.click();
    expect(await size()).toBe('1.3333em'); // 24
    await expect(pm).toBeFocused();
    expect(await page.evaluate(() => getSelection()!.toString())).toBe('size me');
    // Back down to the note's own size: no size left on the text at all.
    await down.click();
    await down.click();
    expect(await size()).toBe('none');
    await down.click();
    expect(await size()).toBe('0.8889em'); // 16
    // The end of the list: nothing smaller to go to.
    await down.click();
    await down.click();
    expect(await size()).toBe('0.6667em'); // 12
    await expect(down).toBeDisabled();
    await expect(up).toBeEnabled();
    // A tap in the text puts it away.
    await pm.click();
    await expect(menu).toBeHidden();
  });

  test('a step moves each part of the selection from its own size', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await typeInEditor(page, 'small big');
    const pm = page.locator('.ProseMirror');
    await pm.press('Shift+ControlOrMeta+ArrowLeft');
    await page.getByTestId('fmt-size').click();
    const menu = page.getByTestId('size-menu');
    for (let i = 0; i < 3; i++) await menu.getByRole('button', { name: 'Larger text' }).click(); // 28
    await pm.press('ControlOrMeta+a');
    await menu.getByRole('button', { name: 'Smaller text' }).click();
    const sizes = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('.ProseMirror span[style*="font-size"]')].map(
          (e) => `${e.textContent!.trim()}: ${e.style.fontSize}`
        )
      );
    expect(await sizes()).toEqual(['small: 0.8889em', 'big: 1.3333em']); // 16 and 24
  });

  test('with nothing selected, a step is for what is typed next', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await typeInEditor(page, 'plain ');
    await page.getByTestId('fmt-size').click();
    await page.getByTestId('size-menu').getByRole('button', { name: 'Larger text' }).click();
    await page.locator('.ProseMirror').pressSequentially('larger');
    await expect(page.locator('.ProseMirror span[style*="font-size"]')).toHaveText('larger');
  });

  test('topbar buttons stay inside the pane (no overflow)', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('title-input').fill('A very long note title that would push buttons out');
    const pane = (await page.getByTestId('note-pane').boundingBox())!;
    const more = (await page.getByTestId('note-more').boundingBox())!;
    // The last button sits inside the pane, never clipped.
    expect(more.x + more.width).toBeLessThanOrEqual(pane.x + pane.width);
  });

  test('the title keeps its room: the other actions live in the ⋯ menu', async ({ page }) => {
    await page.getByTestId('new-note').click();
    const title = (await page.getByTestId('title-input').boundingBox())!;
    expect(title.width).toBeGreaterThan(200); // was ~40px with seven buttons
    await expect(page.getByTestId('note-color')).toHaveCount(0);
    await expect(page.getByTestId('note-archive')).toHaveCount(0);
    await page.getByTestId('note-more').click();
    const menu = page.getByTestId('note-menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('menu-delete')).toHaveCount(0); // not outside the archive
    // A panel opened from the menu replaces it.
    await page.getByTestId('menu-size').click();
    await expect(page.getByTestId('note-menu')).toHaveCount(0);
    await expect(page.getByTestId('size-value')).toHaveText('22');
    await page.getByTestId('size-slider').fill('30');
    await expect(page.getByTestId('size-value')).toHaveText('30');
    await page.getByTestId('note-more').click();
    await page.getByTestId('menu-color').click();
    await expect(page.getByTestId('note-menu')).toHaveCount(0);
    await expect(page.locator('.palmenu')).toBeVisible();
  });

  test('archiving in fullscreen returns to the split view', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('note-fullscreen').click();
    await page.getByTestId('note-more').click();
    await page.getByTestId('menu-archive').click();
    await expect(page.getByTestId('new-note')).toBeVisible();
    await expect(page.getByTestId('note-item')).toHaveCount(0);
  });

  test('delete forever, from the archive, through the menu', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('note-more').click();
    await page.getByTestId('menu-archive').click();
    await page.getByTestId('archive-toggle').click();
    await page.getByTestId('note-pick').first().click();
    await page.getByTestId('note-more').click();
    await page.getByTestId('menu-delete').click();
    await expect(page.getByTestId('note-item')).toHaveCount(0);
    await expect(page.getByTestId('archive-toggle')).toHaveCount(0);
  });
});

test('a background sync does not drop a just-created note or steal focus', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Fresh note');
  await page.locator('.ProseMirror').click();
  await page.locator('.ProseMirror').pressSequentially('typing');

  // Force refreshes like the auto-sync timer does, mid-work.
  for (let i = 0; i < 3; i++) await syncAndSettle(page);

  // The note survives, stays selected, and the text is intact.
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('title-input')).toHaveValue('Fresh note');
  await expect(page.locator('.ProseMirror')).toContainText('typing');
});

test('notes can be dragged into a new order, and it sticks', async ({ page }) => {
  for (const title of ['Alpha', 'Beta', 'Gamma']) {
    await page.getByTestId('new-note').click();
    await page.getByTestId('title-input').fill(title);
  }
  const order = async () => page.getByTestId('note-title').allTextContents();
  expect(await order()).toEqual(['Gamma', 'Beta', 'Alpha']);

  // Drag the top note's colour bar down past the last row.
  const handle = page.getByTestId('note-swatch').first();
  const from = (await handle.boundingBox())!;
  const last = (await page.getByTestId('note-item').last().boundingBox())!;
  await page.mouse.move(from.x + 5, from.y + 5);
  await page.mouse.down();
  await page.mouse.move(from.x + 5, last.y + last.height, { steps: 12 });
  await page.mouse.up();
  await expect(page.getByTestId('note-title')).toHaveText(['Beta', 'Alpha', 'Gamma']);

  // A sync must not undo it, and neither must a reload.
  await syncAndSettle(page);
  expect(await order()).toEqual(['Beta', 'Alpha', 'Gamma']);
  await page.goto('/?local');
  await expect(page.getByTestId('note-item')).toHaveCount(3);
  expect(await order()).toEqual(['Beta', 'Alpha', 'Gamma']);
});

test('pinning does not reshuffle the list when a sync lands', async ({ page }) => {
  for (const title of ['First', 'Second', 'Third']) {
    await page.getByTestId('new-note').click();
    await page.getByTestId('title-input').fill(title);
  }
  const order = async () => page.getByTestId('note-title').allTextContents();
  const before = await order();

  // Pin the middle note, then force the refresh that used to reorder things.
  await page.getByTestId('note-pin').nth(1).click();
  await syncAndSettle(page);

  expect(await order()).toEqual(before);
  await expect(page.getByTestId('note-pin').nth(1)).toHaveClass(/on/);
});

test('a background sync preserves a fresh pin toggle', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('note-pin').click();
  await expect(page.getByTestId('note-pin')).toHaveClass(/on/);
  await syncAndSettle(page);
  await expect(page.getByTestId('note-pin')).toHaveClass(/on/);
});

test('notes persist across a reload', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Remember me');
  await expect(page.getByTestId('note-title')).toHaveText('Remember me');
  await page.goto('/?local'); // full reload
  await expect(page.getByTestId('note-title')).toHaveText('Remember me');
});

test('a storage layer that fails to load never strands the app on its spinner', async ({
  page,
}) => {
  // A returning Drive user fetches the storage chunk on every launch. When
  // that fetch dies (radio asleep on wake, or a cached page whose chunks are
  // gone after a deploy) the app used to sit on "Loading notes…" forever,
  // with no error and no way out but relaunching by hand.
  // The store gives storage 20s before it gives up, so this test must outlive
  // the suite's default 20s budget.
  test.setTimeout(45_000);
  await page.addInitScript(() => localStorage.setItem('notezzz:hasAuthed', '1'));
  await page.route('**/driveBackend*', (r) => r.abort());

  await page.goto('/');

  await expect(page.getByTestId('list-loading')).toBeHidden({ timeout: 30_000 });
  await expect(page.getByTestId('sync-error')).toBeVisible();
  await expect(page.getByTestId('reconnect')).toBeVisible();
});

test('a first run leaves welcome notes, and only once', async ({ page }) => {
  // No ?local here: that is the suite's blank-slate bypass. This is the real
  // first-run path a person takes.
  await page.goto('/');
  await page.getByTestId('open-local').click();

  await expect(page.getByTestId('note-item')).toHaveCount(3);
  await expect(page.getByTestId('note-title').first()).toHaveText('Start here');
  // In the logo's colours, in its order: blue, yellow, pink.
  const fills = await page.getByTestId('note-fill').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
  expect(fills).toEqual(['rgb(155, 235, 255)', 'rgb(255, 246, 168)', 'rgb(255, 106, 213)']);

  // Seeding again on every launch would be the app nagging. (Local mode is
  // not remembered on web, so the gate is part of the relaunch.)
  await page.reload();
  await page.getByTestId('open-local').click();
  await expect(page.getByTestId('note-item')).toHaveCount(3);
});

test('welcome notes are never written over notes that already exist', async ({ page }) => {
  // The dangerous case: an account WITH notes whose first launch on this
  // device is a fresh one. Seeding there would litter the user's Drive.
  await page.goto('/?local');
  await createNote(page);
  await page.getByTestId('title-input').fill('Mine');

  await page.goto('/'); // same storage, but the first-run path
  await page.getByTestId('open-local').click();

  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('note-title')).toHaveText('Mine');
});

test('the share chooser appears without waiting for storage', async ({ page }) => {
  // Someone sharing from Android wants one question answered. It used to be
  // asked only after sign-in and a full Drive fetch had finished; the chooser
  // needs neither, so a storage layer that never loads must not delay it.
  await page.addInitScript(() => localStorage.setItem('notezzz:hasAuthed', '1'));
  // Every request held, and every one let go at the end: a slow run can ask
  // twice, and one left hanging stalled the test's teardown.
  const held: (() => void)[] = [];
  await page.route('**/driveBackend*', async (r) => {
    await new Promise<void>((resolve) => held.push(resolve));
    await r.abort();
  });
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'shared while offline'));

  await page.goto('/');
  await expect(page.getByTestId('share-overlay')).toBeVisible({ timeout: 5000 });
  await expect(page.getByTestId('share-overlay')).toContainText('shared while offline');

  held.forEach((go) => go());
});

test('a note created from a share survives the load that lands after it', async ({ page }) => {
  // The write is scheduled before init has a backend. Both the queued save and
  // the list the load returns must leave the shared text intact.
  await page.goto('/?local');
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'do not lose me'));
  await page.reload();
  await page.getByTestId('share-new').click();

  await expect(page.locator('.ProseMirror')).toContainText('do not lose me');
  await page.goto('/?local'); // reload: it must have actually persisted
  await expect(page.getByTestId('note-title')).toHaveText('do not lose me');
});

test('an edit made elsewhere lands in an editor that is already open', async ({ page }) => {
  // The symptom behind the stale sticky: a window holding a note open must
  // show content that arrived from another device, not just the copy it read
  // when it opened.
  await createNote(page);
  await typeInEditor(page, 'original');
  await expect(page.getByTestId('note-title')).toHaveText('original');
  // Genuine debounce wait with no observable hook: the store's per-note save
  // timer (store.svelte.ts, setTimeout(flush, 400)) must fire so the edit
  // below rewrites the stored note rather than being overwritten by it.
  await page.waitForTimeout(500);

  // Rewrite the note in storage the way a sync from another device would.
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const note = JSON.parse(localStorage.getItem(key)!);
    note.contentHtml = '<p>original</p><p>added from my phone</p>';
    note.updatedAt = Date.now() + 60_000;
    localStorage.setItem(key, JSON.stringify(note));
  });

  await syncAndSettle(page);
  await expect(page.locator('.ProseMirror')).toContainText('added from my phone');
});

test('a dead Google session does not flash the sign-in screen over cached notes', async ({
  page,
}) => {
  // Restarting on mobile after the token has aged out: the renewal happens in
  // the background, and when it fails the app used to jump to the full
  // sign-in screen -- over notes it could already show. Sign-in belongs
  // behind a deliberate tap, not in front of the notes.
  await page.addInitScript(() => {
    localStorage.setItem('notezzz:hasAuthed', '1');
    localStorage.setItem('notezzz:tok', JSON.stringify({ t: 'stale', e: Date.now() + 3_600_000 }));
    localStorage.setItem('notezzz:acct', 'me@example.com');
    localStorage.setItem('notezzz:cache:account', 'me@example.com'); // the cache is this account's
    localStorage.setItem(
      'notezzz:cache:notes',
      JSON.stringify([
        {
          id: 'cached-1',
          title: 'From yesterday',
          contentHtml: '<p>still here</p>',
          paletteId: 'paper',
          fontSize: 18,
          pinned: false,
          opacity: 1,
          win: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ])
    );
  });
  // Stand in for Google Identity Services reporting an interrupted silent
  // renewal -- what actually happens when the session has aged out and
  // background code (no user gesture) asks for a token.
  await page.addInitScript(() => {
    (window as unknown as { google: unknown }).google = {
      accounts: {
        oauth2: {
          initTokenClient: (cfg: { error_callback?: (e: unknown) => void }) => ({
            requestAccessToken: () =>
              setTimeout(() => cfg.error_callback?.({ type: 'popup_closed_by_user' }), 10),
          }),
        },
      },
    };
  });
  await page.route('**://www.googleapis.com/**', (r) =>
    r.fulfill({ status: 401, body: '{"error":"invalid_credentials"}' })
  );

  await page.goto('/');

  await expect(page.getByTestId('note-title')).toHaveText('From yesterday');
  await expect(page.getByTestId('open-local')).toBeHidden();
  // The way back is a real tap on Reconnect, which is allowed to be interactive.
  await expect(page.getByTestId('reconnect')).toBeVisible();
});

test('a Google sign-in without the Drive permission is refused, then accepted once granted', async ({
  page,
}) => {
  // Google lists permissions as checkboxes when an app asks for several; a
  // friend left Drive unticked, "signed in", and every Drive call failed with
  // a raw 403. The app asks for Drive alone now, and still checks the grant.
  await page.addInitScript(() => {
    const w = window as unknown as { google: unknown; __grants: string[]; __prompts: string[] };
    w.__grants = ['openid email', 'https://www.googleapis.com/auth/drive.file'];
    w.__prompts = [];
    w.google = {
      accounts: {
        oauth2: {
          initTokenClient: (cfg: { scope: string }) => {
            const client = {
              scope: cfg.scope,
              callback: (_r: unknown) => {},
              requestAccessToken(opts?: { prompt?: string }) {
                w.__prompts.push(opts?.prompt ?? '');
                const scope = w.__grants.shift() ?? '';
                setTimeout(() => client.callback({ access_token: 'tok-' + scope.length, expires_in: 3600, scope }), 10);
              },
            };
            (window as unknown as { __client: unknown }).__client = client;
            return client;
          },
        },
      },
    };
  });
  // Drive, once reached, holds an empty account.
  await page.route('**://www.googleapis.com/**', (r) => {
    const url = r.request().url();
    if (url.includes('/about')) return r.fulfill({ json: { user: { emailAddress: 'friend@example.com' } } });
    if (r.request().method() === 'GET') return r.fulfill({ json: { files: [] } });
    return r.fulfill({ json: { id: 'f' + Math.random().toString(36).slice(2), modifiedTime: new Date().toISOString() } });
  });
  await page.goto('/');

  // The app asks Google for Drive and nothing else.
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  expect(await page.evaluate(() => (window as unknown as { __client: { scope: string } }).__client.scope)).toBe(
    'https://www.googleapis.com/auth/drive.file'
  );
  // First answer: signed in, but without Drive. Refused, in plain words.
  await expect(page.getByText("Google didn't give NotezZz access to Google Drive")).toBeVisible();
  await expect(page.getByTestId('open-local')).toBeVisible(); // still at the gate
  expect(await page.evaluate(() => localStorage.getItem('notezzz:hasAuthed'))).toBeNull();

  // Second answer grants Drive: past the gate. Both attempts showed Google's
  // consent screen, since the refused one wasn't remembered as a sign-in.
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(page.getByTestId('open-local')).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('notezzz:hasAuthed'))).toBe('1');
  expect(await page.evaluate(() => (window as unknown as { __prompts: string[] }).__prompts)).toEqual([
    'consent',
    'consent',
  ]);
});

test('Drive refusing a token that lacks the Drive permission shows a plain message and Reconnect', async ({
  page,
}) => {
  // A sign-in from before the fix: the token works, but carries no Drive.
  await page.addInitScript(() => {
    localStorage.setItem('notezzz:hasAuthed', '1');
    localStorage.setItem('notezzz:tok', JSON.stringify({ t: 'no-drive', e: Date.now() + 3_600_000 }));
  });
  await page.route('**://www.googleapis.com/**', (r) =>
    r.fulfill({
      status: 403,
      body: JSON.stringify({
        error: {
          code: 403,
          message: 'Request had insufficient authentication scopes.',
          status: 'PERMISSION_DENIED',
          details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
        },
      }),
    })
  );
  await page.goto('/');

  await expect(page.getByTestId('sync-error')).toContainText("Google didn't give NotezZz access to Google Drive");
  await expect(page.getByTestId('sync-error')).not.toContainText('PERMISSION_DENIED');
  await expect(page.getByTestId('reconnect')).toBeVisible();
  // The useless grant is forgotten, so Reconnect shows Google's screen again.
  expect(await page.evaluate(() => localStorage.getItem('notezzz:tok'))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('notezzz:hasAuthed'))).toBeNull();
});

test('deleting a note right after typing in it does not bring it back', async ({ page }) => {
  // The debounce timer used to outlive the delete: it fired 400ms later,
  // found the note gone, and wrote its captured copy straight back.
  await createNote(page);
  await typeInEditor(page, 'gone');
  await archiveAndDelete(page);
  await expect(page.getByTestId('note-item')).toHaveCount(0);
  await expect(page.getByTestId('archive-toggle')).toHaveCount(0);
  await page.waitForTimeout(700); // the whole window the old timer could fire in
  await page.goto('/?local');
  await expect(page.getByTestId('note-item')).toHaveCount(0);
});

test('a write that fails is kept and retried, never discarded', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('keep me');
  await expect(page.getByTestId('note-title')).toHaveText('keep me');
  await page.waitForTimeout(500); // per-note save debounce

  await page.evaluate(() => localStorage.setItem('notezzz:test:failSaves', '1'));
  await page.getByTestId('title-input').fill('keep me please');
  await expect(page.getByTestId('sync-error')).toBeVisible();

  // A refresh while the write is still owed must not replace the edit with
  // the server's older copy -- that was the "silently discarded" path.
  await syncAndSettle(page);
  await expect(page.getByTestId('note-title')).toHaveText('keep me please');

  // Storage recovers; Reconnect retries everything owed at once.
  await page.evaluate(() => localStorage.removeItem('notezzz:test:failSaves'));
  await page.getByTestId('reconnect').click();
  await expect(page.getByTestId('sync-error')).toBeHidden();
  await page.goto('/?local');
  await expect(page.getByTestId('note-title')).toHaveText('keep me please');
});

test('a write that never landed survives closing the page', async ({ page }) => {
  await createNote(page);
  await page.evaluate(() => localStorage.setItem('notezzz:test:failSaves', '1'));
  await page.getByTestId('title-input').fill('written after restart');
  await expect(page.getByTestId('sync-error')).toBeVisible();

  await page.evaluate(() => localStorage.removeItem('notezzz:test:failSaves'));
  await page.goto('/?local'); // a fresh page load: the queue restores and drains
  await expect(page.getByTestId('note-title')).toHaveText('written after restart');
  await page.goto('/?local'); // and it actually reached storage
  await expect(page.getByTestId('note-title')).toHaveText('written after restart');
});

test('Escape closes the share chooser and focus is not left on a removed node', async ({
  page,
}) => {
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'escape me'));
  await page.reload();
  const overlay = page.getByTestId('share-overlay');
  await expect(overlay).toBeVisible();
  // The dialog takes focus on open, so Escape reaches it without a click.
  // (document.activeElement rather than toBeFocused: a freshly reloaded
  // headless page has no window focus yet, which toBeFocused reports as
  // "inactive" even though the element IS the active one.)
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role')))
    .toBe('dialog');
  await page.keyboard.press('Escape');
  await expect(overlay).toBeHidden();
  // Focus went back to what had it before (the page itself) — never left on
  // an element that no longer exists.
  expect(await page.evaluate(() => document.activeElement?.isConnected)).toBe(true);
  // The share was discarded, not silently applied.
  await expect(page.getByTestId('note-item')).toHaveCount(0);
});

test('Escape closes the draw pad and returns focus to the button that opened it', async ({
  page,
}) => {
  await createNote(page);
  // Opened from the keyboard. (A click on a format button leaves the focus
  // where it was, in the text, and that is where it goes back to.)
  await page.getByTestId('fmt-draw').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-surface')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('draw-surface')).toBeHidden();
  await expect(page.getByTestId('fmt-draw')).toBeFocused();
  await expect(page.locator('.ProseMirror img')).toHaveCount(0);
});

test('sidebar preview decodes HTML entities, and search matches the decoded text', async ({
  page,
}) => {
  await createNote(page);
  await typeInEditor(page, 'Tom & Jerry <3');
  // TipTap stores "&amp;" / "&lt;"; the list must show the real characters,
  // not the escaped source ("Tom &amp; Jerry" was the old preview).
  await expect(page.getByTestId('note-title')).toHaveText('Tom & Jerry <3');
  await page.getByTestId('search-toggle').click();
  await page.getByTestId('search-input').fill('&');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await page.getByTestId('search-input').fill('<3');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await page.getByTestId('search-input').fill('&amp;');
  await expect(page.getByTestId('note-item')).toHaveCount(0);
});

test('switching notes mid-recording stops the recording cleanly', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await createNote(page);
  await page.getByTestId('title-input').fill('First');
  await page.getByTestId('fmt-record').click();
  await expect(page.getByTestId('fmt-record')).toHaveClass(/recording/);
  await page.waitForTimeout(1200); // let the recorder actually run a tick

  // A new note remounts the editor; the old recorder must go with it.
  await page.getByTestId('new-note').click();
  await expect(page.getByTestId('fmt-record')).not.toHaveClass(/recording/);
  await expect(page.getByTestId('fmt-record')).toHaveAttribute('aria-pressed', 'false');
  // Give the orphaned onstop/interval (if any survived) time to misbehave.
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('fmt-record')).not.toHaveClass(/recording/);
  // Nothing was inserted into either note by a stray onstop.
  await expect(page.locator('.ProseMirror .nz-audio')).toHaveCount(0);
  await page.getByTestId('note-pick').filter({ hasText: 'First' }).click();
  await expect(page.locator('.ProseMirror .nz-audio')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('appending a share closes at once and lands on the note', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Target');
  await page.waitForTimeout(500); // per-note save debounce
  await page.evaluate(() => localStorage.setItem('notezzz:pendingShare', 'appended line'));
  await page.reload();
  await page.getByTestId('share-append-item').first().click();
  await expect(page.getByTestId('share-overlay')).toBeHidden();
  await expect(page.locator('.ProseMirror')).toContainText('appended line');
  await page.goto('/?local'); // it reached storage, not just the screen
  await expect(page.locator('.ProseMirror')).toContainText('appended line');
});

test('an append queued while storage is down lands when it recovers', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Target');
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    localStorage.setItem('notezzz:pendingShare', 'late arrival');
    localStorage.setItem('notezzz:test:failSaves', '1');
  });
  await page.reload();
  await page.getByTestId('share-append-item').first().click();
  await expect(page.getByTestId('share-overlay')).toBeHidden();
  await expect(page.getByTestId('sync-error')).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('notezzz:test:failSaves'));
  await page.goto('/?local'); // queue restores and drains on the next launch
  await expect(page.locator('.ProseMirror')).toContainText('late arrival');
});

test('a pixel pattern paints the title bar and the selected row', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await expect(page.locator('[data-testid="palette-chip"][data-palette^="pattern:"]')).toHaveCount(5);
  await page.locator('[data-testid="palette-chip"][data-palette="pattern:checker"]').click();

  const pane = page.getByTestId('note-pane');
  await expect(pane).toHaveAttribute('data-palette', 'pattern:checker');
  // The body stays flat; the pattern lives on the title bar...
  const topbar = pane.locator('.topbar');
  await expect(topbar).toHaveClass(/nz-pat-checker/);
  expect(await topbar.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('conic-gradient');
  // Drifting: patternMotion.ts steps it a pixel at a time.
  await expect.poll(() => topbar.evaluate((el) => (el as HTMLElement).style.getPropertyValue('--pat-step'))).not.toBe('');
  // ...and on the note's row in the list, which is selected right now: its
  // fill (the full row while selected) is the pattern.
  const row = page.getByTestId('note-item').first();
  await expect(row).toHaveClass(/active/);
  expect(await row.getByTestId('note-fill').evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('conic-gradient');
  // Retired palette ids still open (they fall back to Paper).
  await page.waitForTimeout(500); // let the debounced save land before rewriting storage
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const n = JSON.parse(localStorage.getItem(key)!);
    n.paletteId = 'mint';
    localStorage.setItem(key, JSON.stringify(n));
  });
  await page.goto('/?local');
  await expect(page.getByTestId('note-pane')).toHaveCSS('background-color', 'rgb(251, 250, 246)');
});

/**
 * Read a store-only ZIP (what src/lib/zip.ts writes): walk the local headers,
 * hand back each entry's name and text, and check every CRC on the way, so
 * the test proves the archive is well-formed rather than merely PK-prefixed.
 */
function readStoredZip(buf: Buffer): { name: string; text: string }[] {
  const table = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (b: Buffer) => {
    let c = 0xffffffff;
    for (const byte of b) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const entries: { name: string; text: string }[] = [];
  let pos = 0;
  while (buf.readUInt32LE(pos) === 0x04034b50) {
    const crc = buf.readUInt32LE(pos + 14);
    const size = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const start = pos + 30 + nameLen + extraLen;
    const data = buf.subarray(start, start + size);
    expect(crc32(data), `crc of ${name}`).toBe(crc);
    entries.push({ name, text: data.toString('utf8') });
    pos = start + size;
  }
  // The central directory follows, then the end record names the count.
  expect(buf.readUInt32LE(pos)).toBe(0x02014b50);
  const end = buf.length - 22;
  expect(buf.readUInt32LE(end)).toBe(0x06054b50);
  expect(buf.readUInt16LE(end + 10)).toBe(entries.length);
  return entries;
}

test('export: downloads a ZIP with every note as JSON and Markdown', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Groceries');
  await typeInEditor(page, 'buy milk');
  await page.locator('.ProseMirror').press('ControlOrMeta+a');
  await page.getByTestId('fmt-bold').click();
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Work plan');
  await expect(page.getByTestId('note-item')).toHaveCount(2);

  await page.getByTestId('open-settings').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-all').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^notezzz-export-\d{4}-\d{2}-\d{2}\.zip$/);

  const bytes = readFileSync((await download.path())!);
  expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK');
  const entries = readStoredZip(bytes);
  const names = entries.map((e) => e.name).sort();
  expect(names).toHaveLength(5); // 2 raw + 2 markdown + settings
  expect(names).toContain('settings.json');
  expect(names).toContain('markdown/Groceries.md');
  expect(names).toContain('markdown/Work plan.md');
  expect(names.filter((n) => /^notes\/[0-9a-f]+\.json$/.test(n))).toHaveLength(2);

  // Markdown: title as the heading, formatting carried over.
  const md = entries.find((e) => e.name === 'markdown/Groceries.md')!.text;
  expect(md).toContain('# Groceries');
  expect(md).toContain('**buy milk**');
  // Raw JSON is the note as stored.
  const raw = entries.filter((e) => e.name.startsWith('notes/')).map((e) => JSON.parse(e.text));
  expect(raw.map((n) => n.title).sort()).toEqual(['Groceries', 'Work plan']);
  expect(JSON.parse(entries.find((e) => e.name === 'settings.json')!.text)).toHaveProperty('appTheme');
});

test('settings: the new-sticky shortcut is off by default and sticks when enabled', async ({ page }) => {
  await page.getByTestId('open-settings').click();
  await expect(page.getByRole('dialog')).toContainText('Ctrl+Alt+N');
  const box = page.getByTestId('hotkey-newnote');
  await expect(box).not.toBeChecked(); // a global shortcut is opt-in
  await box.check();
  await expect(box).toBeChecked();

  // A setting, not a session flag: it survives a relaunch.
  await page.goto('/?local');
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('hotkey-newnote')).toBeChecked();
});

test('settings: the note list can move above the note, in columns', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-layout').locator('[data-value="top"]').click();
  await page.getByTestId('set-columns').selectOption('3');
  await page.getByTestId('settings-close').click();

  const app = page.locator('main.app');
  await expect(app).toHaveClass(/stacked/);
  expect(await page.locator('.list').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(3);

  // It is a setting: back to the side layout and it stays.
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-layout').locator('[data-value="side"]').click();
  await page.getByTestId('settings-close').click();
  await expect(app).not.toHaveClass(/stacked/);
});

test('a sticky can be renamed in place with a double-click on its title', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Before');
  await page.waitForTimeout(500); // per-note save debounce
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.goto(`/sticky?id=${id}`);
  await page.getByTestId('sticky-title').dblclick();
  await page.getByTestId('sticky-title-input').fill('After');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sticky-title')).toHaveText('After');
  await page.waitForTimeout(500);
  await page.goto('/?local');
  await expect(page.getByTestId('note-title')).toHaveText('After');
});

test('a custom colour can be saved to a slot and reset from Settings', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.getByTestId('custom-hue').fill('120');
  await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', /custom:#/);
  await page.getByTestId('save-color').click();
  await expect(page.getByTestId('saved-color')).toHaveCount(1);
  const hex = await page.getByTestId('saved-color').getAttribute('data-hex');
  expect(hex).toMatch(/^#[0-9a-f]{6}$/);

  await page.getByTestId('open-settings').click();
  await page.getByTestId('reset-colors').click();
  await page.getByTestId('settings-close').click();
  await menu(page, 'color');
  await expect(page.getByTestId('saved-color')).toHaveCount(0);
});

test('a painted pattern lands in a slot, styles the note, and survives a reload', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Painted');
  await menu(page, 'color');
  await expect(page.getByTestId('pattern-empty')).toHaveCount(5);
  await page.getByTestId('pattern-empty').first().click();
  await expect(page.getByTestId('pattern-editor')).toBeVisible();
  const cells = page.getByTestId('pat-cell');
  await cells.nth(0).click();
  await cells.nth(9).click();
  await cells.nth(18).click();
  await page.getByTestId('pat-save').click();
  await expect(page.getByTestId('pattern-editor')).toBeHidden();

  const pane = page.getByTestId('note-pane');
  await expect(pane).toHaveAttribute('data-palette', 'upat:0');
  const topbar = pane.locator('.topbar');
  await expect(topbar).toHaveClass(/nz-pat-custom/);
  expect(await topbar.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('data:image/svg+xml');
  // Drifting: patternMotion.ts steps it a pixel at a time.
  await expect.poll(() => topbar.evaluate((el) => (el as HTMLElement).style.getPropertyValue('--pat-step'))).not.toBe('');

  await page.waitForTimeout(500); // per-note save debounce
  await page.goto('/?local');
  await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', 'upat:0');
  await menu(page, 'color');
  await expect(page.getByTestId('pattern-empty')).toHaveCount(4);
});

test('auto list columns: one column while the notes fit, more as the list fills', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const seed = (count: number) =>
    page.evaluate((n) => {
      for (let i = 0; i < n; i++) {
        const id = `seed${i}`;
        const now = Date.now() - i * 1000;
        localStorage.setItem(
          `notezzz:note:${id}`,
          JSON.stringify({
            id, title: `Note ${i}`, contentHtml: '', paletteId: 'paper', fontSize: 18,
            pinned: false, opacity: 1, win: null, createdAt: now, updatedAt: now,
          })
        );
      }
    }, count);
  const cols = () =>
    page.locator('.list').evaluate((el) => {
      const t = getComputedStyle(el).gridTemplateColumns;
      return t === 'none' ? 1 : t.split(' ').length;
    });

  // Defaults: list above the note, automatic columns.
  await seed(2);
  await page.reload();
  await expect(page.locator('main.app')).toHaveClass(/stacked/);
  await expect(page.getByTestId('note-item')).toHaveCount(2);
  expect(await cols()).toBe(1);

  await seed(40);
  await page.reload();
  await expect(page.getByTestId('note-item')).toHaveCount(40);
  await expect.poll(cols).toBe(3);
});

test('checklists: toggle from the toolbar, tick an item, and it survives a reload', async ({ page }) => {
  await createNote(page);
  await page.locator('.ProseMirror').click();
  await page.getByTestId('fmt-checklist').click();
  await page.keyboard.type('milk');
  await page.keyboard.press('Enter');
  await page.keyboard.type('bread');
  const items = page.locator('.ProseMirror ul[data-type="taskList"] > li');
  await expect(items).toHaveCount(2);
  // A click, not check(): the ticked item sinks under bread, and check()
  // would find the new first item unticked and click it too.
  await items.first().locator('input[type="checkbox"]').click();
  await expect(items.last()).toHaveAttribute('data-checked', 'true');
  await expect(items.last()).toContainText('milk');
  await page.waitForTimeout(600); // the note's save debounce (400ms) has no observable hook
  await page.reload();
  await page.getByTestId('note-pick').first().click();
  await expect(page.locator('.ProseMirror ul[data-type="taskList"] > li').first()).toHaveAttribute('data-checked', 'false');
  await expect(page.locator('.ProseMirror ul[data-type="taskList"] > li').nth(1)).toHaveAttribute('data-checked', 'true');
});

test.describe('checklists: ticked items sink', () => {
  const items = (page: Page) => page.locator('.ProseMirror ul[data-type="taskList"] > li');
  const texts = (page: Page) => items(page).locator('> div').allInnerTexts();
  // A click, as a finger does it. Playwright's check() re-finds the element
  // afterwards, and with the item gone to the end it would tick the next.
  const tick = (page: Page, n: number) => items(page).nth(n).locator('input[type="checkbox"]').click();
  async function shoppingList(page: Page) {
    await createNote(page);
    await page.locator('.ProseMirror').click();
    await page.getByTestId('fmt-checklist').click();
    await page.keyboard.type('milk');
    await page.keyboard.press('Enter');
    await page.keyboard.type('bread');
    await page.keyboard.press('Enter');
    await page.keyboard.type('eggs');
    await expect(items(page)).toHaveCount(3);
  }

  test('a ticked item goes to the end of its list, an unticked one goes back where it was, and the order is saved', async ({ page }) => {
    await shoppingList(page);
    await tick(page, 0);
    await expect.poll(() => texts(page)).toEqual(['bread', 'eggs', 'milk']);
    await expect(items(page).last()).toHaveAttribute('data-checked', 'true');
    // A second ticked one goes to the very end, under the first.
    await tick(page, 0);
    await expect.poll(() => texts(page)).toEqual(['eggs', 'milk', 'bread']);
    // Unticked, milk goes back to the top, where it was.
    await page.waitForTimeout(600); // the next tick is its own undo step
    await tick(page, 1);
    await expect.poll(() => texts(page)).toEqual(['milk', 'eggs', 'bread']);
    await expect(items(page).first()).toHaveAttribute('data-checked', 'false');
    // Bread was second: back to second.
    await page.waitForTimeout(600);
    await tick(page, 2);
    await expect.poll(() => texts(page)).toEqual(['milk', 'bread', 'eggs']);
    await page.waitForTimeout(600);
    // The caret goes along with the item that moved: typing continues there.
    await items(page).first().locator('div').click();
    await page.keyboard.press('End');
    await tick(page, 0);
    await page.waitForTimeout(600); // its own undo step, not grouped with the tick
    await page.keyboard.type('!');
    await expect.poll(() => texts(page)).toEqual(['bread', 'eggs', 'milk!']);
    // One undo takes back the tick and the move together.
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await expect.poll(() => texts(page)).toEqual(['milk', 'bread', 'eggs']);
    await expect(items(page).first()).toHaveAttribute('data-checked', 'false');
    // The order is what the note stores, so every device shows it — and
    // where a ticked item came from goes with it.
    await tick(page, 1);
    await expect.poll(() => texts(page)).toEqual(['milk', 'eggs', 'bread']);
    await page.waitForTimeout(600);
    await page.reload();
    await page.getByTestId('note-pick').first().click();
    await expect.poll(() => texts(page)).toEqual(['milk', 'eggs', 'bread']);
    await tick(page, 2);
    await expect.poll(() => texts(page)).toEqual(['milk', 'bread', 'eggs']);
  });

  test("a note that keeps its order (⋯ menu) ticks items where they are", async ({ page }) => {
    await shoppingList(page);
    await page.getByTestId('note-more').click();
    await expect(page.getByTestId('menu-ticked')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('menu-ticked').click();
    await tick(page, 0);
    await page.waitForTimeout(300);
    await expect.poll(() => texts(page)).toEqual(['milk', 'bread', 'eggs']);
    await expect(items(page).first()).toHaveAttribute('data-checked', 'true');
    // The setting is the note's, kept with it.
    await page.waitForTimeout(600);
    await page.reload();
    await page.getByTestId('note-pick').first().click();
    await page.getByTestId('note-more').click();
    await expect(page.getByTestId('menu-ticked')).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('menu-ticked')).toContainText('Off');
  });
});

test('archive: a note leaves the list, waits in the archive, and comes back', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Keep');
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Old idea');
  await menu(page, 'archive');

  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('note-title')).toHaveText('Keep');
  await expect(page.getByTestId('archive-toggle')).toHaveText(/Archive \(1\)/);

  // Search still finds it.
  await page.getByTestId('search-toggle').click();
  await page.getByTestId('search-input').fill('old');
  await expect(page.getByTestId('note-title')).toHaveText('Old idea');
  await page.getByTestId('search-toggle').click();

  await page.getByTestId('archive-toggle').click();
  await expect(page.getByTestId('note-title')).toHaveText('Old idea');
  await page.getByTestId('note-pick').click();
  await menu(page, 'archive');

  // Last one restored: back in the list, the archive entry gone.
  await expect(page.getByTestId('note-item')).toHaveCount(2);
  await expect(page.getByTestId('archive-toggle')).toHaveCount(0);
});

test('Ctrl+K jumps to a note by typing part of it', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Groceries');
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Work plan');
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('switcher-input')).toBeFocused();
  await page.keyboard.type('groc');
  await expect(page.getByTestId('switcher-item')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('switcher')).toHaveCount(0);
  await expect(page.getByTestId('title-input')).toHaveValue('Groceries');
});

test('share intake: a shared photo lands in the new note', async ({ page }) => {
  // 1x1 PNG, as the Android app would hand it over after downscaling.
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await page.evaluate(
    (src) =>
      localStorage.setItem(
        'notezzz:pendingShare',
        JSON.stringify({ nzShare: 1, text: 'from the gallery', images: [src] })
      ),
    png
  );
  await page.reload();
  await expect(page.getByTestId('share-overlay')).toBeVisible();
  await expect(page.locator('#share-title')).toHaveText('Add shared image');
  await expect(page.getByTestId('share-images').locator('img')).toHaveCount(1);
  await page.getByTestId('share-new').click();
  await expect(page.locator('.ProseMirror')).toContainText('from the gallery');
  await expect(page.locator('.ProseMirror img')).toHaveCount(1);
});

test('reminders: set one from the note, see when, clear it', async ({ page }) => {
  await createNote(page);
  await menu(page, 'remind');
  await expect(page.getByTestId('remind-pop')).toBeVisible();
  await page.getByTestId('remind-quick').filter({ hasText: 'Tomorrow 9:00' }).click();
  await expect(page.getByTestId('remind-pop')).toHaveCount(0);
  await expect(page.getByTestId('note-remind')).toHaveClass(/(^|\s)on(\s|$)/);

  await page.getByTestId('note-remind').click();
  await expect(page.getByTestId('remind-when')).toContainText(/9:00|09:00/);
  await page.getByTestId('remind-clear').click();
  await expect(page.getByTestId('note-remind')).toHaveCount(0);
});

test('reminders: a due reminder pins its note once and clears itself', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Call the dentist');
  await page.waitForTimeout(600); // save debounce
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const note = JSON.parse(localStorage.getItem(key)!);
    note.remindAt = Date.now() - 1000;
    note.updatedAt = Date.now() + 60_000;
    localStorage.setItem(key, JSON.stringify(note));
  });
  await syncAndSettle(page);
  await expect(page.getByTestId('note-remind')).toHaveClass(/(^|\s)on(\s|$)/);
  await page.evaluate(() => (window as unknown as { __nzFireReminders: () => void }).__nzFireReminders());
  await expect(page.getByTestId('note-pin')).toHaveClass(/(^|\s)on(\s|$)/);
  await expect(page.getByTestId('note-remind')).toHaveCount(0);
});

test('archive: Undo on the floating button brings the note straight back', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Keep');
  await page.getByTestId('new-note').click();
  await page.getByTestId('title-input').fill('Oops');
  await menu(page, 'archive');
  await expect(page.getByTestId('undo-toast')).toContainText('Oops');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await page.getByTestId('undo-archive').click();
  await expect(page.getByTestId('undo-toast')).toHaveCount(0);
  await expect(page.getByTestId('note-item')).toHaveCount(2);
  await expect(page.getByTestId('title-input')).toHaveValue('Oops');
  await expect(page.getByTestId('archive-toggle')).toHaveCount(0);
});

test.describe('touch phone', () => {
  test.use({ viewport: { width: 400, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test('pinching a note you are typing in does not jump back to the cursor', async ({ page }) => {
    // The keep-the-caret-in-view handler ran on every visual-viewport resize,
    // and a pinch is one: each pinch step scrolled the note back to the
    // cursor, so zooming and scrolling a focused note "stopped working".
    await page.getByTestId('new-note').click();
    const pm = page.locator('.ProseMirror');
    await pm.click();
    for (let i = 0; i < 50; i++) await pm.pressSequentially(`line ${i}\n`);
    const scroller = page.locator('.editorWrap .content');
    await scroller.evaluate((el) => (el.scrollTop = 0)); // caret stays at the end
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.synthesizePinchGesture', {
      x: 200, y: 600, scaleFactor: 1.6, relativeSpeed: 400, gestureSourceType: 'default',
    });
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => visualViewport!.scale)).toBeGreaterThan(1.3);
    expect(await scroller.evaluate((el) => el.scrollTop)).toBeLessThan(40);
  });
});

test.describe("phone: the logo's design rules", () => {
  test.use({ viewport: { width: 400, height: 800 } });

  test('every button is the same rounded square, 2px from its neighbour', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('pane-pin').click(); // brings the tuck button into the bar
    const ids = ['pane-pin', 'pane-tuck', 'note-more', 'fmt-bold', 'fmt-record', 'new-note', 'search-toggle'];
    const boxes = await Promise.all(ids.map((id) => page.getByTestId(id).boundingBox()));
    const w = Math.round(boxes[0]!.width);
    for (const [i, b] of boxes.entries()) {
      expect(Math.round(b!.width), ids[i]).toBe(w);
      expect(Math.round(b!.height), ids[i]).toBe(w);
    }
    // 2px apart in the header.
    const [pin, tuck, more] = boxes;
    expect(Math.round(tuck!.x - (pin!.x + pin!.width))).toBe(2);
    expect(Math.round(more!.x - (tuck!.x + tuck!.width))).toBe(2);
    // Corners rounded like the logo's squares: 23.5% of the side.
    const radius = await page.getByTestId('pane-pin').evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
    expect(radius / w).toBeGreaterThan(0.2);
    expect(radius / w).toBeLessThan(0.27);
    // The toolbar's buttons spread over the row: the mic ends the edge (6px)
    // in from the screen's right, like the note's ⋯ and the header's +.
    const mic = boxes[4]!;
    expect(Math.round(400 - (mic.x + mic.width))).toBe(6);
  });

  test('the ⋯ menu lines up with the right edge of its button', async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('note-more').click();
    const more = (await page.getByTestId('note-more').boundingBox())!;
    const menu = (await page.getByTestId('note-menu').boundingBox())!;
    expect(Math.round(menu.x + menu.width)).toBe(Math.round(more.x + more.width));
    const bar = (await page.locator('.topbar').boundingBox())!;
    expect(Math.abs(menu.y - (bar.y + bar.height) - (more.y - bar.y))).toBeLessThan(1);
    await expect(page.getByTestId('menu-tuck')).toHaveCount(0); // tuck is in the bar, not here
  });

  test("the text-size sticker is three buttons wide: white, the slider in the note's colour", async ({ page }) => {
    await page.getByTestId('new-note').click();
    await page.getByTestId('note-more').click();
    await page.getByTestId('menu-size').click();
    const panel = page.locator('.sizepanel');
    const box = (await panel.boundingBox())!;
    const btn = (await page.getByTestId('note-more').boundingBox())!;
    expect(Math.round(box.width)).toBe(Math.round(btn.width * 3 + 4));
    expect(Math.round(box.x + box.width)).toBe(Math.round(btn.x + btn.width));
    expect(box.height).toBeLessThan(200);
    expect(await panel.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)');
    // The number and the slider in the note's colour, deep enough to read on
    // white (Paper is near white, so it is deepened towards its ink).
    const ink = await page.getByTestId('size-value').evaluate((el) => getComputedStyle(el).color);
    const lum = await page.evaluate((c) => {
      const [r, g, b] = c.match(/\d+/g)!.map(Number).map((v) => {
        const x = v / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }, ink);
    expect(lum).toBeLessThanOrEqual(0.31);
    // The slider sits in the middle of it.
    const slider = (await page.getByTestId('size-slider').boundingBox())!;
    expect(Math.abs(slider.x + slider.width / 2 - (box.x + box.width / 2))).toBeLessThan(2);
  });
});

test.describe('themes', () => {
  const rootVar = (page: Page, name: string) =>
    page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

  test('Daylight is the default look; Flat takes the light, shade and grain away', async ({ page }) => {
    await createNote(page);
    const pane = page.getByTestId('note-pane');
    const image = () => pane.evaluate((el) => getComputedStyle(el).backgroundImage);
    // Halves of one very wide ellipse centred on the note: the shade on top…
    expect(await image()).toContain('radial-gradient(350% 100% at 50% 100%');
    // The grain is a layer of its own above both, so it dithers them.
    const grain = () => pane.evaluate((el) => getComputedStyle(el, '::after').backgroundImage);
    expect(await grain()).toContain('data:image/svg+xml');
    // The light from below is ADDED (plus-lighter), on a layer of its own,
    // reaching 60% up the note.
    const light = await pane.evaluate((el) => {
      const cs = getComputedStyle(el, '::before');
      return { blend: cs.mixBlendMode, image: cs.backgroundImage };
    });
    expect(light.blend).toBe('plus-lighter');
    expect(light.image).toContain('radial-gradient(350% 100% at 50% 0%'); // …the light below
    expect(await rootVar(page, '--note-header-mix')).toBe('7.5%');
    expect(await rootVar(page, '--note-chin-mix')).toBe('0%');
    // The adhesive strip under the title darkens it.
    const strip = await page.locator('.topbar').evaluate((el) => getComputedStyle(el).boxShadow);
    expect(strip).toContain('inset');
    await page.getByTestId('open-settings').click();
    await page.getByTestId('theme-pick').filter({ hasText: 'Flat' }).click();
    await page.getByTestId('settings-close').click();
    expect(await image()).toBe('none, none'); // no shade, no wear
    expect(await grain()).toBe('none');
    // One colour: the title strip and the formatting bar are the note's own.
    expect(await rootVar(page, '--note-header-mix')).toBe('0%');
    expect(await rootVar(page, '--note-chin-mix')).toBe('0%');
    const bars = await page.evaluate(() =>
      ['.topbar', '.toolbar'].map((s) => {
        const cs = getComputedStyle(document.querySelector(s)!);
        return `${cs.backgroundColor} ${cs.boxShadow} ${cs.borderTopColor}`;
      })
    );
    for (const b of bars) expect(b).toMatch(/^(rgba\(0, 0, 0, 0\)|transparent|color\(srgb [\d.]+ [\d.]+ [\d.]+ \/ 0\)) none/);
  });

  test('a shared theme comes in as JSON, applies, goes back out, and can be removed', async ({ page }) => {
    await page.getByTestId('open-settings').click();
    await page.getByTestId('theme-import-toggle').click();
    await page.getByTestId('theme-json').fill(
      JSON.stringify({
        format: 'notezzz-theme',
        version: 1,
        name: 'Dusk',
        note: { shade: { color: '#203040', strength: 0.3, reach: 0.5 }, header: 0.5, toolbar: 0.2 },
        buttons: { corner: 0.5, edge: 8, gap: 4 },
      })
    );
    await page.getByTestId('theme-add').click();
    await expect(page.getByTestId('theme-pick').filter({ hasText: 'Dusk' })).toHaveAttribute('aria-pressed', 'true');
    expect(await rootVar(page, '--note-header-mix')).toBe('50%');
    expect(await rootVar(page, '--edge')).toBe('8px');
    expect(await rootVar(page, '--note-shade')).toContain('rgba(32, 48, 64, 0.3');
    // It travels with the settings (and so to every device).
    const saved = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.includes('settings'))!;
      return JSON.parse(localStorage.getItem(key)!).themes?.map((t: { name: string }) => t.name);
    });
    expect(saved).toContain('Dusk');
    await page.getByTestId('theme-delete').click();
    await expect(page.getByTestId('theme-pick').filter({ hasText: 'Dusk' })).toHaveCount(0);
    await expect(page.getByTestId('theme-pick').filter({ hasText: 'Daylight' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('a theme that is not one is refused in plain words', async ({ page }) => {
    await page.getByTestId('open-settings').click();
    await page.getByTestId('theme-import-toggle').click();
    await page.getByTestId('theme-json').fill('not json at all');
    await page.getByTestId('theme-add').click();
    await expect(page.getByTestId('theme-error')).toHaveText("That isn't a theme: it isn't valid JSON.");
    await page.getByTestId('theme-json').fill('{"format":"other-app","note":{}}');
    await page.getByTestId('theme-add').click();
    await expect(page.getByTestId('theme-error')).toHaveText("That isn't a NotezZz theme.");
    await page.getByTestId('theme-json').fill('{"format":"notezzz-theme","version":9,"note":{}}');
    await page.getByTestId('theme-add').click();
    await expect(page.getByTestId('theme-error')).toContainText('newer NotezZz');
  });

  test('a theme can only bring colours and numbers: nothing reaches CSS as text', async ({ page }) => {
    await page.getByTestId('open-settings').click();
    await page.getByTestId('theme-import-toggle').click();
    await page.getByTestId('theme-json').fill(
      JSON.stringify({
        name: '<b>Bad</b>',
        note: {
          light: { color: 'red;background:url(https://evil.example/x)', strength: 9, reach: -2 },
          header: 'url(x)',
          grain: 3,
        },
        buttons: { corner: 'calc(1px)', edge: 900 },
      })
    );
    await page.getByTestId('theme-add').click();
    await expect(page.getByTestId('theme-pick').filter({ hasText: 'bBad/b' })).toHaveCount(1); // tags stripped
    expect(await rootVar(page, '--note-light')).toBe('none'); // reach clamped to 0
    expect(await rootVar(page, '--note-header-mix')).toBe('100%'); // not a number: default
    expect(await rootVar(page, '--edge')).toBe('16px'); // clamped
    expect(await rootVar(page, '--btn-corner')).toBe('0.235'); // not a number: default
    const all = await page.evaluate(() => document.documentElement.getAttribute('style') ?? '');
    expect(all).not.toContain('evil.example');
  });
});

test("a note's title, text and first toolbar glyph share one left edge", async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Biology');
  await typeInEditor(page, 'Transport from particle to ribosome.');
  await page.waitForTimeout(500);
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  const textLeft = () =>
    page.locator('.ProseMirror p').first().evaluate((p) => {
      const r = document.createRange();
      r.selectNodeContents(p);
      return r.getClientRects()[0].left;
    });
  const glyphLeft = () => page.getByTestId('fmt-bold').locator('path').evaluate((el) => el.getBoundingClientRect().left);
  for (const width of [300, 460]) {
    await page.setViewportSize({ width, height: 400 });
    await page.goto(`/sticky?id=${id}`);
    const title = (await page.getByTestId('sticky-title').boundingBox())!.x;
    const text = await textLeft();
    const glyph = await glyphLeft();
    expect(Math.abs(title - text), `title vs text at ${width}`).toBeLessThan(1);
    expect(Math.abs(glyph - text), `glyph vs text at ${width}`).toBeLessThan(1);
  }
  // The full app, too.
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto('/?local');
  await page.getByTestId('note-item').first().click();
  const titleInput = await page.getByTestId('title-input').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left + parseFloat(getComputedStyle(el).paddingLeft);
  });
  expect(Math.abs(titleInput - (await textLeft()))).toBeLessThan(1);
  expect(Math.abs((await glyphLeft()) - (await textLeft()))).toBeLessThan(1);
});

test('the colour picker offers a completely black note', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="black"]').click();
  const pane = page.getByTestId('note-pane');
  await expect(pane).toHaveAttribute('data-palette', 'black');
  expect(await pane.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(0, 0, 0)');
  // Light text on it.
  expect(await page.getByTestId('title-input').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(230, 232, 235)');
});

test('Daylight lights every note the same; a theme can ease it off on dark ones', async ({ page }) => {
  await createNote(page);
  const lightOpacity = () =>
    page.getByTestId('note-pane').evaluate((el) => +getComputedStyle(el, '::before').opacity);
  const pick = async (pal: string) => {
    await menu(page, 'color');
    await page.locator(`[data-testid="palette-chip"][data-palette="${pal}"]`).click();
  };
  await pick('sunflower');
  expect(await lightOpacity()).toBeCloseTo(1, 2);
  await pick('black');
  expect(await lightOpacity()).toBeCloseTo(1, 2);
  // lightOnDark < 1: a black note gets that share of the light.
  await page.getByTestId('open-settings').click();
  await page.getByTestId('theme-import-toggle').click();
  await page.getByTestId('theme-json').fill('{"note":{"light":{"strength":0.2},"lightOnDark":0.5}}');
  await page.getByTestId('theme-add').click();
  await page.getByTestId('settings-close').click();
  expect(await lightOpacity()).toBeCloseTo(0.5, 2);
});

test('Daylight: light and shade meet three quarters down; grain on top, blended around neutral', async ({ page }) => {
  await createNote(page);
  const cs = await page.getByTestId('note-pane').evaluate((el) => {
    const s = getComputedStyle(el);
    const b = getComputedStyle(el, '::before');
    const a = getComputedStyle(el, '::after');
    return { size: s.backgroundSize, lightSize: b.backgroundSize, grainBlend: a.mixBlendMode };
  });
  expect(cs.size).toContain('75%'); // the shade, top to centre
  expect(cs.lightSize).toContain('43.8%'); // the light: its quarter, reaching 75% further up
  expect(cs.grainBlend).toBe('hard-light');
});

/** Settings -> where the list sits, and how many columns it gets. */
/**
 * Above the note, the list runs on under the note's rounded top corners (so
 * the corners show the list): its last few pixels, and its last row's, are
 * under the note. These measure what can be seen.
 */
const rowSeen = (page: Page) =>
  page
    .getByTestId('note-item')
    .first()
    .evaluate((el) => el.getBoundingClientRect().height - parseFloat(getComputedStyle(el).paddingBottom));
const listSeen = (page: Page) =>
  page.evaluate(
    () =>
      document.querySelector('[data-testid="note-pane"]')!.getBoundingClientRect().top -
      document.querySelector('.list')!.getBoundingClientRect().top
  );

async function listLayout(page: Page, layout: 'top' | 'side', columns?: 'auto' | '1' | '2' | '3') {
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-layout').locator(`[data-value="${layout}"]`).click();
  if (columns) await page.getByTestId('set-columns').selectOption(columns);
  await page.getByTestId('settings-close').click();
}

test('list above the note: fits its notes, at least three rows, at most 30% of the height', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1000 });
  await createNote(page);
  await listLayout(page, 'top', '1');
  const app = page.locator('main.app');
  await expect(app).toHaveClass(/stacked/);
  // The list's share: down to where the note begins.
  const share = async () => {
    const [a, p] = await Promise.all([app.boundingBox(), page.getByTestId('note-pane').boundingBox()]);
    return (p!.y - a!.y) / a!.height;
  };
  const rowH = await rowSeen(page);
  const listH = () => listSeen(page);

  // One note: three rows' worth, not 30%.
  expect(Math.abs((await listH()) - 3 * rowH)).toBeLessThan(2);
  expect(await share()).toBeLessThan(0.28);

  // It grows with the notes…
  for (let i = 0; i < 3; i++) await createNote(page);
  expect(Math.abs((await listH()) - 4 * rowH)).toBeLessThan(2);

  // …up to 30% of the height; past that it scrolls. The note takes the rest.
  for (let i = 0; i < 4; i++) await createNote(page);
  expect(Math.abs((await share()) - 0.3)).toBeLessThan(0.01);
  const [sideBox, paneBox, appBox] = await Promise.all([
    page.locator('.sidebar').boundingBox(),
    page.getByTestId('note-pane').boundingBox(),
    app.boundingBox(),
  ]);
  expect(Math.abs(paneBox!.y + paneBox!.height - (appBox!.y + appBox!.height))).toBeLessThan(1);
  // ...from under the list's last few pixels: its rounded corners' worth.
  const radius = await page.getByTestId('note-pane').evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(Math.abs(sideBox!.y + sideBox!.height - paneBox!.y - radius)).toBeLessThan(1);

  // A short window still shows three rows.
  await page.setViewportSize({ width: 1000, height: 400 });
  expect((await listH()) + 1).toBeGreaterThan(3 * rowH);
});

test('list above the note, auto columns: grows taller first, then adds columns', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1000 });
  await createNote(page);
  await listLayout(page, 'top', 'auto');
  const cols = () => page.locator('.list').evaluate((el) => (el.className.match(/cols-(\d)/) ?? [])[1]);
  const rowH = await rowSeen(page);
  const listH = () => listSeen(page);
  for (let i = 0; i < 3; i++) await createNote(page);
  expect(await cols()).toBe('1'); // five toolbar-tall rows fit under the 30% cap
  expect(Math.abs((await listH()) - 4 * rowH)).toBeLessThan(2);
  for (let i = 0; i < 7; i++) await createNote(page);
  expect(await cols()).toBe('3');
});

test('list beside the note: 30% of the window width, following it', async ({ page }) => {
  await createNote(page);
  await listLayout(page, 'side');
  await expect(page.locator('main.app')).not.toHaveClass(/stacked/);
  const share = async () => {
    const [a, s] = await Promise.all([page.locator('main.app').boundingBox(), page.locator('.sidebar').boundingBox()]);
    return s!.width / a!.width;
  };
  await page.setViewportSize({ width: 1400, height: 800 });
  expect(Math.abs((await share()) - 0.3)).toBeLessThan(0.01);
  await page.setViewportSize({ width: 900, height: 800 });
  expect(Math.abs((await share()) - 0.3)).toBeLessThan(0.01);
});

test("a note's top corners are rounded like a sticky's, beside the list and on a phone", async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500);
  const corners = (sel: string) =>
    page.locator(sel).evaluate((el) => {
      const cs = getComputedStyle(el);
      return [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomLeftRadius, cs.borderBottomRightRadius];
    });
  for (const vp of [{ width: 412, height: 915 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(vp);
    const [tl, tr, bl, br] = await corners('[data-testid="note-pane"]');
    expect(parseFloat(tl)).toBeGreaterThan(10);
    expect(tr).toBe(tl);
    expect([bl, br]).toEqual(['0px', '0px']); // the bottom is the window's edge
    // The title strip takes the corner too (nothing is clipped).
    expect((await corners('.topbar')).slice(0, 2)).toEqual([tl, tl]);
  }
  // A sticky: the same radius, all round.
  const paneRadius = (await corners('[data-testid="note-pane"]'))[0];
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.goto(`/sticky?id=${id}`);
  await expect(page.locator('.sticky')).toBeVisible();
  expect(await corners('.sticky')).toEqual([paneRadius, paneRadius, paneRadius, paneRadius]);
});

test('a list row is as tall as the formatting toolbar, on a phone and on a PC', async ({ page }) => {
  await createNote(page);
  const heights = async () => ({
    row: await rowSeen(page),
    bar: await page.locator('.toolbar').evaluate((el) => el.getBoundingClientRect().height),
  });
  for (const vp of [{ width: 412, height: 915 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(vp);
    const h = await heights();
    expect(Math.abs(h.row - h.bar)).toBeLessThan(0.5);
  }
});

test("the note's rounded corners show the list: it runs on under them, to its last row", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  for (let i = 0; i < 9; i++) await createNote(page);
  const geo = () =>
    page.evaluate(() => {
      const pane = document.querySelector('[data-testid="note-pane"]')!;
      const top = pane.getBoundingClientRect().top;
      const under = (x: number) => {
        const el = document.elementFromPoint(x, top + 1)!;
        return el.closest('.sidebar') ? 'list' : el.closest('[data-testid="note-pane"]') ? 'note' : 'neither';
      };
      const rows = [...document.querySelectorAll('.list > .item')];
      const last = rows[rows.length - 1];
      return {
        radius: parseFloat(getComputedStyle(pane).borderTopLeftRadius),
        // How far the list reaches under the note.
        tuck: document.querySelector('.sidebar')!.getBoundingClientRect().bottom - top,
        corners: [under(1), under(window.innerWidth - 2)],
        middle: under(window.innerWidth / 2),
        // The last row, as far as its contents go, against the note's top edge.
        lastRowEnd: last.getBoundingClientRect().bottom - parseFloat(getComputedStyle(last).paddingBottom) - top,
        // Its colour bar, against the foot of the corner.
        lastBarEnd: last.querySelector('.swatch')!.getBoundingClientRect().bottom - top,
      };
    });
  let g = await geo();
  expect(g.radius).toBeGreaterThan(10);
  expect(Math.abs(g.tuck - g.radius)).toBeLessThan(0.5);
  expect(g.corners).toEqual(['list', 'list']); // in the corners: the list, not the app's colour
  expect(g.middle).toBe('note');
  // At its end, the last row is in view whole, its colour bar on under the corner.
  await page.locator('.list').evaluate((el) => (el.scrollTop = el.scrollHeight));
  g = await geo();
  expect(Math.abs(g.lastRowEnd)).toBeLessThan(0.5);
  expect(Math.abs(g.lastBarEnd - g.radius)).toBeLessThan(0.5);
  // The scrollbar's thumb stops at the note too.
  await page.locator('.list').evaluate((el) => el.dispatchEvent(new Event('scroll')));
  const thumbEnd = await page.evaluate(
    () =>
      document.querySelector('.thumb')!.getBoundingClientRect().bottom -
      document.querySelector('[data-testid="note-pane"]')!.getBoundingClientRect().top
  );
  expect(Math.abs(thumbEnd)).toBeLessThan(1);

  // A banner between the list and the note: nothing of it goes under the note.
  await page.evaluate(() => {
    (window as unknown as { __nzStore: { syncStatus: string } }).__nzStore.syncStatus = 'error';
  });
  await expect(page.getByTestId('sync-error')).toBeVisible();
  expect(Math.abs((await geo()).tuck)).toBeLessThan(0.5);
  await page.evaluate(() => {
    (window as unknown as { __nzStore: { syncStatus: string } }).__nzStore.syncStatus = 'idle';
  });

  // Full screen there is no list: the note starts where it did.
  await page.getByTestId('note-fullscreen').click();
  expect(await page.getByTestId('note-pane').evaluate((el) => el.getBoundingClientRect().top)).toBe(0);

  // Beside the note nothing lies over the list.
  await page.setViewportSize({ width: 1280, height: 800 });
  await listLayout(page, 'side');
  const beside = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.list > .item')];
    return [getComputedStyle(document.querySelector('.list')!).paddingBottom, getComputedStyle(rows[rows.length - 1]).paddingBottom];
  });
  expect(beside).toEqual(['0px', '0px']);
});

test('a list with more below shades its bottom edge into the note; at the end it stops', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  const list = page.locator('.listbox');
  const line = () => page.locator('.sidebar').evaluate((el) => getComputedStyle(el).borderBottomColor);
  await createNote(page);
  await expect(list).not.toHaveClass(/more-below/); // one note: nothing to scroll
  const plain = await line();
  for (let i = 0; i < 7; i++) await createNote(page);
  await expect(list).toHaveClass(/more-below/);
  // Across the whole width, the scrollbar included.
  const shade = await list.evaluate((el) => {
    const a = getComputedStyle(el, '::after');
    return { position: a.position, width: parseFloat(a.width), box: el.getBoundingClientRect().width };
  });
  expect(shade.position).toBe('absolute');
  expect(Math.abs(shade.width - shade.box)).toBeLessThan(0.5);
  await page.locator('.list').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(list).not.toHaveClass(/more-below/);
  void plain;
});

test('the selected row fills with its note colour, grown out of the colour bar', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="sunflower"]').click();
  await createNote(page); // selected now; the sunflower note is not
  const [selected, other] = [page.getByTestId('note-item').nth(0), page.getByTestId('note-item').nth(1)];
  // What shows of the fill: from the row's left edge to the fill's right edge.
  const shown = (row: typeof selected) =>
    row.evaluate((el) => {
      const f = el.querySelector('[data-testid="note-fill"]')!.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return { w: f.right - r.left, row: r.width, bg: getComputedStyle(el.querySelector('[data-testid="note-fill"]')!).backgroundColor };
    });
  await page.waitForTimeout(400);
  expect(Math.round((await shown(other)).w)).toBe(10); // just the bar
  await other.getByTestId('note-pick').click();
  // It animates (a slide), even with reduced motion asked for.
  await page.waitForTimeout(80);
  const mid = (await shown(other)).w;
  expect(mid).toBeGreaterThan(10);
  expect(mid).toBeLessThan((await shown(other)).row - 1);
  await page.waitForTimeout(400);
  const f = await shown(other);
  expect(Math.abs(f.w - f.row)).toBeLessThan(0.5);
  expect(f.bg).toBe('rgb(240, 231, 194)'); // Sunflower
  expect(await other.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(69, 62, 33)'); // its ink
  expect(Math.round((await shown(selected)).w)).toBe(10);
});

test.describe('phone: one line of buttons down the right', () => {
  test.use({ viewport: { width: 412, height: 915 } });

  test("the header's +, each row's last button, the note's ⋯ and the toolbar's mic share a centre", async ({ page }) => {
    for (let i = 0; i < 8; i++) await createNote(page); // enough to scroll the list
    await page.getByTestId('note-item').first().getByTestId('note-pin').click(); // a row with a tuck button too
    const cx = async (l: ReturnType<Page['locator']>) => {
      const b = (await l.boundingBox())!;
      return b.x + b.width / 2;
    };
    const line = await cx(page.getByTestId('new-note'));
    expect(Math.abs((await cx(page.getByTestId('note-more'))) - line)).toBeLessThan(0.5);
    expect(Math.abs((await cx(page.getByTestId('fmt-record'))) - line)).toBeLessThan(0.5);
    const rows = page.getByTestId('note-item');
    for (let i = 0; i < 3; i++) {
      const last = rows.nth(i).locator('button').last();
      expect(Math.abs((await cx(last)) - line)).toBeLessThan(0.5);
    }
    // The list's scrollbar floats over the rows instead of taking width.
    const [row, box] = await Promise.all([rows.first().boundingBox(), page.locator('.listbox').boundingBox()]);
    expect(Math.abs(row!.x + row!.width - (box!.x + box!.width))).toBeLessThan(0.5);
    await expect(page.locator('.thumb')).toHaveCount(1);
  });

  test('the list starts right under the header, which is as tall as the toolbar', async ({ page }) => {
    await createNote(page);
    const [head, row, bar] = await Promise.all([
      page.locator('.head').boundingBox(),
      page.getByTestId('note-item').first().boundingBox(),
      page.locator('.toolbar').boundingBox(),
    ]);
    expect(Math.abs(row!.y - (head!.y + head!.height))).toBeLessThan(0.5);
    expect(Math.abs(head!.height - bar!.height)).toBeLessThan(0.5);
  });

  test("under Android's status bar: the header's colour, with a note full screen too", async ({ page }) => {
    await page.evaluate(() => document.documentElement.style.setProperty('--safe-top', '24px'));
    await createNote(page);
    const [appBg, panel] = await Promise.all([
      page.locator('main.app').evaluate((el) => getComputedStyle(el).backgroundColor),
      page.locator('.sidebar').evaluate((el) => getComputedStyle(el).backgroundColor),
    ]);
    expect(appBg).toBe(panel);
    await page.getByTestId('note-fullscreen').click();
    await expect(page.locator('main.app')).toHaveClass(/note-open/);
    // The note starts under the status bar, so its rounded top shows; its
    // title bar is as tall as anywhere else.
    const pane = (await page.getByTestId('note-pane').boundingBox())!;
    expect(pane.y).toBe(24);
    const pad = await page.locator('.topbar').evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
    expect(pad).toBe(6); // the edge alone
  });

  test("the system bars' icons: the app's theme above, a full-screen note's below", async ({ page }) => {
    // The Android bridge, stood in for: it records what the page asks for.
    await page.addInitScript(() => {
      const calls: [boolean, boolean][] = [];
      (window as unknown as Record<string, unknown>).__bars = calls;
      (window as unknown as Record<string, unknown>).NotezzzAndroid = {
        safeTop: () => 24,
        safeBottom: () => 0,
        setDarkTheme: () => {},
        setBars: (status: boolean, nav: boolean) => calls.push([status, nav]),
      };
    });
    await page.reload();
    const last = () => page.evaluate(() => (window as unknown as { __bars: [boolean, boolean][] }).__bars.at(-1));
    await createNote(page);
    await menu(page, 'color');
    await page.locator('[data-testid="palette-chip"][title="Black"]').click();
    await page.keyboard.press('Escape');
    await expect.poll(last).toEqual([false, false]); // split view: the light theme all round
    await page.getByTestId('note-fullscreen').click();
    // Full screen: the strip above is still the app's (white, dark icons);
    // below is the black note's toolbar (light icons).
    await expect.poll(last).toEqual([false, true]);
  });
});

test('while recording, the mic button stays red even under the pointer (a phone keeps :hover after a tap)', async ({ page }) => {
  await createNote(page);
  const rec = page.getByTestId('fmt-record');
  await rec.click();
  await expect(rec).toHaveAttribute('aria-pressed', 'true');
  await rec.hover();
  const [bg, danger] = await Promise.all([
    rec.evaluate((el) => getComputedStyle(el).backgroundColor),
    page.evaluate(() => {
      const d = document.createElement('div');
      d.style.color = 'var(--app-danger)';
      document.body.append(d);
      const c = getComputedStyle(d).color;
      d.remove();
      return c;
    }),
  ]);
  expect(bg).toBe(danger);
  await rec.click(); // stop
});

test('the toolbar: no numbered list, no ⋯; recording shows red with no seconds', async ({ page }) => {
  await createNote(page);
  await expect(page.getByTestId('fmt-ordered')).toHaveCount(0);
  await expect(page.getByTestId('fmt-more')).toHaveCount(0);
  for (const id of ['fmt-underline', 'fmt-strike', 'fmt-size']) await expect(page.getByTestId(id)).toBeVisible();
  const rec = page.getByTestId('fmt-record');
  const w = (await rec.boundingBox())!.width;
  await rec.click();
  await expect(rec).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(1200);
  expect(await rec.innerText()).toBe(''); // the icon only
  expect(Math.round((await rec.boundingBox())!.width)).toBe(Math.round(w)); // still one button
  await rec.click();
});

test('a horizontal line is the ink at half strength', async ({ page }) => {
  await createNote(page);
  const pm = page.locator('.ProseMirror');
  await pm.click();
  await page.keyboard.type('above');
  await page.keyboard.press('Enter');
  await page.keyboard.type('---');
  await expect(pm.locator('hr')).toHaveCount(1);
  const c = await pm.locator('hr').evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(c).toMatch(/rgba?\(.*0\.5\)|color\(srgb .* \/ 0\.5\)/);
});

test('checklist boxes follow the text size and the button shape', async ({ page }) => {
  await createNote(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('milk');
  await page.getByTestId('fmt-checklist').click();
  const box = await page.locator('.ProseMirror input[type=checkbox]').evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { w: r.width, font: parseFloat(cs.fontSize), radius: parseFloat(cs.borderTopLeftRadius), border: cs.borderTopStyle };
  });
  expect(box.w).toBeGreaterThan(18); // 0.9em of the 22px text, not the browser's 13px
  expect(Math.abs(box.w - box.font * 0.9)).toBeLessThan(0.6);
  expect(box.radius / box.w).toBeGreaterThan(0.2);
  expect(box.border).toBe('none');
});

test('a dropped connection is retried quietly; only lasting trouble is said, in words', async ({ page }) => {
  await createNote(page);
  const sync = () => page.evaluate(() => (window as unknown as { __nzSyncNow: () => Promise<void> }).__nzSyncNow());
  await page.evaluate(() => localStorage.setItem('notezzz:test:failLoads', '1'));
  // A blip: several failures within seconds say nothing (the grace is 45s).
  for (let i = 0; i < 4; i++) await sync();
  await expect(page.getByTestId('sync-error')).toHaveCount(0);
  // Lasting trouble (grace shortened for the test): said, in words.
  await page.evaluate(() => localStorage.setItem('notezzz:test:offlineGrace', '0'));
  await sync();
  await expect(page.getByTestId('sync-error')).toBeVisible();
  await expect(page.getByTestId('sync-error')).toContainText("Can't reach Google Drive");
  await expect(page.getByTestId('sync-error')).not.toContainText('signal timed out');
  // Back: it retries by itself (no Reconnect) and the message goes.
  await page.evaluate(() => localStorage.removeItem('notezzz:test:failLoads'));
  await expect(page.getByTestId('sync-error')).toHaveCount(0, { timeout: 12_000 });
});

test.describe('phone: the text size steps', () => {
  test.use({ viewport: { width: 412, height: 915 } });

  test('two buttons like the toolbar\'s, plus over minus, over the size button', async ({ page }) => {
    await createNote(page);
    const pm = page.locator('.ProseMirror');
    await pm.click();
    await page.keyboard.type('amplify this word');
    await page.keyboard.press('Shift+ControlOrMeta+ArrowLeft');
    await page.getByTestId('fmt-size').click();
    const menu = page.getByTestId('size-menu');
    await expect(menu).toBeVisible();
    const [m, bar, tt, down, up, bold] = await Promise.all([
      menu.boundingBox(),
      page.locator('.toolbar').boundingBox(),
      page.getByTestId('fmt-size').boundingBox(),
      page.getByTestId('size-down').boundingBox(),
      page.getByTestId('size-up').boundingBox(),
      page.getByTestId('fmt-bold').boundingBox(),
    ]);
    // Clear of the toolbar, on the screen, centred on its button.
    expect(m!.y + m!.height).toBeLessThanOrEqual(bar!.y);
    expect(m!.x).toBeGreaterThanOrEqual(0);
    expect(m!.x + m!.width).toBeLessThanOrEqual(412);
    expect(Math.abs(m!.x + m!.width / 2 - (tt!.x + tt!.width / 2))).toBeLessThanOrEqual(1);
    // Plus on top, minus under it, in line with the size button; each a
    // toolbar button, with nothing else in the balloon.
    for (const b of [down!, up!]) {
      expect(Math.round(b.width)).toBe(Math.round(bold!.width));
      expect(Math.round(b.height)).toBe(Math.round(bold!.height));
      expect(Math.abs(b.x - tt!.x)).toBeLessThanOrEqual(1);
    }
    expect(up!.y + up!.height).toBeLessThanOrEqual(down!.y);
    expect(m!.width).toBeLessThan(2 * bold!.width);
    expect(m!.height).toBeLessThan(3 * bold!.height);
    await page.getByTestId('size-up').click();
    await expect(page.locator('.ProseMirror span[style*="font-size"]')).toHaveText('word');
  });

  test('settings fill the screen', async ({ page }) => {
    await page.getByTestId('open-settings').click();
    const p = (await page.locator('.panel').boundingBox())!;
    expect(Math.round(p.width)).toBe(412);
    expect(Math.round(p.height)).toBe(915);
  });
});

test('sign-in: the logo and Google’s own button', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.gate .nz-logo')).toBeVisible();
  const g = page.locator('.google');
  await expect(g).toContainText('Sign in with Google');
  await expect(g.locator('svg path[fill="#4285F4"]')).toHaveCount(1);
  expect(await g.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)');
});

test('the list shows a pin only on pinned notes, as a plain icon', async ({ page }) => {
  await createNote(page);
  await createNote(page);
  const rows = page.getByTestId('note-item');
  const pinOf = (i: number) => rows.nth(i).getByTestId('note-pin');
  await page.mouse.move(5, 790); // away from the list
  expect(await pinOf(1).evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
  await pinOf(1).click({ force: true });
  await expect(pinOf(1)).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(5, 790);
  const on = await pinOf(1).evaluate((el) => ({ o: getComputedStyle(el).opacity, bg: getComputedStyle(el).backgroundColor }));
  expect(on.o).toBe('1');
  expect(on.bg).toBe('rgba(0, 0, 0, 0)'); // no filled tile: a long pinned list stays light
});

test('right-click on a row: pin and archive without opening the note', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Errands');
  const row = page.getByTestId('note-item').first();
  await row.click({ button: 'right' });
  await expect(page.getByTestId('row-menu')).toBeVisible();
  await page.getByTestId('row-menu-pin').click();
  await expect(row.getByTestId('note-pin')).toHaveAttribute('aria-pressed', 'true');
  await row.click({ button: 'right' });
  await page.getByTestId('row-menu-archive').click();
  await expect(page.getByTestId('note-item')).toHaveCount(0);
});

test('a dark note keeps a visible title strip; long lines stop near 70 characters', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="black"]').click();
  const strip = await page.locator('.topbar').evaluate((el) => getComputedStyle(el).boxShadow);
  expect(strip).toContain('255, 255, 255');
  const pad = await page.locator('.ProseMirror').evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
  expect(pad).toBeGreaterThan(100);
});

test('the sticky header: add, pinned, tuck and ⋯ (colour and transparency inside)', async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500);
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.goto(`/sticky?id=${id}`);
  await expect(page.getByTestId('sticky-unpin')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('sticky-more').click();
  await expect(page.getByTestId('sticky-color')).toBeVisible();
  await expect(page.getByTestId('sticky-opacity')).toBeVisible();
  await page.getByTestId('sticky-color').click();
  await expect(page.getByTestId('palette-chip').first()).toBeVisible();
});

test('a sticky archives its note from the ⋯ menu: archived, unpinned, out of the list', async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'put away');
  await page.waitForTimeout(500);
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.goto(`/sticky?id=${id}`);
  await page.getByTestId('sticky-more').click();
  await page.getByTestId('sticky-archive').click();
  await expect(page.locator('.smenu')).toHaveCount(0);
  await expect
    .poll(async () => page.evaluate((k) => JSON.parse(localStorage.getItem(k)!), `notezzz:note:${id}`))
    .toMatchObject({ archived: true, pinned: false });
  await page.goto('/');
  await expect(page.getByTestId('note-item')).toHaveCount(0);
});

test("undo and redo from the note's ⋯ menu", async ({ page }) => {
  await createNote(page);
  await typeInEditor(page, 'first');
  await page.waitForTimeout(600); // a separate history step
  await page.keyboard.type(' second');
  await expect(page.locator('.ProseMirror')).toContainText('first second');
  await page.getByTestId('note-more').click();
  await page.getByTestId('menu-undo').click();
  await expect(page.locator('.ProseMirror')).not.toContainText('second');
  await expect(page.getByTestId('note-menu')).toBeVisible(); // stays open for another step
  await page.getByTestId('menu-redo').click();
  await expect(page.locator('.ProseMirror')).toContainText('first second');
});

test('no tap flash; a quiet search box; no line between list and note', async ({ page }) => {
  await createNote(page);
  expect(await page.getByTestId('note-pick').first().evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-tap-highlight-color'))).toBe('rgba(0, 0, 0, 0)');
  await page.getByTestId('search-toggle').click();
  const s = await page.locator('.search').evaluate((el) => getComputedStyle(el).borderTopStyle);
  expect(s).toBe('none');
  expect(await page.locator('.sidebar').evaluate((el) => getComputedStyle(el).borderBottomStyle)).toBe('none');
});

test('a voice memo: selected, its play tile fills the player and Delete appears', async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const k = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const n = JSON.parse(localStorage.getItem(k)!);
    n.contentHtml = '<p>memo:</p><audio src="data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA="></audio><p>after</p>';
    localStorage.setItem(k, JSON.stringify(n));
  });
  await page.goto('/?local');
  const player = page.locator('.nz-audio');
  await expect(player).toHaveCount(1);
  const tile = () => player.evaluate((el) => parseFloat(getComputedStyle(el, '::before').width));
  const btn = (await page.locator('.nz-audio-play').boundingBox())!.width;
  expect(Math.abs((await tile()) - btn)).toBeLessThan(0.5);
  await expect(page.locator('.nz-audio-del')).toBeHidden();
  await player.locator('.nz-audio-time').click(); // tapping the player selects it
  await expect(player).toHaveClass(/selected/);
  await page.waitForTimeout(400);
  expect(await player.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
  expect(Math.abs((await tile()) - (await player.boundingBox())!.width)).toBeLessThan(1);
  await page.locator('.nz-audio-del').click();
  await expect(page.locator('.nz-audio')).toHaveCount(0);
  await expect(page.locator('.ProseMirror')).toContainText('after');
});

test('the draw pad sits over everything, its swatches all visible, its bar never scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  for (let i = 0; i < 9; i++) await page.getByTestId('new-note').click(); // a list long enough to shade
  await expect(page.locator('.listbox')).toHaveClass(/more-below/);
  await page.getByTestId('fmt-draw').click();
  const surface = page.getByTestId('draw-surface');
  await expect(surface).toBeVisible();
  // Nothing from the list paints over the pad.
  const shadeBox = (await page.locator('.listbox').boundingBox())!;
  const topAt = await page.evaluate(([x, y]) => (document.elementFromPoint(x, y) as HTMLElement).closest('.pad') !== null, [200, shadeBox.y + shadeBox.height - 4]);
  expect(topAt).toBe(true);
  expect(await page.locator('.listbox').evaluate((el) => getComputedStyle(el, '::after').zIndex)).toBe('auto');
  // Every swatch has a ring; the bar fits without scrolling.
  const rings = await page.locator('.pad .dot').evaluateAll((els) => els.map((e) => getComputedStyle(e).boxShadow));
  for (const r of rings) expect(r).toContain('inset');
  const bar = await page.locator('.pad .bar').evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(bar).toBeLessThanOrEqual(1);
});

test('the size balloon: white on a dark note, the menu panel on a light note in the dark theme', async ({ page }) => {
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-theme').locator('[data-value="dark"]').click();
  await page.getByTestId('settings-close').click();
  await createNote(page);
  const bg = async () => {
    await menu(page, 'size');
    const c = await page.locator('.sizepanel').evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.keyboard.press('Escape');
    await page.mouse.click(5, 790);
    return c;
  };
  expect(await bg()).not.toBe('rgb(255, 255, 255)'); // Paper is light: the dark panel
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="black"]').click();
  expect(await bg()).toBe('rgb(255, 255, 255)');
});

test("a phone keyboard's Backspace (an input event, not a key) selects, then deletes a voice memo", async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const k = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const n = JSON.parse(localStorage.getItem(k)!);
    n.contentHtml = '<audio src="data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA="></audio><p>after</p>';
    localStorage.setItem(k, JSON.stringify(n));
  });
  await page.goto('/?local');
  await expect(page.locator('.nz-audio')).toHaveCount(1);
  // Caret at the start of "after", as a tap would leave it.
  await page.locator('.ProseMirror p').click({ position: { x: 1, y: 5 } });
  await page.keyboard.press('Home');
  const androidBackspace = () =>
    page.locator('.ProseMirror').evaluate((el) =>
      el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }))
    );
  await androidBackspace();
  await expect(page.locator('.nz-audio')).toHaveClass(/selected/); // first press: selected
  await androidBackspace();
  await expect(page.locator('.nz-audio')).toHaveCount(0); // second: gone
  await expect(page.locator('.ProseMirror')).toContainText('after');
});


test("in the note's ⋯ menu, Redo sits beneath Undo", async ({ page }) => {
  await createNote(page);
  await page.getByTestId('note-more').click();
  const [u, r] = await Promise.all([page.getByTestId('menu-undo').boundingBox(), page.getByTestId('menu-redo').boundingBox()]);
  expect(Math.round(r!.x)).toBe(Math.round(u!.x));
  expect(r!.y).toBeGreaterThan(u!.y + u!.height - 1);
});

test('draw pad swatches are buttons: same size and corner, the chosen one checked', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 }); // the phone layout had its own, smaller sizes
  await createNote(page);
  await page.getByTestId('fmt-draw').click();
  const dots = page.locator('.pad .dot');
  const [d, sz, op] = await Promise.all([
    dots.first().boundingBox(),
    page.locator('.pad .sz').first().boundingBox(),
    page.getByTestId('tool-pen').boundingBox(),
  ]);
  const btn = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.pad .op')!).width));
  for (const b of [d, sz, op]) {
    expect(Math.abs(b!.width - btn)).toBeLessThan(0.5);
    expect(Math.abs(b!.height - btn)).toBeLessThan(0.5);
  }
  expect(btn).toBeGreaterThan(33); // --btn on a 412px phone, not the old 22-32px
  const r = await dots.first().evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) / el.getBoundingClientRect().width);
  expect(r).toBeGreaterThan(0.2);
  expect(r).toBeLessThan(0.27);
  await expect(page.locator('.pad .dot[aria-pressed="true"] svg')).toHaveCount(1);
  await dots.nth(2).click();
  await expect(dots.nth(2).locator('svg')).toHaveCount(1);
  await expect(page.locator('.pad .dot svg')).toHaveCount(1);
});

test('a link in a note opens outside the app; the app stays where it was', async ({ page, context }) => {
  await context.route('https://example.org/**', (r) => r.fulfill({ status: 200, body: 'elsewhere' }));
  await createNote(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const k = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const n = JSON.parse(localStorage.getItem(k)!);
    n.contentHtml = '<p>see <a href="https://example.org/post/1">this post</a></p>';
    localStorage.setItem(k, JSON.stringify(n));
  });
  await page.goto('/?local');
  const before = page.url();
  const [popup] = await Promise.all([context.waitForEvent('page'), page.locator('.ProseMirror a').click()]);
  expect(popup.url()).toContain('example.org/post/1');
  expect(page.url()).toBe(before); // the app itself never navigated
  await expect(page.getByTestId('note-pane')).toBeVisible();
});


test.describe('phone: buttons line up in columns', () => {
  test.use({ viewport: { width: 412, height: 915 } });

  test("header, a pinned row and the note's title bar share their button columns", async ({ page }) => {
    await createNote(page);
    await page.getByTestId('pane-pin').click(); // pinned: the row gets pin + tuck, the note pin + tuck + ⋯
    const cx = async (l: ReturnType<Page['locator']>) => {
      const b = (await l.boundingBox())!;
      return b.x + b.width / 2;
    };
    const row = page.getByTestId('note-item').first();
    const cols = {
      right: [page.getByTestId('new-note'), row.getByTestId('note-tuck'), page.getByTestId('note-more')],
      second: [page.getByTestId('open-settings'), row.getByTestId('note-pin'), page.getByTestId('pane-tuck')],
      third: [page.getByTestId('search-toggle'), page.getByTestId('pane-pin')],
    };
    for (const [name, list] of Object.entries(cols)) {
      const xs = await Promise.all(list.map(cx));
      for (const x of xs) expect(Math.abs(x - xs[0]), name).toBeLessThan(0.5);
    }
  });
});

test('list beside the note: no line or seam between them', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 }); // 30% = 409.8px
  await createNote(page);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-layout').locator('[data-value="side"]').click();
  await page.getByTestId('settings-close').click();
  const [side, pane] = await Promise.all([page.locator('.sidebar').boundingBox(), page.getByTestId('note-pane').boundingBox()]);
  expect(Number.isInteger(side!.width)).toBe(true);
  expect(pane!.x).toBe(side!.x + side!.width);
  expect(await page.locator('.sidebar').evaluate((el) => getComputedStyle(el).borderRightStyle)).toBe('none');
});


test('a new sticky (Windows) opens big enough to show the whole toolbar and header', async ({ page }) => {
  const { STICKY_SIZE } = await import('../src/lib/desktop');
  await createNote(page);
  await page.getByTestId('title-input').fill('Groceries for the weekend');
  await page.waitForTimeout(500);
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.setViewportSize({ width: STICKY_SIZE.w, height: STICKY_SIZE.h });
  await page.goto(`/sticky?id=${id}`);
  const tb = page.locator('.toolbar');
  await expect(tb).toBeVisible();
  expect(await tb.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const mic = (await page.getByTestId('fmt-record').boundingBox())!;
  expect(mic.x + mic.width).toBeLessThanOrEqual(STICKY_SIZE.w);
  await expect(page.getByTestId('sticky-more')).toBeInViewport();
});

test('the list stays newest first: editing an older note or reloading never moves it', async ({ page }) => {
  for (const t of ['Oldest', 'Middle', 'Newest']) {
    await page.getByTestId('new-note').click();
    await page.getByTestId('title-input').fill(t);
    await page.waitForTimeout(30);
  }
  const order = () => page.getByTestId('note-title').allTextContents();
  expect(await order()).toEqual(['Newest', 'Middle', 'Oldest']);
  await page.getByTestId('note-item').filter({ hasText: 'Oldest' }).getByTestId('note-pick').click();
  await typeInEditor(page, 'edited later');
  await page.waitForTimeout(600);
  await syncAndSettle(page);
  expect(await order()).toEqual(['Newest', 'Middle', 'Oldest']);
  // A cold start with nothing cached on screen still lands newest first.
  await page.goto('/?local');
  await expect(page.getByTestId('note-item')).toHaveCount(3);
  expect(await order()).toEqual(['Newest', 'Middle', 'Oldest']);
});

test('a note with a reminder shows a small alarm in the list', async ({ page }) => {
  await createNote(page);
  await createNote(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const k = Object.keys(localStorage).filter((k) => k.startsWith('notezzz:note:'))[0];
    const n = JSON.parse(localStorage.getItem(k)!);
    n.remindAt = Date.now() + 86_400_000;
    localStorage.setItem(k, JSON.stringify(n));
  });
  await page.goto('/?local');
  await expect(page.getByTestId('note-item')).toHaveCount(2);
  await expect(page.getByTestId('note-alarm')).toHaveCount(1);
});

test('Paper: Daylight on a paper texture with light wear', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('theme-pick').filter({ hasText: 'Paper' }).click();
  await page.getByTestId('settings-close').click();
  const layer = await page.getByTestId('note-pane').evaluate((el) => {
    const a = getComputedStyle(el, '::after');
    return { img: a.backgroundImage, blend: a.mixBlendMode };
  });
  expect(layer.img).toContain('textures/paper.webp'); // a real texture, not noise
  expect(layer.blend).toBe('hard-light');
  expect(await page.getByTestId('note-pane').evaluate((el) => getComputedStyle(el).backgroundImage)).toContain(
    'radial-gradient(' // the aged edges, on the note's own surface
  );
  const res = await page.request.get(layer.img.match(/url\("(.*)"\)/)![1]);
  expect(res.ok()).toBe(true);
});

test('Mono: the app in black and white only, the note keeps its colour', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="sunflower"]').click();
  await page.getByTestId('open-settings').click();
  await page.getByTestId('theme-pick').filter({ hasText: 'Mono' }).click();
  await page.getByTestId('settings-close').click();
  await expect(page.locator('html')).toHaveAttribute('data-ui', 'mono');
  const bw = /^rgba?\((0, 0, 0|255, 255, 255)(, 1)?\)$|^rgba\(0, 0, 0, 0\)$/;
  const colours = await page.evaluate(() => {
    const cs = (s: string, p: string) => getComputedStyle(document.querySelector(s)!).getPropertyValue(p);
    return [
      cs('.sidebar', 'background-color'),
      cs('.head', 'color'),
      cs('[data-testid="new-note"]', 'background-color'),
      cs('[data-testid="open-settings"]', 'color'),
    ];
  });
  for (const c of colours) expect(c).toMatch(bw);
  // The note is still the note's colour.
  expect(await page.getByTestId('note-pane').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(240, 231, 194)');
  // And it goes away with the theme.
  await page.getByTestId('open-settings').click();
  await page.getByTestId('theme-pick').filter({ hasText: 'Daylight' }).click();
  await page.getByTestId('settings-close').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-ui', 'mono');
});

test('Mono draws no divider lines', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('theme-pick').filter({ hasText: 'Mono' }).click();
  await page.getByTestId('settings-close').click();
  const line = await page.locator('.head').evaluate((el) => getComputedStyle(el).borderBottomColor);
  expect(line).toBe('rgba(0, 0, 0, 0)');
});

test.describe('phone: the alarm sits in a button column', () => {
  test.use({ viewport: { width: 412, height: 915 } });

  test("a pinned row's alarm lines up with the header's search button", async ({ page }) => {
    await createNote(page);
    await page.getByTestId('pane-pin').click();
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const k = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
      const n = JSON.parse(localStorage.getItem(k)!);
      n.remindAt = Date.now() + 86_400_000;
      localStorage.setItem(k, JSON.stringify(n));
    });
    await page.goto('/?local');
    const [alarm, search] = await Promise.all([
      page.getByTestId('note-alarm').boundingBox(),
      page.getByTestId('search-toggle').boundingBox(),
    ]);
    expect(Math.abs(alarm!.x + alarm!.width / 2 - (search!.x + search!.width / 2))).toBeLessThan(0.5);
  });
});

test("another account's cached notes are never shown, and are cleared", async ({
  page,
}) => {
  // Restarting on mobile after the token has aged out: the renewal happens in
  // the background, and when it fails the app used to jump to the full
  // sign-in screen -- over notes it could already show. Sign-in belongs
  // behind a deliberate tap, not in front of the notes.
  await page.addInitScript(() => {
    localStorage.setItem('notezzz:hasAuthed', '1');
    localStorage.setItem('notezzz:tok', JSON.stringify({ t: 'stale', e: Date.now() + 3_600_000 }));
    localStorage.setItem('notezzz:acct', 'me@example.com');
    localStorage.setItem('notezzz:cache:account', 'someone-else@example.com'); // NOT this account's
    localStorage.setItem(
      'notezzz:cache:notes',
      JSON.stringify([
        {
          id: 'cached-1',
          title: 'From yesterday',
          contentHtml: '<p>still here</p>',
          paletteId: 'paper',
          fontSize: 18,
          pinned: false,
          opacity: 1,
          win: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ])
    );
  });
  // Stand in for Google Identity Services reporting an interrupted silent
  // renewal -- what actually happens when the session has aged out and
  // background code (no user gesture) asks for a token.
  await page.addInitScript(() => {
    (window as unknown as { google: unknown }).google = {
      accounts: {
        oauth2: {
          initTokenClient: (cfg: { error_callback?: (e: unknown) => void }) => ({
            requestAccessToken: () =>
              setTimeout(() => cfg.error_callback?.({ type: 'popup_closed_by_user' }), 10),
          }),
        },
      },
    };
  });
  await page.route('**://www.googleapis.com/**', (r) =>
    r.fulfill({ status: 401, body: '{"error":"invalid_credentials"}' })
  );

  await page.goto('/');
  // Signed in as me@example.com: the other account's note never appears...
  await page.waitForTimeout(1500);
  await expect(page.getByText('From yesterday')).toHaveCount(0);
  // ...and its copy is gone from this device.
  expect(await page.evaluate(() => localStorage.getItem('notezzz:cache:notes'))).toBeNull();
});

test('the custom lightness slider reaches pure black and pure white', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  const light = page.getByTestId('custom-light');
  await light.fill('0');
  await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', 'custom:#000000');
  await light.fill('100');
  await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', 'custom:#ffffff');
});

test('Mono: no outlines on menus, balloons or fields', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('theme-pick').filter({ hasText: 'Mono' }).click();
  await page.getByTestId('settings-close').click();
  await page.getByTestId('note-more').click();
  const edge = await page.getByTestId('note-menu').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { shadow: cs.boxShadow, border: cs.borderTopStyle };
  });
  expect(edge.shadow).toBe('none');
  expect(edge.border).toBe('none');
  // Fields too: the search box has no ring, light or dark.
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 790);
  await page.getByTestId('search-toggle').click();
  const field = await page.locator('.search').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { shadow: cs.boxShadow, border: cs.borderTopStyle };
  });
  expect(field.shadow).toBe('none');
  expect(field.border).toBe('none');
});

test('colours and patterns share the five slots; a slot editor sets background and dots, black to white', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await expect(page.getByTestId('pattern-empty')).toHaveCount(5);
  // A custom colour saved goes into the first free slot.
  await page.getByTestId('custom-hue').fill('200');
  await page.getByTestId('save-color').click();
  await expect(page.getByTestId('saved-color')).toHaveCount(1);
  await expect(page.getByTestId('pattern-empty')).toHaveCount(4);
  // A new slot: dots in one colour, a pure black background.
  await page.getByTestId('pattern-empty').first().click();
  const cells = page.getByTestId('pat-cell');
  await cells.nth(0).click();
  await cells.nth(9).click();
  await page.getByTestId('pat-which-ink').click();
  await page.getByTestId('pat-light').fill('100'); // white dots
  await page.getByTestId('pat-which-bg').click();
  await page.getByTestId('pat-light').fill('0'); // black background
  await page.getByTestId('pat-save').click();
  const pane = page.getByTestId('note-pane');
  await expect(pane).toHaveAttribute('data-palette', 'upat:1');
  const slot = await page.evaluate(() => JSON.parse(localStorage.getItem('notezzz:settings')!).customPatterns[1]);
  expect(slot.bg).toBe('#000000');
  expect(slot.ink).toBe('#ffffff');
  // The title bar is the background exactly (no darkening) and no tint strip.
  const bar = await pane.locator('.topbar').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, shadow: cs.boxShadow };
  });
  expect(bar.bg).toBe('rgb(0, 0, 0)');
  expect(bar.shadow).toBe('none');
  // A slot saved with no dots is a plain colour.
  await menu(page, 'color');
  await page.getByTestId('pattern-empty').first().click();
  await page.getByTestId('pat-which-bg').click();
  await page.getByTestId('pat-light').fill('100');
  await page.getByTestId('pat-save').click();
  await expect(pane).toHaveAttribute('data-palette', 'custom:#ffffff');
});

test("a pattern note's title bar shows the same colours as its list row", async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="pattern:bricks"]').click();
  await page.mouse.click(5, 790);
  const [bar, fill] = await Promise.all([
    page.locator('.topbar').evaluate((el) => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, img: cs.backgroundImage, shadow: cs.boxShadow };
    }),
    page.getByTestId('note-fill').first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, img: cs.backgroundImage };
    }),
  ]);
  expect(bar.bg).toBe(fill.bg);
  expect(bar.img).toBe(fill.img);
  expect(bar.shadow).toBe('none');
});

test('the second pattern is teal now', async ({ page }) => {
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="pattern:stripes"]').click();
  expect(await page.getByTestId('note-pane').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(194, 240, 236)');
});

test.describe('phone: the note title bar and a list row are the same height', () => {
  test.use({ viewport: { width: 412, height: 915 } });
  test('equal heights', async ({ page }) => {
    await createNote(page);
    const h = {
      row: await rowSeen(page),
      topbar: await page.locator('.topbar').evaluate((el) => el.getBoundingClientRect().height),
    };
    expect(Math.abs(h.row - h.topbar)).toBeLessThan(0.5);
  });
});

test('a small window keeps list rows full height, in columns too', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 450 });
  for (let i = 0; i < 14; i++) await page.getByTestId('new-note').click();
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-layout').locator('[data-value="top"]').click();
  await page.getByTestId('set-columns').selectOption('2');
  await page.getByTestId('settings-close').click();
  const [row, bar] = await Promise.all([
    page.getByTestId('note-item').first().boundingBox(),
    page.locator('.toolbar').boundingBox(),
  ]);
  expect(Math.abs(row!.height - bar!.height)).toBeLessThan(0.5);
});

test('patterns animate even when the system asks for reduced motion; Settings can still them', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); // what Windows' "animation effects: off" reports
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="pattern:checker"]').click();
  const pos = () => page.locator('.topbar').evaluate((el) => getComputedStyle(el).backgroundPosition);
  // Moving: a pixel at a time, a few times a second.
  const seen = new Set<string>();
  for (let i = 0; i < 8; i++) {
    seen.add(await pos());
    await page.waitForTimeout(150);
  }
  expect(seen.size).toBeGreaterThan(2);
  for (const p of seen) expect(p).toMatch(/^\d+px \d+px$/); // whole pixels
  await page.getByTestId('open-settings').click();
  await page.getByTestId('set-animate').uncheck();
  await page.getByTestId('settings-close').click();
  const still = await pos();
  await page.waitForTimeout(700);
  expect(await pos()).toBe(still);
});


test("a sticky's ⋯ menu has undo and redo", async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500); // per-note save debounce
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.goto(`/sticky?id=${id}`);
  const ed = page.locator('.ProseMirror');
  await ed.click();
  await page.keyboard.type('typed on a sticky');
  await page.getByTestId('sticky-more').click();
  await expect(page.getByTestId('sticky-redo')).toBeDisabled();
  await page.getByTestId('sticky-undo').click();
  await expect(ed).not.toContainText('typed on a sticky');
  await page.getByTestId('sticky-redo').click(); // the menu stays open
  await expect(ed).toContainText('typed on a sticky');
});

test('format buttons leave the focus in the text, so no keystroke falls between', async ({ page }) => {
  await createNote(page);
  const ed = page.locator('.ProseMirror');
  await ed.click();
  await ed.evaluate((el) => {
    (window as unknown as { blurs: number }).blurs = 0;
    el.addEventListener('focusout', () => (window as unknown as { blurs: number }).blurs++);
  });
  for (const b of ['fmt-bold', 'fmt-italic', 'fmt-underline', 'fmt-strike', 'fmt-bullet', 'fmt-checklist']) {
    await page.getByTestId(b).click();
  }
  expect(await page.evaluate(() => (window as unknown as { blurs: number }).blurs)).toBe(0);
});

test('a due reminder on a note already pinned brings it out of its tuck', async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Water the plants');
  await page.waitForTimeout(600); // save debounce
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    const note = JSON.parse(localStorage.getItem(key)!);
    Object.assign(note, { pinned: true, tucked: true, remindAt: Date.now() - 1000, updatedAt: Date.now() + 60_000 });
    localStorage.setItem(key, JSON.stringify(note));
  });
  await syncAndSettle(page);
  await expect(page.getByTestId('note-remind')).toHaveCount(1);
  await page.evaluate(() => (window as unknown as { __nzFireReminders: () => void }).__nzFireReminders());
  await expect(page.getByTestId('note-remind')).toHaveCount(0);
  await page.waitForTimeout(600);
  const stored = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
    return JSON.parse(localStorage.getItem(key)!);
  });
  expect(stored.pinned).toBe(true);
  expect(stored.tucked).toBe(false);
  expect(stored.remindAt).toBeUndefined();
});

test('turning arrows beside the logo while a sync is under way, not for a blink', async ({ page }) => {
  await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
  const pull = (on: boolean) => page.evaluate((v) => (window as unknown as { __nzPulling: (on: boolean) => void }).__nzPulling(v), on);
  // A quick one never shows them.
  await pull(true);
  await page.waitForTimeout(100);
  await pull(false);
  await page.waitForTimeout(400);
  await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
  // A longer one does, turning, beside the logo.
  await pull(true);
  const arrows = page.getByTestId('sync-arrows');
  await expect(arrows).toBeVisible();
  expect(await arrows.evaluate((el) => getComputedStyle(el).animationName)).toMatch(/sync-turn$/);
  const [logo, a] = await Promise.all([
    page.locator('.brand svg').first().boundingBox(),
    arrows.boundingBox(),
  ]);
  expect(a!.x).toBeGreaterThan(logo!.x + logo!.width - 1);
  await pull(false);
  await expect(arrows).toHaveCount(0);
});

test("tapping a note's reminder opens that note, full screen", async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('The one with the alarm');
  await createNote(page);
  await page.getByTestId('title-input').fill('Another');
  await page.waitForTimeout(600); // save debounce
  const id = await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith('notezzz:note:')) continue;
      const n = JSON.parse(localStorage.getItem(k)!);
      if (n.title === 'The one with the alarm') return n.id as string;
    }
    return '';
  });
  expect(id).not.toBe('');
  await page.evaluate((id) => (window as unknown as { __nzTap: (a: { action: string; id: string }) => void }).__nzTap({ action: 'open', id }), id);
  await expect(page.getByTestId('title-input')).toHaveValue('The one with the alarm');
  await expect(page.getByTestId('exit-fullscreen')).toHaveCount(1);
});


test("the widget's + makes the note at once from the cached list, before the load has finished", async ({ page }) => {
  await createNote(page);
  await page.getByTestId('title-input').fill('Already here');
  await page.waitForTimeout(600);
  const w = (fn: string) => page.evaluate(fn);
  // The load is still under way, but this device's cache has painted a list.
  await w('window.__nzLoaded(false)');
  await w("window.__nzTap({ action: 'new' })");
  await expect(page.getByTestId('note-item')).toHaveCount(2);
  await expect(page.getByTestId('exit-fullscreen')).toHaveCount(1);
  await expect(page.getByTestId('title-input')).toHaveValue('');
  // The load finishing must not make a second one.
  await w('window.__nzLoaded(true)');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('note-item')).toHaveCount(2);
});

test("with nothing cached, the widget's + waits for the load, then makes one note", async ({ page }) => {
  const w = (fn: string) => page.evaluate(fn);
  await w('window.__nzLoaded(false)');
  await w("window.__nzTap({ action: 'new' })");
  await page.waitForTimeout(300);
  await expect(page.getByTestId('note-item')).toHaveCount(0);
  await w('window.__nzLoaded(true)');
  await expect(page.getByTestId('note-item')).toHaveCount(1);
  await expect(page.getByTestId('exit-fullscreen')).toHaveCount(1);
});

test.describe('notes merge field by field', () => {
  type M = typeof import('../src/lib/noteMerge');
  const run = <T>(page: Page, fn: (m: M) => T) =>
    page.evaluate(async (src) => {
      const m = (await import(/* @vite-ignore */ String('/src/lib/noteMerge.ts'))) as M;
      return new Function('m', `return (${src})(m)`)(m) as T;
    }, fn.toString());

  test('a stale copy cannot undo a change it never made', async ({ page }) => {
    const r = await run(page, (m) => {
      const base = { id: 'n', title: 't', contentHtml: '<p>a</p>', paletteId: 'p', fontSize: 22, pinned: true, opacity: 1, win: null, createdAt: 1, updatedAt: 1000, tucked: true };
      const pc = m.patchNote(base, { tucked: false }, 2000); // brought back on the PC
      const phone = m.patchNote(base, { contentHtml: '<p>b</p>' }, 1500); // typed on the phone, before it saw that
      const x = m.mergeNotes(pc, phone);
      const y = m.mergeNotes(phone, pc);
      return [x.tucked, x.contentHtml, y.tucked, y.contentHtml];
    });
    expect(r).toEqual([false, '<p>b</p>', false, '<p>b</p>']);
  });

  test('older app versions still win whole, as they always did', async ({ page }) => {
    const r = await run(page, (m) => {
      const base = { id: 'n', title: 't', contentHtml: '<p>a</p>', paletteId: 'p', fontSize: 22, pinned: true, opacity: 1, win: null, createdAt: 1, updatedAt: 1000, tucked: false };
      const mine = m.patchNote(base, { paletteId: 'q' }, 2000);
      // An old app spreads the note (stamps and all) and rewrites it later.
      const old = { ...mine, contentHtml: '<p>old app</p>', tucked: true, updatedAt: 3000 };
      const x = m.mergeNotes(mine, old);
      return [x.contentHtml, x.tucked];
    });
    expect(r).toEqual(['<p>old app</p>', true]);
  });

  test('a field one copy never had, and a cleared one, merge right', async ({ page }) => {
    const r = await run(page, (m) => {
      const base = m.patchNote({ id: 'n', title: 't', contentHtml: '', paletteId: 'p', fontSize: 22, pinned: false, opacity: 1, win: null, createdAt: 1, updatedAt: 1000 }, { title: 't0' }, 1100);
      const a = m.patchNote(base, { remindAt: 5 }, 2000);
      const b = m.patchNote(base, { title: 'x' }, 3000);
      const ab = m.mergeNotes(b, a);
      const cleared = m.patchNote(a, { remindAt: undefined }, 4000);
      return [ab.remindAt, ab.title, 'remindAt' in m.mergeNotes(a, cleared)];
    });
    expect(r).toEqual([5, 'x', false]);
  });

  test("a change is stamped after the copy it was made on, whatever this device's clock says", async ({ page }) => {
    const t = await run(page, (m) => m.patchNote({ id: 'n', title: '', contentHtml: '', paletteId: 'p', fontSize: 22, pinned: false, opacity: 1, win: null, createdAt: 1, updatedAt: 10_000 }, { title: 'x' }, 5000).updatedAt);
    expect(t).toBe(10_001);
  });

  test('a share is recorded, and both copies keep it', async ({ page }) => {
    const r = await run(page, (m) => {
      const base = { id: 'n', title: '', contentHtml: '<p>a</p>', paletteId: 'p', fontSize: 22, pinned: false, opacity: 1, win: null, createdAt: 1, updatedAt: 1000 };
      const shared = m.withShare(base, '<p>link</p>', 's1', false, () => 0, 2000);
      const other = m.patchNote(base, { title: 'x' }, 2500);
      const x = m.mergeNotes(other, shared);
      return [x.contentHtml, x.title, x.appliedShares];
    });
    expect(r).toEqual(['<p>a</p><p>link</p>', 'x', ['s1']]);
  });
});

test.describe('sync between devices', () => {
  const stored = (page: Page) =>
    page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
      return JSON.parse(localStorage.getItem(key)!);
    });
  /** Write the stored note the way another device on this version would:
   *  `patch` applied to the copy it read (`from`, default: what is stored). */
  const writeElsewhere = (page: Page, patch: Record<string, unknown>, from?: string) =>
    page.evaluate(
      async ([patch, from]) => {
        const m = await import(/* @vite-ignore */ String('/src/lib/noteMerge.ts'));
        const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
        const read = JSON.parse((from as string | undefined) ?? localStorage.getItem(key)!);
        localStorage.setItem(key, JSON.stringify(m.patchNote(read, patch as never)));
      },
      [patch, from] as const
    );

  test('changes made on two devices at once both survive, and storage ends up with both', async ({ page }) => {
    await createNote(page);
    await page.getByTestId('title-input').fill('Shopping');
    await page.waitForTimeout(600); // save debounce
    // What the phone read, before this PC changed the colour.
    const phoneRead = JSON.stringify(await stored(page));
    await menu(page, 'color');
    await page.locator('[data-testid="palette-chip"][data-palette="pattern:checker"]').click();
    await expect.poll(async () => (await stored(page)).paletteId).toBe('pattern:checker');
    // The phone's write lands last, made from what it read: a new title, the old colour.
    await writeElsewhere(page, { title: 'Shopping list' }, phoneRead);
    await syncAndSettle(page);
    await expect(page.getByTestId('title-input')).toHaveValue('Shopping list');
    await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', 'pattern:checker');
    // This PC writes its colour back, so every device ends up with both.
    await expect.poll(async () => {
      const n = await stored(page);
      return [n.title, n.paletteId];
    }).toEqual(['Shopping list', 'pattern:checker']);
  });

  test('a switch like colour is saved at once, not after the typing pause', async ({ page }) => {
    await createNote(page);
    await page.waitForTimeout(600);
    await menu(page, 'color');
    await page.locator('[data-testid="palette-chip"][data-palette="pattern:dots"]').click();
    await expect.poll(async () => (await stored(page)).paletteId, { timeout: 250, intervals: [20] }).toBe('pattern:dots');
  });

  test('coming back to the app looks for changes at once', async ({ page }) => {
    await createNote(page);
    await page.getByTestId('title-input').fill('Before');
    await page.waitForTimeout(600);
    await writeElsewhere(page, { title: 'Changed on the PC' });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    // Well before the next 10s tick.
    await expect(page.getByTestId('title-input')).toHaveValue('Changed on the PC', { timeout: 2500 });
  });

  test('a share retried after the app closed mid-write lands once', async ({ page }) => {
    await createNote(page);
    await typeInEditor(page, 'Links');
    await page.waitForTimeout(600);
    // The share landed (and is recorded in the note), but the app closed
    // before it could cross it off: it is still in the queue on next start.
    await page.evaluate(async () => {
      const m = await import(/* @vite-ignore */ String('/src/lib/noteMerge.ts'));
      const key = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
      const note = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key, JSON.stringify(m.withShare(note, '<p>shared link</p>', 'share-1', false, () => 0)));
      localStorage.setItem(
        'notezzz:outbox',
        JSON.stringify([
          { kind: 'append', id: note.id, html: '<p>shared link</p>', pin: false, shareId: 'share-1' },
          { kind: 'append', id: note.id, html: '<p>second link</p>', pin: false, shareId: 'share-2' },
        ])
      );
    });
    await page.reload();
    await page.getByTestId('note-pick').first().click();
    const ed = page.locator('.ProseMirror');
    await expect(ed).toContainText('second link');
    await page.waitForTimeout(500);
    const html = (await stored(page)).contentHtml as string;
    expect(html.split('shared link').length - 1).toBe(1);
    expect(html.split('second link').length - 1).toBe(1);
    expect(await ed.innerText()).toMatch(/^Links\s+shared link\s+second link$/);
  });
});

test.describe("Drive: a poll reads the changes feed", () => {
  // The folder listing comes from Drive's search index, and a note made on
  // another device could take half a minute or more to show up in it. The
  // feed reports it at once; the listing stays as the occasional check.
  const note = (id: string, title: string, updatedAt: number) => ({
    id,
    title,
    contentHtml: `<p>${title}</p>`,
    paletteId: 'paper',
    fontSize: 18,
    pinned: false,
    opacity: 1,
    win: null,
    createdAt: 1,
    updatedAt,
  });
  const only = (drive: FakeDrive, call: string) => drive.calls.filter((c) => c === call).length;

  test("a note made on another device arrives through the feed, not a fresh listing", async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'First', 1));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    // The load listed the folder once, having taken the feed's starting point.
    expect(only(drive, 'list')).toBe(1);
    expect(drive.calls.indexOf('startPageToken')).toBeLessThan(drive.calls.indexOf('list'));

    drive.calls.length = 0;
    drive.putNote(note('n2', 'From the PC', 2));
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    expect(only(drive, 'changes')).toBe(1);
    expect(only(drive, 'list')).toBe(0);
    expect(only(drive, 'download')).toBe(1);

    // Its edit comes the same way, and nothing else is fetched again.
    drive.calls.length = 0;
    drive.putNote(note('n2', 'From the PC, edited', 3));
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item').filter({ hasText: 'From the PC, edited' })).toHaveCount(1);
    expect(only(drive, 'download')).toBe(1);

    // A poll with nothing new fetches nothing.
    drive.calls.length = 0;
    await syncAndSettle(page);
    expect(only(drive, 'changes')).toBe(1);
    expect(only(drive, 'download')).toBe(0);
  });

  test("a note the listing hasn't caught up with stays, in a window that got it from the cache", async ({ page, context }) => {
    // A sticky window opens the moment a note is pinned, paints the note from
    // this device's cache and lists the folder — where a file made moments
    // ago is not yet. The note is not gone; it is not indexed. The window
    // took the listing's word for it after 20 s and closed itself.
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'Already there', 1));
    await openWithDrive(page, drive);
    await createNote(page);
    await page.getByTestId('title-input').fill('Fresh');
    const landed = () => [...drive.files.values()].find((f) => f.name.endsWith('.json') && f.body.includes('"Fresh"'));
    await expect.poll(landed).toBeTruthy();
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
    drive.unlisted.add(landed()!.id);

    const other = await context.newPage();
    await openWithDrive(other, drive);
    await expect(other.getByTestId('note-item')).toHaveCount(2);
    await other.clock.install();
    await other.clock.fastForward(25_000); // past the grace a local copy gets
    await syncAndSettle(other);
    await expect(other.getByTestId('note-item')).toHaveCount(2);
    await expect(other.getByTestId('note-item').filter({ hasText: 'Fresh' })).toHaveCount(1);

    // The window that made it, listing in full (the feed's token refused):
    // the same.
    drive.expireTokens = true;
    await page.clock.install();
    await page.clock.fastForward(25_000);
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(2);

    // Only Drive's own answer says gone: the file deleted outright, the
    // next listing asks after it, is told, and the note leaves.
    drive.files.delete(landed()!.id);
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
  });

  // ---- what was read is kept on the device --------------------------------
  // Every launch used to download every note again before one made on
  // another device could show: 98 files on the account this was found on,
  // most of a minute on a phone.
  type Held = { files: number; token: string | null };
  const held = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<Held>((resolve, reject) => {
          const open = indexedDB.open('notezzz-drive');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction(['files', 'meta']);
            const count = tx.objectStore('files').count();
            const token = tx.objectStore('meta').get('token');
            tx.oncomplete = () => {
              open.result.close();
              resolve({ files: count.result, token: (token.result as string | undefined) ?? null });
            };
          };
        })
    );

  test('a second launch fetches what changed since the first, not every note again', async ({ page }) => {
    const drive = new FakeDrive();
    for (let i = 1; i <= 6; i++) drive.putNote(note(`n${i}`, `Note ${i}`, i));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(6);
    expect(only(drive, 'download')).toBeGreaterThanOrEqual(6);
    await expect.poll(async () => (await held(page)).files).toBe(6);
    await expect.poll(async () => (await held(page)).token).not.toBeNull();
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    // Closed. A note is made on the PC, another edited there, a third deleted.
    await page.goto('about:blank');
    drive.putNote(note('n7', 'From the PC', 7));
    drive.putNote(note('n2', 'Note 2, edited', 8));
    drive.removeNote('n3');
    drive.calls.length = 0;
    await page.goto('/');
    await expect(page.getByTestId('note-item').filter({ hasText: 'From the PC' })).toHaveCount(1);
    await expect(page.getByTestId('note-item').filter({ hasText: 'Note 2, edited' })).toHaveCount(1);
    await expect(page.getByTestId('note-item')).toHaveCount(6);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
    // Two files fetched: the new one and the edited one. The folders are
    // not searched for again (one question by id: still there?), and the
    // listing is still made, once, as the check.
    expect(drive.calls.filter((c) => c === 'download' || c === 'find' || c === 'query' || c === 'list' || c === 'changes').sort()).toEqual(
      ['changes', 'download', 'download', 'download', 'list'].sort() // the third download: settings.json
    );
    await expect(page.getByTestId('sync-error')).toHaveCount(0);

    // Where the time went is in Diagnostics, for a phone to show.
    await page.getByTestId('open-settings').click();
    await expect(page.locator('pre.diag')).toContainText(/START done in \d+\.\ds: storage/);
    await expect(page.locator('pre.diag')).toContainText(/NOTES first look \d+\.\ds: kept 6, place .*feed .*list .*fetched 2/);
  });

  test("a launch learns from the feed what the listing doesn't show yet", async ({ page }) => {
    const drive = new FakeDrive();
    const first = drive.putNote(note('n1', 'First', 1));
    drive.putNote(note('n2', 'Second', 2));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    await expect.poll(async () => (await held(page)).token).not.toBeNull();
    await expect.poll(async () => (await held(page)).files).toBe(2);

    // Edited and made on the PC a moment before the phone is opened: the
    // listing still has the first as it was, and the new one not at all.
    // Judged by the listing alone, the copy kept here would pass for current.
    await page.goto('about:blank');
    drive.listedAs.set(first.id, first.modifiedTime);
    drive.putNote(note('n1', 'First, edited just now', 3));
    drive.unlisted.add(drive.putNote(note('n3', 'Made just now', 4)).id);
    await page.goto('/');
    await expect(page.getByTestId('note-item').filter({ hasText: 'First, edited just now' })).toHaveCount(1);
    await expect(page.getByTestId('note-item').filter({ hasText: 'Made just now' })).toHaveCount(1);
    await expect(page.getByTestId('note-item')).toHaveCount(3);
  });

  test('with no feed to go by, a launch from the kept copy lists the folder again within a minute or so', async ({ page }) => {
    const drive = new FakeDrive();
    const first = drive.putNote(note('n1', 'First', 1));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect.poll(async () => (await held(page)).files).toBe(1);
    await expect.poll(async () => (await held(page)).token).not.toBeNull();

    await page.goto('about:blank');
    drive.expireTokens = true; // the position kept from last time is refused
    drive.listedAs.set(first.id, first.modifiedTime);
    drive.putNote(note('n1', 'First, edited just now', 2));
    await page.goto('/');
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
    drive.expireTokens = false;
    drive.listedAs.clear(); // the index has caught up
    drive.calls.length = 0;
    await page.clock.install();
    await page.clock.fastForward(61_000);
    await syncAndSettle(page);
    expect(only(drive, 'list')).toBe(1);
    await expect(page.getByTestId('note-item').filter({ hasText: 'First, edited just now' })).toHaveCount(1);
  });

  test("another account's kept copy is thrown away, not read", async ({ page }) => {
    const drive = new FakeDrive();
    for (let i = 1; i <= 3; i++) drive.putNote(note(`n${i}`, `Note ${i}`, i));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(3);
    await expect.poll(async () => (await held(page)).files).toBe(3);

    await page.goto('about:blank');
    await page.addInitScript(() => localStorage.setItem('notezzz:acct', 'someone.else@example.com'));
    drive.calls.length = 0;
    await page.goto('/');
    await expect(page.getByTestId('note-item')).toHaveCount(3);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
    // Everything fetched again, the folders looked for again.
    expect(drive.calls.filter((c) => c === 'download').length).toBeGreaterThanOrEqual(3);
    expect(only(drive, 'query')).toBeGreaterThan(0);
  });

  // ---- the list a launch shows at once --------------------------------------
  // It was one string in localStorage, which holds some five million
  // characters for the whole app: an account with photos in its notes was
  // at 3.6 million. Past that the write failed without a word, and every
  // launch would have shown the list of the day it last fitted.
  const keptList = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<string[]>((resolve, reject) => {
          const open = indexedDB.open('notezzz-list');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            if (!open.result.objectStoreNames.contains('notes')) return resolve([]);
            const all = open.result.transaction('notes').objectStore('notes').getAll();
            all.onsuccess = () => {
              open.result.close();
              resolve((all.result as { title: string }[]).map((n) => n.title).sort());
            };
          };
        })
    );

  test('the list shown at launch is kept note by note, however much the notes hold', async ({ page }) => {
    const drive = new FakeDrive();
    const line = { offline: false };
    // Six notes of over a million characters each: more than localStorage takes.
    for (let i = 1; i <= 6; i++) {
      drive.putNote({ ...note(`n${i}`, `Big ${i}`, i), contentHtml: `<p>${'photo '.repeat(190_000)}</p>` });
    }
    await openWithDrive(page, drive, line);
    await expect(page.getByTestId('note-item')).toHaveCount(6);
    await expect.poll(() => keptList(page)).toEqual(['Big 1', 'Big 2', 'Big 3', 'Big 4', 'Big 5', 'Big 6']);
    expect(await page.evaluate(() => localStorage.getItem('notezzz:cache:notes'))).toBeNull();

    // An edit is in the kept list without the others being written again.
    await page.getByTestId('note-item').filter({ hasText: 'Big 2' }).click();
    await page.getByTestId('title-input').fill('Big 2, renamed');
    await expect.poll(() => keptList(page)).toContain('Big 2, renamed');
    await expect.poll(() => drive.noteBody('n2')?.title).toBe('Big 2, renamed');
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    // Opened with no connection: all six are there, the edit among them.
    line.offline = true;
    const failed = page.waitForEvent('requestfailed', (r) => r.url().includes('googleapis.com'));
    await page.reload();
    await failed;
    await expect(page.getByTestId('note-item')).toHaveCount(6);
    await expect(page.getByTestId('note-item').filter({ hasText: 'Big 2, renamed' })).toHaveCount(1);

    // One deleted here leaves the kept list too.
    line.offline = false;
    await page.evaluate(() => void window.dispatchEvent(new Event('online')));
    await expect(page.getByTestId('sync-error')).toHaveCount(0);
    type Hook = { __nzStore: { remove(id: string): Promise<void> } };
    await page.evaluate(() => void (window as unknown as Hook).__nzStore.remove('n6'));
    await expect.poll(() => keptList(page)).toEqual(['Big 1', 'Big 2, renamed', 'Big 3', 'Big 4', 'Big 5']);
  });

  test('the list kept the old way is carried over at the first launch, then removed', async ({ page }) => {
    const drive = new FakeDrive();
    const line = { offline: true };
    drive.putNote(note('n1', 'First', 1));
    drive.putNote(note('n2', 'Second', 2));
    await page.addInitScript((kept) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('notezzz:cache:account', 'me@example.com');
      localStorage.setItem('notezzz:cache:notes', kept);
    }, JSON.stringify([note('n1', 'First', 1), note('n2', 'Second', 2)]));
    // No connection yet: what shows is the old copy.
    await openWithDrive(page, drive, line);
    await expect(page.getByTestId('note-item')).toHaveCount(2);

    line.offline = false;
    await page.evaluate(() => void window.dispatchEvent(new Event('online')));
    await expect.poll(() => keptList(page), { timeout: 15_000 }).toEqual(['First', 'Second']);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('notezzz:cache:notes'))).toBeNull();

    // And from then on a launch reads the new one.
    line.offline = true;
    await page.reload();
    await expect(page.getByTestId('note-item')).toHaveCount(2);
  });

  test("this device's own writes come back through the feed as nothing to fetch", async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'Already there', 1)); // not an empty account: no welcome notes
    await openWithDrive(page, drive);
    await createNote(page);
    await page.getByTestId('title-input').fill('Mine');
    const landed = () => [...drive.files.values()].some((f) => f.name.endsWith('.json') && f.body.includes('"Mine"'));
    await expect.poll(landed).toBe(true);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0); // the write has been answered

    drive.calls.length = 0;
    await syncAndSettle(page);
    expect(only(drive, 'changes')).toBe(1);
    expect(only(drive, 'download')).toBe(0);
    await expect(page.getByTestId('title-input')).toHaveValue('Mine');
  });

  test('a note binned on another device leaves the list on the next poll', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'Stays', 1));
    drive.putNote(note('n2', 'Goes', 2));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);

    drive.calls.length = 0;
    drive.trashNote('n2');
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect(page.getByTestId('note-item')).toContainText('Stays');
    expect(only(drive, 'list')).toBe(0);
  });

  test('a feed token Drive no longer honours falls back to a full listing, then resumes', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'First', 1));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(1);

    // Drive refuses the token (too old): the note is found by listing instead.
    drive.expireTokens = true;
    drive.calls.length = 0;
    drive.putNote(note('n2', 'Second', 2));
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    expect(drive.calls.indexOf('changes')).toBeLessThan(drive.calls.indexOf('list'));
    expect(only(drive, 'download')).toBe(1);

    // With a fresh starting point from that listing, the feed is read again.
    drive.expireTokens = false;
    drive.calls.length = 0;
    drive.putNote(note('n3', 'Third', 3));
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(3);
    expect(only(drive, 'changes')).toBe(1);
    expect(only(drive, 'list')).toBe(0);
  });

  test('an edit to a note another device has just deleted lands, and says nothing', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'Stays', 1));
    drive.putNote(note('n2', 'Mid-edit', 2));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    // Deleted elsewhere since this device last looked. Its edit used to
    // fail with Drive's "File not found", again at every retry.
    drive.removeNote('n2');
    await page.getByTestId('note-item').filter({ hasText: 'Mid-edit' }).click();
    await page.getByTestId('title-input').fill('Mid-edit, and on');
    await expect.poll(() => drive.noteBody('n2')?.title).toBe('Mid-edit, and on');
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);
    await expect(page.getByTestId('sync-error')).toHaveCount(0);
    // The poll that brings news of the delete finds the note written since.
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    await expect(page.getByTestId('sync-error')).toHaveCount(0);
  });

  test('deleting a note another device has deleted already is done, not an error', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'Stays', 1));
    drive.putNote(note('n2', 'Goes twice', 2));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    drive.removeNote('n2');
    type Hook = { __nzStore: { remove(id: string): Promise<void>; unsettled: string[] } };
    await page.evaluate(() => void (window as unknown as Hook).__nzStore.remove('n2'));
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => (window as unknown as Hook).__nzStore.unsettled)).toEqual([]);
    await expect(page.getByTestId('sync-error')).toHaveCount(0);
    expect(drive.refused.filter((r) => r.includes('DELETE'))).toHaveLength(1);
  });

  test('opened with no connection, the app catches up once there is one', async ({ page }) => {
    const drive = new FakeDrive();
    const line = { offline: false };
    drive.putNote(note('n1', 'First', 1));
    await openWithDrive(page, drive, line);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    // Launched out of reach: the list is up from this device's own copy,
    // and the look for the Drive folder fails. (That failure was kept, and
    // answered every later try: no sync until the app was started again.)
    line.offline = true;
    const failed = page.waitForEvent('requestfailed', (r) => r.url().includes('googleapis.com'));
    await page.reload();
    await failed;
    await expect(page.getByTestId('note-item')).toHaveCount(1);

    drive.putNote(note('n2', 'From the PC', 2));
    line.offline = false;
    await page.evaluate(() => void window.dispatchEvent(new Event('online')));
    await expect(page.getByTestId('note-item')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.getByTestId('sync-error')).toHaveCount(0);
  });

  type Store = {
    create(folder: string | null): { id: string };
    update(id: string, patch: Record<string, unknown>): void;
    flush(): void;
    unsettled: string[];
  };
  const owed = (page: Page) => page.evaluate(() => localStorage.getItem('notezzz:outbox') ?? '');

  test('a note read in a poll that then failed is not written over by the next edit to it', async ({ page }) => {
    const drive = new FakeDrive();
    drive.putNote(note('n1', 'Plan', 1));
    drive.putNote(note('n2', 'Other', 2));
    await openWithDrive(page, drive);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    // Both changed on another device. This one's poll reads the first; the
    // second never arrives, so the poll fails and neither is taken in.
    drive.putNote(note('n1', 'Plan, renamed elsewhere', 50));
    const second = drive.putNote(note('n2', 'Other, too', 51));
    drive.drop = (_method, url) => url.pathname.endsWith(`/${second.id}`) && url.searchParams.get('alt') === 'media';
    await syncAndSettle(page);
    await expect(page.getByTestId('note-title').filter({ hasText: 'renamed elsewhere' })).toHaveCount(0);

    // The first gets a colour here. Drive's copy of it had been read, so the
    // write took it for seen and put the note back with its old title.
    await page.evaluate(() => {
      const s = (window as unknown as { __nzStore: Store }).__nzStore;
      s.update('n1', { paletteId: 'coral' });
      s.flush();
    });
    await expect.poll(() => drive.noteBody('n1')?.paletteId).toBe('coral');
    expect(drive.noteBody('n1')?.title).toBe('Plan, renamed elsewhere');
    await expect(page.getByTestId('note-title').filter({ hasText: 'Plan, renamed elsewhere' })).toHaveCount(1);
  });

  test("a change made in a launch's first moments does not lose the writes the last one still owed", async ({ page }) => {
    const drive = new FakeDrive();
    const line = { offline: false };
    drive.putNote(note('n1', 'First', 1));
    await openWithDrive(page, drive, line);
    await expect(page.getByTestId('note-item')).toHaveCount(1);
    await expect(page.getByTestId('sync-arrows')).toHaveCount(0);

    // A note made out of reach, and the app closed with it still owed.
    line.offline = true;
    const made = await page.evaluate(() => {
      const s = (window as unknown as { __nzStore: Store }).__nzStore;
      const n = s.create(null);
      s.update(n.id, { title: 'Made off line' });
      s.flush();
      return n.id;
    });
    await expect.poll(() => owed(page)).toContain('Made off line');

    // The next launch, in reach but slow to get going (the code that talks
    // to Drive is still on its way): the list is up from this device's own
    // copy, and a note gets a colour before the owed writes were picked up.
    // Noting that change down used to wipe them: the note made off line
    // was never sent, and left the list at the first poll.
    let letThrough!: () => void;
    const held = new Promise<void>((res) => (letThrough = res));
    await page.route('**/driveBackend.ts*', async (r) => {
      await held;
      await r.continue();
    });
    try {
      line.offline = false;
      await page.reload();
      await expect(page.getByTestId('note-item')).toHaveCount(2);
      const waiting = await page.evaluate(() => {
        const s = (window as unknown as { __nzStore: Store }).__nzStore;
        s.update('n1', { paletteId: 'coral' });
        s.flush();
        return s.unsettled;
      });
      expect(waiting).toContain('choosing storage');
      await expect.poll(() => owed(page)).toContain('coral');
    } finally {
      letThrough();
    }
    await expect.poll(() => drive.noteBody(made)?.title).toBe('Made off line');
    await expect.poll(() => drive.noteBody('n1')?.paletteId).toBe('coral');
    await syncAndSettle(page);
    await expect(page.getByTestId('note-item')).toHaveCount(2);
    expect(await owed(page)).toBe('');
  });
});

test.describe("restyling the picker's own colours and patterns", () => {
  const chip = (page: Page, id: string) => page.locator(`[data-testid="palette-chip"][data-palette="${id}"]`);
  /** Open the picker (if it closed on the last pick) and tap this chip. */
  async function tap(page: Page, id: string) {
    if (!(await chip(page, id).isVisible())) await menu(page, 'color');
    await chip(page, id).click();
  }
  const paneBg = (page: Page) => page.getByTestId('note-pane').evaluate((el) => getComputedStyle(el).backgroundColor);

  test('a colour: tap it in use, restyle it, every note on it follows; Reset brings it back', async ({ page }) => {
    await createNote(page);
    await menu(page, 'color');
    await tap(page, 'coral');
    await createNote(page);
    await tap(page, 'coral');
    await tap(page, 'coral'); // in use: restyle it
    await expect(page.getByTestId('pattern-editor')).toContainText('Coral');
    await page.getByTestId('pat-light').fill('0'); // all the way to black
    await page.getByTestId('pat-save').click();
    await expect.poll(() => paneBg(page)).toBe('rgb(0, 0, 0)');
    // The other coral note too.
    await page.getByTestId('note-pick').nth(1).click();
    await expect.poll(() => paneBg(page)).toBe('rgb(0, 0, 0)');
    await expect(page.getByTestId('note-pane')).toHaveAttribute('data-palette', 'coral');
    // Back to the original.
    await tap(page, 'coral');
    await expect(chip(page, 'coral')).toHaveAttribute('data-edited', '');
    await page.getByTestId('pat-remove').click();
    await expect.poll(() => paneBg(page)).toBe('rgb(240, 205, 194)'); // #F0CDC2
  });

  test('a pattern keeps its drawing in new colours, until a cell is painted', async ({ page }) => {
    await createNote(page);
    await menu(page, 'color');
    await tap(page, 'pattern:checker');
    await tap(page, 'pattern:checker');
    await expect(page.getByTestId('pattern-editor')).toContainText('Checker');
    await expect(page.getByTestId('pat-preview')).toHaveClass(/nz-pat-checker/);
    await page.getByTestId('pat-which-bg').click();
    await page.getByTestId('pat-light').fill('100'); // a white background
    await page.getByTestId('pat-save').click();
    const bar = page.locator('.topbar');
    await expect(bar).toHaveClass(/nz-pat-checker/);
    await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)');
    let edit = await page.evaluate(() => JSON.parse(localStorage.getItem('notezzz:settings')!).paletteEdits['pattern:checker']);
    expect(edit.px).toBe('');
    // Painting a cell makes it a drawing of your own.
    await tap(page, 'pattern:checker');
    await page.getByTestId('pat-cell').first().click();
    await expect(page.getByTestId('pat-preview')).toHaveClass(/nz-pat-custom/);
    await page.getByTestId('pat-save').click();
    await expect(bar).toHaveClass(/nz-pat-custom/);
    edit = await page.evaluate(() => JSON.parse(localStorage.getItem('notezzz:settings')!).paletteEdits['pattern:checker']);
    expect(edit.px).toHaveLength(64);
    // Reset: the original checker, in its own colours.
    await tap(page, 'pattern:checker');
    await page.getByTestId('pat-remove').click();
    await expect(bar).toHaveClass(/nz-pat-checker/);
    await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(195, 174, 230)'); // #C3AEE6
  });
});

test("dark theme: a pattern near the list's own colour still matches its title bar exactly", async ({ page }) => {
  await page.evaluate(() =>
    localStorage.setItem(
      'notezzz:settings',
      JSON.stringify({ appTheme: 'dark', paletteEdits: { 'pattern:bricks': { px: '', tint: '#2b1f1b', bg: '#2b1f1b', ink: '#463530' } } })
    )
  );
  await page.reload();
  await createNote(page);
  await menu(page, 'color');
  await page.locator('[data-testid="palette-chip"][data-palette="pattern:bricks"]').click();
  await page.mouse.click(5, 790);
  const look = (sel: string) =>
    page.locator(sel).first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return [cs.backgroundColor, cs.backgroundImage];
    });
  const bar = await look('.topbar');
  expect(bar[0]).toBe('rgb(43, 31, 27)'); // #2b1f1b, as chosen
  expect(await look('[data-testid="note-fill"]')).toEqual(bar);
  expect((await look('[data-testid="note-swatch"]'))[0]).toBe(bar[0]);
});

test.describe('settings sync while the app runs', () => {
  const storedSettings = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('notezzz:settings') ?? '{}'));
  /** Another device on this version writes settings: `patch` on the copy it read. */
  const writeElsewhere = (page: Page, patch: Record<string, unknown>, from?: string) =>
    page.evaluate(
      async ([patch, from]) => {
        const m = await import(/* @vite-ignore */ String('/src/lib/settingsMerge.ts'));
        const read = JSON.parse((from as string | undefined) ?? localStorage.getItem('notezzz:settings') ?? '{}');
        localStorage.setItem('notezzz:settings', JSON.stringify(m.patchSettings(read, patch)));
      },
      [patch, from] as const
    );
  const BLACK = { px: '0'.repeat(64), tint: '#000000', bg: '#000000', solid: true };

  test('a colour restyled on another device shows up without a restart', async ({ page }) => {
    await createNote(page);
    await menu(page, 'color');
    await page.locator('[data-testid="palette-chip"][data-palette="coral"]').click();
    await page.mouse.click(5, 790);
    await writeElsewhere(page, { paletteEdits: { coral: BLACK } });
    await syncAndSettle(page);
    await expect.poll(() => page.getByTestId('note-pane').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(0, 0, 0)');
  });

  test("an old copy of the settings can't undo a newer setting", async ({ page }) => {
    await createNote(page);
    const before = JSON.stringify(await storedSettings(page));
    // Here: patterns stilled.
    await page.getByTestId('open-settings').click();
    await page.getByTestId('set-animate').uncheck();
    await page.getByTestId('settings-close').click();
    await expect.poll(async () => (await storedSettings(page)).animatePatterns).toBe(false);
    // Elsewhere, from what it read before that: coral restyled. Lands last.
    await writeElsewhere(page, { paletteEdits: { coral: BLACK } }, before);
    await syncAndSettle(page);
    // Both here, and both stored (written back).
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'still');
    await expect.poll(async () => {
      const s = await storedSettings(page);
      return [s.animatePatterns, s.paletteEdits?.coral?.bg];
    }).toEqual([false, '#000000']);
  });
});

test.describe('share a note as a picture', () => {
  test.use({ viewport: { width: 412, height: 915 } });
  test('the whole note, however long, as one JPEG named after it', async ({ page }) => {
    // The share sheet, stood in for: keep what it was handed.
    await page.addInitScript(() => {
      const w = window as unknown as { __shared?: unknown };
      const nav = navigator as unknown as { canShare: () => boolean; share: (d: { files: File[] }) => Promise<void> };
      nav.canShare = () => true;
      nav.share = async (d) => {
        const f = d.files[0];
        const bmp = await createImageBitmap(f);
        w.__shared = { name: f.name, type: f.type, w: bmp.width, h: bmp.height };
      };
    });
    await page.reload();
    await createNote(page);
    await page.getByTestId('title-input').fill('Groceries for the whole week');
    await page.locator('.ProseMirror').click();
    for (let i = 1; i <= 40; i++) {
      await page.keyboard.type(`Line ${i} of a long note`);
      await page.keyboard.press('Enter');
    }
    await page.keyboard.type('The very last line.');
    const content = await page.locator('.ProseMirror').evaluate((el) => el.scrollHeight);
    const bar = await page.locator('.topbar').evaluate((el) => el.getBoundingClientRect().height);
    await page.getByTestId('note-more').click();
    await page.getByTestId('menu-share').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __shared?: unknown }).__shared), { timeout: 15_000 }).toBeTruthy();
    const s = (await page.evaluate(() => (window as unknown as { __shared: unknown }).__shared)) as { name: string; type: string; w: number; h: number };
    expect(s.name).toBe('Groceries for the whole week.jpg');
    expect(s.type).toBe('image/jpeg');
    // All of it: taller than the screen, as tall as the text and the title bar.
    const scale = s.w / 412;
    expect(s.h / scale).toBeGreaterThan(content + bar);
    expect(s.h / scale).toBeGreaterThan(915);
    // ...and no taller: the title on its one line, as in the app (it once
    // came out a word a line, which added a line's height per word).
    expect(s.h / scale).toBeLessThan(content + bar + 60);
  });
});

test('an image pasted into a note is kept in the note, shrunk to fit', async ({ page }) => {
  await createNote(page);
  const editor = page.locator('.ProseMirror').first();
  await editor.click();
  await page.evaluate(async () => {
    // A 3200x200 picture: wider than any note should carry.
    const c = document.createElement('canvas');
    c.width = 3200;
    c.height = 200;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#c33';
    ctx.fillRect(0, 0, 3200, 200);
    const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    document.querySelector('.ProseMirror')!.dispatchEvent(ev);
  });
  const img = page.locator('.ProseMirror img[src^="data:image/"]');
  await expect(img).toHaveCount(1);
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1600);
  // Stored with the note, not just shown.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const k = Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!;
        return (JSON.parse(localStorage.getItem(k)!).contentHtml as string).includes('<img src="data:image/');
      })
    )
    .toBe(true);
});

test('a narrow note folds the tools that do not fit into a ... at the end of the bar', async ({ page }) => {
  await createNote(page);
  await page.waitForTimeout(500);
  const id = await page.evaluate(
    () => Object.keys(localStorage).find((k) => k.startsWith('notezzz:note:'))!.slice('notezzz:note:'.length)
  );
  await page.setViewportSize({ width: 240, height: 400 });
  await page.goto(`/sticky?id=${id}`);
  const more = page.getByTestId('fmt-overflow');
  await expect(more).toBeVisible();
  await expect(page.getByTestId('fmt-bold')).toBeVisible();
  await expect(page.getByTestId('fmt-record')).toHaveCount(0); // folded, not scrolled off
  // Everything on the bar, the overflow button included, stays inside the note.
  const card = (await page.locator('.sticky').boundingBox())!;
  const m = (await more.boundingBox())!;
  expect(m.x + m.width).toBeLessThanOrEqual(card.x + card.width + 0.5);
  // The folded tools work from the menu: a list from there, text size from there.
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('fold');
  await page.keyboard.press('Control+a'); // the size applies to a selection
  await more.click();
  await expect(page.getByTestId('fmt-overflow-menu')).toBeVisible();
  await page.getByTestId('fmt-record').waitFor();
  await page.getByTestId('fmt-checklist').click();
  await expect(page.locator('.ProseMirror ul[data-type="taskList"]')).toHaveCount(1);
  await expect(page.getByTestId('fmt-overflow-menu')).toHaveCount(0); // closes after a pick
  await more.click();
  await page.getByTestId('fmt-size').click();
  // The two steps take the menu's place, and it stays for the next one.
  await expect(page.getByTestId('size-menu').locator('button')).toHaveCount(2);
  await page.getByTestId('size-up').click();
  await expect(page.locator('.ProseMirror span[style*="font-size:"]')).toHaveCount(1); // sizes render in em
  await expect(page.getByTestId('size-menu')).toBeVisible();
  await page.locator('.ProseMirror').click({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId('fmt-overflow-menu')).toHaveCount(0);
  // Wide again: everything is back on the bar and the overflow button is gone.
  await page.setViewportSize({ width: 700, height: 400 });
  await expect(more).toHaveCount(0);
  await expect(page.getByTestId('fmt-record')).toBeVisible();
});

test.describe('a new line starts in the format the last one ended in', () => {
  /** Each line's text, and whether it carries a size of its own. */
  const lines = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll('.ProseMirror p')]
        .filter((p) => p.textContent)
        .map((p) => `${p.textContent}: ${p.querySelector('span[style*="font-size"]') ? 'sized' : 'plain'}`)
    );

  /** Two steps on the text size button's balloon, which is then put away. */
  async function steps(page: Page, id: 'size-up' | 'size-down') {
    await page.getByTestId('fmt-size').click();
    await page.getByTestId(id).click();
    await page.getByTestId(id).click();
    await page.getByTestId('fmt-size').click();
    await expect(page.getByTestId('size-menu')).toBeHidden();
  }

  /** A new note, a size chosen, and `text` typed in it. */
  async function sized(page: Page, text: string) {
    const pm = await createNote(page);
    await pm.click();
    await steps(page, 'size-up');
    await pm.pressSequentially(text);
    return pm;
  }

  test('Enter carries the size over', async ({ page }) => {
    const pm = await sized(page, 'one');
    await pm.press('Enter');
    await pm.pressSequentially('two');
    expect(await lines(page)).toEqual(['one: sized', 'two: sized']);
  });

  test('the empty line keeps it while the cursor is elsewhere', async ({ page }) => {
    // What Enter holds for the next letter is let go by anything in between:
    // on a phone, the cursor being read back from the page is enough.
    const pm = await sized(page, 'one');
    await pm.press('Enter');
    await pm.press('ArrowUp');
    await pm.press('ArrowDown');
    await pm.pressSequentially('two');
    expect(await lines(page)).toEqual(['one: sized', 'two: sized']);
  });

  test('a format chosen on the empty line is the one it keeps', async ({ page }) => {
    const pm = await sized(page, 'one');
    await pm.press('Enter');
    await steps(page, 'size-down'); // back to the note's own size
    await pm.press('ArrowUp');
    await pm.press('ArrowDown');
    await pm.pressSequentially('two');
    expect(await lines(page)).toEqual(['one: sized', 'two: plain']);
  });

  test.describe('on a phone', () => {
    // As the editor sees an Android phone: it leaves Enter to the browser
    // there, and reads what the page became.
    test.use({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      viewport: { width: 412, height: 915 },
    });

    test('the keyboard corrects the last word and breaks the line in one go', async ({ page }) => {
      await sized(page, 'one teh');
      // Both at once, as the keyboard does them: the editor finds a line
      // that changed and split, not an Enter. The new line used to come out
      // at the note's own size.
      await page.evaluate(() => {
        const sel = getSelection()!;
        const text = sel.anchorNode as Text;
        text.textContent = text.textContent!.replace(/teh$/, 'the');
        sel.collapse(text, text.length);
        document.execCommand('insertParagraph');
      });
      await expect(page.locator('.ProseMirror p')).toHaveCount(2);
      await page.keyboard.insertText('two');
      await expect.poll(() => lines(page)).toEqual(['one the: sized', 'two: sized']);
    });

    test('the line breaks while a word is still being composed', async ({ page }) => {
      await sized(page, 'one ');
      const ime = await page.context().newCDPSession(page);
      await ime.send('Input.imeSetComposition', { text: 'word', selectionStart: 4, selectionEnd: 4 });
      await page.evaluate(() => document.execCommand('insertParagraph'));
      await expect(page.locator('.ProseMirror p')).toHaveCount(2);
      await ime.send('Input.imeSetComposition', { text: 'tw', selectionStart: 2, selectionEnd: 2 });
      await ime.send('Input.insertText', { text: 'two' });
      await expect.poll(() => lines(page)).toEqual(['one word: sized', 'two: sized']);
    });
  });
});
