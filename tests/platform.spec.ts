import { test, expect } from '@playwright/test';

// Platform gating, as far as a plain browser can exercise it. In here
// isTauri() is false, so isDesktop() and isMobile() are false too: the same
// answers the Android build gets for every "is there a PC around this
// window?" question. What this suite pins down is that the app is complete
// and quiet under those answers — no window API reached, no desktop-only
// section on screen — at a phone-sized viewport. (Stubbing
// window.__TAURI_INTERNALS__ to fake the Tauri side is not an option: every
// invoke() would then be routed to a bridge that isn't there.)

test.use({ viewport: { width: 400, height: 800 } });

test.beforeEach(async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  await page.route('**://accounts.google.com/**', (r) => r.abort());
  await page.goto('/?local');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('open-settings')).toBeVisible();
});

test('off the desktop, Settings shows only what the device can act on', async ({ page }) => {
  await page.getByTestId('open-settings').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  // What every build has.
  for (const heading of ['Appearance', 'Sync', 'Your files', 'Diagnostics']) {
    await expect(dialog.getByRole('heading', { name: heading })).toBeVisible();
  }
  await expect(page.getByTestId('export-all')).toBeVisible();

  // What only a PC has: window tilt, autostart, the self-updater, the folder
  // picker and the Rust sign-in button. None of it may leak off the desktop.
  for (const heading of ['Sticky notes', 'Startup', 'Updates']) {
    await expect(dialog.getByRole('heading', { name: heading })).toHaveCount(0);
  }
  await expect(page.getByTestId('sticky-tilt')).toHaveCount(0);
  await expect(page.getByTestId('update-check')).toHaveCount(0);
  await expect(page.getByTestId('desktop-signin')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Choose…' })).toHaveCount(0);
});

test('a phone-sized window stays stacked and pins without touching window APIs', async ({
  page,
}) => {
  // A pin off the desktop is a flag for the PC to pick up. On Android the
  // window helpers must return before reaching WebviewWindow; here they must
  // return before reaching anything at all — either way, no error.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.getByTestId('new-note').click();
  await expect(page.getByTestId('note-pane')).toBeVisible();
  const list = (await page.getByTestId('note-item').boundingBox())!;
  const pane = (await page.getByTestId('note-pane').boundingBox())!;
  expect(list.y).toBeLessThan(pane.y); // list above the note

  await page.getByTestId('pane-pin').click();
  await expect(page.getByTestId('note-pin')).toHaveClass(/on/);
  // The tuck button is in the bar here too: it flags the note, and the PC's
  // sticky follows. Off the PC it says so.
  await expect(page.getByTestId('pane-tuck')).toHaveAttribute('title', 'Tuck the sticky away on your PC');
  await page.getByTestId('pane-tuck').click();
  await expect(page.getByTestId('note-tuck')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('pane-tuck')).toHaveAttribute('title', 'Bring the sticky back on your PC');
  // Unpinning also untucks, so a later pin brings the sticky up in full.
  await page.getByTestId('pane-pin').click();
  await expect(page.getByTestId('pane-tuck')).toHaveCount(0);
  await page.getByTestId('pane-pin').click();
  await expect(page.getByTestId('pane-tuck')).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId('pane-pin').click();
  await expect(page.getByTestId('note-pin')).not.toHaveClass(/on/);

  // It is a setting on the note, so it survives a relaunch like any edit.
  await page.getByTestId('note-pin').click();
  await page.waitForTimeout(500); // per-note save debounce
  await page.goto('/?local');
  await expect(page.getByTestId('note-pin')).toHaveClass(/on/);
  expect(errors).toEqual([]);
});

test('on a phone, a fullscreen note fills the whole screen', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 800 });
  await page.goto('/?local');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByTestId('new-note').click();
  await page.getByTestId('note-fullscreen').click();
  await expect(page.getByTestId('exit-fullscreen')).toBeVisible();
  const [app, pane] = await Promise.all([
    page.locator('main.app').boundingBox(),
    page.getByTestId('note-pane').boundingBox(),
  ]);
  expect(Math.abs(pane!.height - app!.height)).toBeLessThan(2);
});

// The Windows app's main window draws its own frame: Windows rounds its own
// at a fixed 8px, and the window's corners are a note's. The window itself
// can't be driven from here; ?frameless (dev server only) shows its page.
test("own frame: the page rounds itself like a note, and the top bar leaves room for the window's buttons", async ({ page }) => {
  await page.route('**://accounts.google.com/**', (r) => r.abort());
  // Framed by Windows, a browser or a phone: no buttons, no room for any.
  await page.goto('/?local');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByTestId('new-note').click();
  await expect(page.getByTestId('window-controls')).toHaveCount(0);
  const pads = () =>
    page.evaluate(() => ({
      head: parseFloat(getComputedStyle(document.querySelector('.sidebar .head')!).paddingRight),
      note: parseFloat(getComputedStyle(document.querySelector('.topbar')!).paddingRight),
    }));
  expect(await pads()).toEqual({ head: 6, note: 6 });

  await page.setViewportSize({ width: 940, height: 620 });
  await page.goto('/?local&frameless');
  await expect(page.getByTestId('note-pane')).toBeVisible();
  const ctl = page.getByTestId('window-controls');
  await expect(ctl).toBeVisible();
  // The page: see-through outside a note's corners, all four.
  const look = await page.evaluate(() => {
    const b = getComputedStyle(document.body);
    return {
      html: getComputedStyle(document.documentElement).backgroundColor,
      body: b.backgroundColor,
      radius: [b.borderTopLeftRadius, b.borderTopRightRadius, b.borderBottomLeftRadius, b.borderBottomRightRadius],
      note: getComputedStyle(document.querySelector('[data-testid="note-pane"]')!).borderTopLeftRadius,
    };
  });
  expect(look.html).toBe('rgba(0, 0, 0, 0)');
  expect(look.body).toBe('rgba(0, 0, 0, 0)');
  expect(look.radius).toEqual([look.note, look.note, look.note, look.note]);
  expect(parseFloat(look.note)).toBeGreaterThan(10);
  // The buttons: in the window's top right corner, over the list's header
  // (the list is above the note), which leaves them room.
  const box = (await ctl.boundingBox())!;
  expect(box.y).toBe(0);
  expect(Math.abs(box.x + box.width - 940)).toBeLessThan(0.5);
  let p = await pads();
  expect(p.head).toBeGreaterThanOrEqual(box.width);
  expect(p.note).toBe(6);
  // (Above the note's foot there is no list: its lower corners are the window's.)
  expect(
    await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="note-pane"]')!).borderBottomLeftRadius)
  ).toBe('0px');
  const plus = (await page.getByTestId('new-note').boundingBox())!;
  expect(plus.x + plus.width).toBeLessThanOrEqual(box.x);
  // Over Settings too: a window can always be closed.
  await page.getByTestId('open-settings').click();
  expect(
    await page.evaluate(() => {
      const r = document.querySelector('[data-testid="win-close"]')!.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('[data-testid]')?.getAttribute('data-testid');
    })
  ).toBe('win-close');
  // The list beside the note: the note's title bar is the top right one,
  // and the buttons take its ink.
  await page.getByTestId('set-layout').locator('[data-value="side"]').click();
  await page.getByTestId('settings-close').click();
  p = await pads();
  expect(p.head).toBe(6);
  expect(p.note).toBeGreaterThanOrEqual(box.width);
  // The note's fourth corner, at the foot of the list, is rounded there too.
  const foot = () =>
    page.evaluate(() =>
      ['[data-testid="note-pane"]', '.toolbar'].map((sel) => getComputedStyle(document.querySelector(sel)!).borderBottomLeftRadius)
    );
  expect(await foot()).toEqual([look.note, look.note]);
  const inks = await page.evaluate(() => [
    getComputedStyle(document.querySelector('[data-testid="window-controls"]')!).color,
    getComputedStyle(document.querySelector('.topbar')!).color,
  ]);
  await expect.poll(async () => page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="window-controls"]')!).color)).toBe(inks[1]);
});
