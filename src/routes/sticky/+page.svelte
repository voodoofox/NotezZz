<script lang="ts">
  import { onMount } from 'svelte';
  import { store } from '$lib/store.svelte';
  import { getPalette } from '$lib/palettes';
  import Editor from '$lib/components/Editor.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import VSlider from '$lib/components/VSlider.svelte';
  import { inkOnWhite, luminance } from '$lib/theme';
  import ColorPicker from '$lib/components/ColorPicker.svelte';

  let noteId = $state<string | null>(null);
  let note = $derived(noteId ? store.notes.find((n) => n.id === noteId) ?? null : null);
  let pal = $derived(note ? getPalette(note.paletteId) : getPalette(''));
  // Optional hand-placed look. The window itself stays rectangular, so the
  // card is inset before rotating — otherwise its corners clip.
  let tilt = $derived(store.settings.stickyTilt ? (note?.tilt ?? 0) : 0);

  // Convert a solid hex bg into rgba using the note's opacity so the window
  // (created transparent) shows a translucent sticker while text stays solid.
  function bgRgba(hex: string, alpha: number): string {
    const h = hex.replace('#', '');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  onMount(() => {
    (async () => {
      // The id is carried in the window label ("sticky-<id>"). Outside Tauri
      // (plain browser, e.g. previews and screenshots) that API throws, so
      // fall back to the query string instead of failing to load at all.
      let win: import('@tauri-apps/api/window').Window | null = null;
      let label = '';
      try {
        const mod = await import('@tauri-apps/api/window');
        win = mod.getCurrentWindow();
        label = win.label;
      } catch {
        win = null;
      }
      noteId = label.startsWith('sticky-')
        ? label.slice('sticky-'.length)
        : new URLSearchParams(window.location.search).get('id');

      // The window side first: the bar's + and tuck buttons hang off hasWin,
      // and the store load below can take a while (the first launch after
      // an update rebuilds the cache from Drive) — the buttons were missing
      // until it finished. Nothing here needs the note; a tucked note is
      // put back from this PC's saved spot.
      if (win) {
        // Its own write-queue mirror: the main window's must not be replayed
        // (or overwritten) from here.
        store.isolateOutbox(win.label);
        winRef = win;
        hasWin = true;

        // Window geometry is device-local: where a sticky sits on THIS screen
        // means nothing on a phone or another PC. It used to be saved onto the
        // note, which meant a nudge of the window republished the sticky's
        // whole (possibly stale) copy over newer edits from another device.
        const scale = await win.scaleFactor();
        scaleRef = scale;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const saveGeom = async () => {
          if (!noteId) return;
          const pos = await win.outerPosition();
          const size = await win.innerSize();
          try {
            const key = `notezzz:win:${noteId}`;
            const prev = JSON.parse(localStorage.getItem(key) ?? '{}'); // keeps tucked/home
            localStorage.setItem(
              key,
              JSON.stringify({
                ...prev,
                x: Math.round(pos.x / scale),
                y: Math.round(pos.y / scale),
                w: Math.round(size.width / scale),
                h: Math.round(size.height / scale),
              })
            );
          } catch {
            /* private mode — the sticky just opens at the default spot */
          }
        };
        const debounced = () => {
          clearTimeout(timer);
          timer = setTimeout(saveGeom, 500);
        };
        // Windows moves any mostly-off-screen window back on-screen when
        // displays reconnect (sleep, monitor wake). A tucked note is exactly
        // that, and it came back fully revealed while the app still believed
        // it was tucked — only a hover-and-leave put it away again. If we are
        // tucked and something other than our own slide moved us, go back.
        let retuck: ReturnType<typeof setTimeout> | undefined;
        await win.onMoved(() => {
          debounced();
          if (!tucked || sliding || peeking) return;
          clearTimeout(retuck);
          retuck = setTimeout(async () => {
            if (!tucked || sliding || peeking) return;
            const spot = await tuckedSpot();
            const pos = await win.outerPosition();
            if (spot && (Math.abs(pos.x - spot.x) > 4 || Math.abs(pos.y - spot.y) > 4)) {
              await slideTo(spot.x, spot.y);
            }
          }, 900);
        });
        await win.onResized(debounced);

        // Reopen tucked if it was tucked when the app last closed.
        try {
          const saved = JSON.parse(localStorage.getItem(`notezzz:win:${noteId}`) ?? '{}');
          if (saved.tucked && saved.home) {
            home = { x: Math.round(saved.home.x * scale), y: Math.round(saved.home.y * scale) };
            tucked = true;
            const spot = await tuckedSpot();
            if (spot) {
              const { PhysicalPosition } = await import('@tauri-apps/api/dpi');
              await win.setPosition(new PhysicalPosition(spot.x, spot.y));
            }
          }
        } catch {
          /* nothing saved */
        }
        document.addEventListener('pointerenter', onPointerEnter);
        document.addEventListener('pointerleave', onPointerLeave);
        setInterval(() => void keepTucked(), 1500);
      }

      // From the first paint: what the main window (or another sticky) does
      // to this note while this window is still loading is not in the copy
      // the load reads.
      void store.listenForChanges().catch((e) => console.error('listenForChanges', e));
      await store.init();
      // A sticky can sit open for hours. Without this it keeps whatever it
      // loaded at open time, and any write from it republishes that stale
      // copy over newer edits made elsewhere.
      // Edits reach a sticky over the cross-window bus the moment the main
      // window learns of them; this poll is only a fallback for when the main
      // window isn't running. At 6s it was a full Drive fetch per sticky.
      store.startAutoSync(60_000);
      // Clicking a sticky should show current content, the same way clicking
      // the main window does.
      window.addEventListener('focus', () => void store.reload());

      // This window has its own store instance, so flush its own debounced
      // edits when it closes/hides — otherwise unpinning right after typing
      // loses the last keystrokes.
      const flush = () => store.flush();
      window.addEventListener('beforeunload', flush);
      window.addEventListener('pagehide', flush);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
      });

      // From here on the note's tucked flag steers this window (see below).
      tuckReady = true;
    })();
  });

  // The note's `tucked` flag is the truth, wherever it was set: this bar's
  // button, the main window's, or the phone's (arriving through sync and the
  // main window's bus). Notes from before the flag existed adopt this
  // window's own state instead of being yanked back out.
  let tuckReady = $state(false);
  /** The bar was used before the note loaded: that choice wins over the flag. */
  let tuckedByHand = false;
  function reconcileTuck() {
    if (!tuckReady || !note || !noteId) return;
    if (tuckedByHand) {
      tuckedByHand = false;
      if (!!note.tucked !== tucked) store.update(noteId, { tucked });
      return;
    }
    if (note.tucked === undefined) {
      if (tucked) store.update(noteId, { tucked: true });
      return;
    }
    if (!!note.tucked === tucked) return;
    // Mid-slide (a hover peek, say): look again once it has landed.
    if (sliding) return void setTimeout(reconcileTuck, 400);
    void (note.tucked ? tuck() : untuck());
  }
  $effect(() => {
    void note?.tucked;
    void tuckReady;
    reconcileTuck();
  });

  // A note that is no longer pinned has no business on screen, wherever it
  // was unpinned or archived: this window hides, lets its own writes land,
  // and closes (store.putAwaySticky).
  $effect(() => {
    if (hasWin && noteId && note && note.pinned === false) void store.putAwaySticky(noteId);
  });

  // ---- tuck away -----------------------------------------------------------
  // A pinned note you want out of the way but not gone: it slides to the
  // nearer side of the screen until only a sliver of card shows, slides in
  // while the pointer is over that sliver, and comes back for good from the
  // same button. Device-local, like window position.
  let winRef: import('@tauri-apps/api/window').Window | null = null;
  let scaleRef = 1;
  let hasWin = $state(false);
  let tucked = $state(false);
  let peeking = $state(false);
  let sliding = false;
  /** Physical position the note returns to. */
  let home: { x: number; y: number } | null = null;
  const PEEK_PX = 20;
  /** How much of the note shows while the pointer hovers a tucked one. */
  const PEEK_FRACTION = 0.5;
  let tuckSide = $state<'left' | 'right'>('right');

  async function slideTo(x: number, y: number, ms = 340) {
    if (!winRef) return;
    const { invoke } = await import('@tauri-apps/api/core');
    sliding = true;
    try {
      await invoke('slide_window', { x, y, ms });
    } finally {
      sliding = false;
    }
  }

  /**
   * Where the note sits hanging off the nearer side edge with `visible`
   * physical pixels of window showing. Tucked = a sliver; hovered = a third.
   */
  async function edgeSpot(visible: number): Promise<{ x: number; y: number } | null> {
    if (!winRef) return null;
    const size = await winRef.outerSize();
    const base = home ?? (await winRef.outerPosition());
    const mon = await screenFor({ x: base.x + size.width / 2, y: base.y + size.height / 2 });
    if (!mon) return null;
    const onRight = base.x + size.width / 2 > mon.position.x + mon.size.width / 2;
    tuckSide = onRight ? 'right' : 'left';
    // Its own height on that screen, even if the screen it was on has gone.
    const y = Math.min(Math.max(base.y, mon.position.y), mon.position.y + mon.size.height - Math.min(size.height, 120));
    return {
      x: onRight ? mon.position.x + mon.size.width - visible : mon.position.x - size.width + visible,
      y,
    };
  }

  /**
   * The screen a note belongs to: the one holding the point, else the nearest.
   * Not "the window's current monitor": a tucked window hangs mostly off the
   * edge, and after a display comes back Windows may have half pulled it in,
   * with its middle on no monitor at all. That answered null, and the note
   * stayed out.
   */
  async function screenFor(pt: { x: number; y: number }) {
    const { availableMonitors, currentMonitor } = await import('@tauri-apps/api/window');
    const all = await availableMonitors().catch(() => []);
    if (!all.length) return currentMonitor();
    let best = all[0];
    let bestD = Infinity;
    for (const m of all) {
      const dx = Math.max(m.position.x - pt.x, 0, pt.x - (m.position.x + m.size.width));
      const dy = Math.max(m.position.y - pt.y, 0, pt.y - (m.position.y + m.size.height));
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }

  /**
   * Tucked means tucked, whatever happened meanwhile. Every 1.5s while tucked:
   * a peek whose pointer has gone ends (the "left" event never comes when the
   * display switched off under it), and a note that isn't where a tucked one
   * sits slides back. Sleep and display power-off move windows without this
   * window seeing it, or while it can't act; this catches it when it can.
   */
  async function keepTucked() {
    if (!tucked || sliding || !winRef) return;
    try {
      scaleRef = await winRef.scaleFactor(); // a display can come back at another scale
      if (peeking) {
        const { cursorPosition } = await import('@tauri-apps/api/window');
        const [c, pos, size] = await Promise.all([cursorPosition(), winRef.outerPosition(), winRef.outerSize()]);
        const over = c.x >= pos.x && c.x < pos.x + size.width && c.y >= pos.y && c.y < pos.y + size.height;
        if (over) return;
        peeking = false;
      }
      if (!tucked || sliding) return;
      const spot = await tuckedSpot();
      if (!spot) return;
      const pos = await winRef.outerPosition();
      if (Math.abs(pos.x - spot.x) > 4 || Math.abs(pos.y - spot.y) > 4) await slideTo(spot.x, spot.y);
    } catch {
      /* the window is closing */
    }
  }
  async function sliverPx(): Promise<number> {
    // A tilted card is inset from the window edge, so show that much more.
    return Math.round((PEEK_PX + (tilt !== 0 ? 14 : 0)) * scaleRef);
  }
  async function tuckedSpot() {
    return edgeSpot(await sliverPx());
  }
  async function peekSpot() {
    if (!winRef) return null;
    const size = await winRef.outerSize();
    return edgeSpot(Math.max(await sliverPx(), Math.round(size.width * PEEK_FRACTION)));
  }

  /** Remember where to come back to (this PC only), and flag the note (everywhere). */
  function persistTuck() {
    if (!noteId) return;
    if (note && !!note.tucked !== tucked) store.update(noteId, { tucked });
    try {
      const key = `notezzz:win:${noteId}`;
      const prev = JSON.parse(localStorage.getItem(key) ?? '{}');
      localStorage.setItem(
        key,
        JSON.stringify({
          ...prev,
          tucked,
          home: home ? { x: Math.round(home.x / scaleRef), y: Math.round(home.y / scaleRef) } : undefined,
        })
      );
    } catch {
      /* private mode */
    }
  }

  async function tuck() {
    if (!winRef || sliding) return;
    home = await winRef.outerPosition();
    const spot = await tuckedSpot();
    if (!spot) return;
    tucked = true;
    peeking = false;
    if (!tuckReady) tuckedByHand = true;
    persistTuck();
    await slideTo(spot.x, spot.y);
  }

  async function untuck() {
    if (!winRef || sliding || !home) return;
    tucked = false;
    peeking = false;
    if (!tuckReady) tuckedByHand = true;
    persistTuck();
    await slideTo(home.x, home.y);
  }

  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  async function onPointerEnter() {
    clearTimeout(leaveTimer);
    if (!tucked || peeking || sliding || !home) return;
    const spot = await peekSpot();
    if (!spot) return;
    peeking = true;
    await slideTo(spot.x, spot.y, 300);
  }
  function onPointerLeave() {
    if (!tucked || !peeking) return;
    clearTimeout(leaveTimer);
    // A short grace period: the window moving under a still pointer fires
    // leave/enter pairs that would otherwise make it jitter.
    leaveTimer = setTimeout(async () => {
      if (!tucked || sliding) return;
      const spot = await tuckedSpot();
      if (!spot) return;
      peeking = false;
      await slideTo(spot.x, spot.y, 300);
    }, 250);
  }

  /** The + on the bar: a new note, already pinned, opened beside this one. */
  async function addPinned() {
    let near: { x: number; y: number } | undefined;
    if (winRef) {
      const p = await winRef.outerPosition();
      near = { x: Math.round(p.x / scaleRef) + 28, y: Math.round(p.y / scaleRef) + 28 };
    }
    await store.createPinned(near);
  }

  /**
   * Resize from the card, not the window. The OS resize edges follow the
   * rectangular window, so on a tilted note they sit in the transparent
   * margin, nowhere near the card's corner. This grip lives on the card and
   * hands the drag to the OS, so the cursor and the resize itself are native.
   */
  type Corner = 'NorthWest' | 'NorthEast' | 'SouthWest' | 'SouthEast';
  async function startResize(e: PointerEvent, corner: Corner) {
    if (!winRef || e.button !== 0) return;
    e.preventDefault();
    await winRef.startResizeDragging(corner);
  }

  // The ⋯ menu, as on the note in the main window: colour and transparency
  // live behind it (each opens in its place), so the bar keeps the same few
  // buttons the note's header has.
  let pop = $state<null | 'menu' | 'color' | 'opacity'>(null);

  // The editor, for undo / redo from the ⋯ menu (as in the main window).
  let edit = $state<{ history(dir: 'undo' | 'redo'): void; canHistory(dir: 'undo' | 'redo'): boolean } | undefined>();
  let histTick = $state(0);
  const canUndo = $derived.by(() => (void histTick, void pop, edit?.canHistory('undo') ?? false));
  const canRedo = $derived.by(() => (void histTick, void pop, edit?.canHistory('redo') ?? false));
  let moreWrap = $state<HTMLElement | null>(null);
  function closeColorsOutside(e: PointerEvent) {
    if (pop && moreWrap && !moreWrap.contains(e.target as Node)) pop = null;
  }

  // Rename without opening the main window: double-click the title (a single
  // click is the drag handle), type, Enter. Escape puts the old name back.
  let editingTitle = $state(false);
  let titleDraft = $state('');
  function startRename() {
    if (!note) return;
    titleDraft = note.title;
    editingTitle = true;
  }
  function commitRename() {
    if (!editingTitle) return;
    editingTitle = false;
    if (noteId && note && titleDraft !== note.title) store.update(noteId, { title: titleDraft.trim() });
  }
  function renameKey(e: KeyboardEvent) {
    if (e.key === 'Enter') commitRename();
    else if (e.key === 'Escape') editingTitle = false;
  }
  function focusIt(el: HTMLInputElement) {
    el.focus();
    el.select();
  }

  async function unpin() {
    if (noteId) store.update(noteId, { pinned: false }); // closes this window
  }

  /** Archive from the desktop: the note leaves the list and comes down off
   *  the desktop (setArchived unpins it, which closes this window). It is
   *  found again, with its Undo, in the main window's archive. */
  function archive() {
    pop = null;
    if (noteId) store.setArchived(noteId, true);
  }
</script>

<svelte:window onpointerdown={closeColorsOutside} />

{#if note}
  <div
    class="sticky"
    class:tilted={tilt !== 0}
    style="
      --tilt: {tilt}deg;
      --note-bg: {bgRgba(pal.bg, note.opacity)};
      --solid-bg: {pal.bg};
      --note-lum: {luminance(pal.bg)};
      --note-header: {bgRgba(pal.header, Math.min(1, note.opacity + 0.08))};
      --note-fg: {pal.fg};
      --note-ink: {pal.ink ?? pal.fg};
      --pat-img: {pal.patternImage ?? 'none'};
      --note-accent: {pal.accent};
      --balloon: {!pal.dark && store.settings.appTheme === 'dark' ? 'var(--app-panel)' : '#fff'};
      --slider-ink: {!pal.dark && store.settings.appTheme === 'dark' ? pal.bg : inkOnWhite(pal.bg, pal.fg)};
      --own-strip: {pal.dark ? 'var(--note-strip-dark)' : 'var(--note-strip)'};
    "
  >
    <header
      class="bar {pal.pattern ? `nz-pat-${pal.pattern}` : ''}"
      class:patterned={!!pal.pattern}
      class:lead={hasWin && tucked && tuckSide === 'right'}
      style={pal.pattern ? `--pat-exact-base: ${pal.header}; --pat-exact-ink: ${pal.inkStrong ?? pal.ink ?? pal.fg}` : undefined}
      data-tauri-drag-region
    >
      {#if hasWin && tucked && tuckSide === 'right'}
        <!-- Tucked to the right edge, only the left of the bar shows: the
             way back has to live there. -->
        <button class="x" data-testid="sticky-tuck" title="Bring it back" aria-label="Bring it back" aria-pressed="true" onclick={() => void untuck()}>
          <Icon name="untuck" />
        </button>
      {/if}
      {#if editingTitle}
        <input
          class="ttl-edit"
          data-testid="sticky-title-input"
          aria-label="Note title"
          bind:value={titleDraft}
          use:focusIt
          onblur={commitRename}
          onkeydown={renameKey}
          onpointerdown={(e) => e.stopPropagation()}
        />
      {:else}
        <span
          class="ttl"
          data-testid="sticky-title"
          data-tauri-drag-region
          role="button"
          tabindex="0"
          title="Double-click to rename"
          ondblclick={startRename}
          onkeydown={(e) => (e.key === 'F2' || e.key === 'Enter') && startRename()}
        >{note.title || 'Note'}</span>
      {/if}
      {#if hasWin && !tucked}
        <button class="x" data-testid="sticky-add" title="New pinned note" aria-label="New pinned note" onclick={addPinned}>
          <Icon name="add" />
        </button>
      {/if}
      <!-- Pinned, shown the way every "on" button is (filled); a tap unpins
           it, which closes this sticky. -->
      <button
        class="x on"
        data-testid="sticky-unpin"
        title="Pinned to the desktop (click to unpin)"
        aria-label="Unpin"
        aria-pressed="true"
        onclick={unpin}
      ><Icon name="pin" /></button>
      {#if hasWin && !(tucked && tuckSide === 'right')}
        <button
          class="x"
          data-testid="sticky-tuck"
          title={tucked ? 'Bring it back' : 'Tuck away to the screen edge'}
          aria-label={tucked ? 'Bring it back' : 'Tuck away'}
          aria-pressed={tucked}
          onclick={() => void (tucked ? untuck() : tuck())}
        >
          <Icon name={tucked ? 'untuck' : 'tuck'} />
        </button>
      {/if}
      {#if !tucked}
        <span class="cwrap" bind:this={moreWrap}>
          <button
            class="x"
            class:on={pop !== null}
            data-testid="sticky-more"
            title="More"
            aria-label="More"
            aria-expanded={pop !== null}
            onclick={() => (pop = pop ? null : 'menu')}
          ><Icon name="more" /></button>
          {#if pop === 'menu'}
            <div class="smenu" role="menu">
              {#if hasWin}
                <button
                  class="mi"
                  role="menuitem"
                  data-testid="sticky-menu-add"
                  onclick={() => {
                    pop = null;
                    void addPinned();
                  }}
                ><Icon name="add" /><span>New pinned note</span></button>
              {/if}
              <!-- Undo, then Redo beneath it; the menu stays open for another step. -->
              <button
                class="mi"
                role="menuitem"
                data-testid="sticky-undo"
                disabled={!canUndo}
                onclick={() => {
                  edit?.history('undo');
                  histTick++;
                }}
              ><Icon name="undo" /><span>Undo</span></button>
              <button
                class="mi"
                role="menuitem"
                data-testid="sticky-redo"
                disabled={!canRedo}
                onclick={() => {
                  edit?.history('redo');
                  histTick++;
                }}
              ><Icon name="redo" /><span>Redo</span></button>
              <button class="mi" role="menuitem" data-testid="sticky-color" onclick={() => (pop = 'color')}>
                <Icon name="palette" /><span>Note color</span>
              </button>
              <button
                class="mi"
                role="menuitemcheckbox"
                aria-checked={!note.keepTicked}
                data-testid="sticky-ticked"
                onclick={() => {
                  pop = null;
                  if (noteId) store.update(noteId, { keepTicked: !note.keepTicked });
                }}
              >
                <Icon name="checklist" /><span>Ticked items sink</span><span class="mv">{note.keepTicked ? 'Off' : 'On'}</span>
              </button>
              <button class="mi" role="menuitem" data-testid="sticky-opacity" onclick={() => (pop = 'opacity')}>
                <Icon name="opacity" /><span>Transparency</span><span class="mv">{Math.round(note.opacity * 100)}%</span>
              </button>
              <button class="mi" role="menuitem" data-testid="sticky-archive" onclick={archive}>
                <Icon name="archive" /><span>Archive</span>
              </button>
            </div>
          {:else if pop === 'color'}
            <div class="cpop">
              <ColorPicker
                paletteId={note.paletteId}
                onPick={(id) => {
                  if (noteId) store.update(noteId, { paletteId: id });
                  if (!id.startsWith('custom:')) pop = null;
                }}
              />
            </div>
          {:else if pop === 'opacity'}
            <div class="opop">
              <VSlider
                value={Math.round(note.opacity * 100)}
                min={20}
                max={100}
                step={5}
                label="Opacity"
                testid="sticky-opacity-slider"
                display="{Math.round(note.opacity * 100)}%"
                onInput={(v) => noteId && store.update(noteId, { opacity: v / 100 })}
              />
            </div>
          {/if}
        </span>
      {/if}
    </header>
    {#if hasWin}
      <!-- Invisible 10px handles on every card corner: the OS resize edges
           follow the window, which on a tilted note is nowhere near the card. -->
      <div class="corner nw" aria-hidden="true" onpointerdown={(e) => startResize(e, 'NorthWest')}></div>
      <div class="corner ne" aria-hidden="true" onpointerdown={(e) => startResize(e, 'NorthEast')}></div>
      <div class="corner sw" aria-hidden="true" onpointerdown={(e) => startResize(e, 'SouthWest')}></div>
      <div class="corner se" aria-hidden="true" onpointerdown={(e) => startResize(e, 'SouthEast')}></div>
    {/if}
    <div class="body">
      {#key note.id}
        <Editor
          bind:this={edit}
          html={note.contentHtml}
          baseSize={note.fontSize}
          keepTicked={note.keepTicked}
          onChange={(html) => noteId && store.update(noteId, { contentHtml: html })}
        />
      {/key}
    </div>
  </div>
{:else}
  <div class="loading">Loading note…<br /><small>{noteId ?? 'no id'}</small></div>
{/if}

<style>
  /* The sticky window is transparent; only the rounded card paints. */
  :global(html),
  :global(body) {
    background: transparent !important;
  }
  /* Tilted stickies inset themselves so the rotated corners stay inside the
     (rectangular) window instead of being clipped. */
  .sticky.tilted {
    inset: 14px;
    transform: rotate(var(--tilt));
  }
  .sticky {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    background-color: var(--note-bg);
    background-image: var(--note-shade), var(--note-wear, none);
    background-size: var(--note-shade-size), 100% 100%;
    background-position: center top, center;
    background-repeat: no-repeat;
    color: var(--note-fg);
    border-radius: var(--sticky-radius);
    overflow: hidden;
    box-shadow: 0 6px 22px rgba(0, 0, 0, 0.28);
    isolation: isolate;
  }
  /* The grain, on top of the shade AND the light, so it dithers both (a
     faint gradient across a big note otherwise steps in visible bands).
     hard-light around neutral grey: it lightens and darkens the colour
     without greying it. Under the note's contents, like the light. */
  .sticky::after {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    /* The grain or paper tile, at the theme's strength. */
    background-image: var(--note-grain);
    background-size: var(--note-grain-size, auto);
    opacity: var(--note-grain-opacity, 1);
    mix-blend-mode: hard-light;
  }
  /* The light from below, added to the note's colour (see NotePane). */
  .sticky::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    background-image: var(--note-light);
    background-size: var(--note-light-size);
    background-position: center bottom;
    background-repeat: no-repeat;
    /* Full on a white note, lightOnDark of it on a black one. */
    opacity: calc(var(--note-light-on-dark) + (1 - var(--note-light-on-dark)) * var(--note-lum, 1));
    mix-blend-mode: plus-lighter;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: var(--btn-gap);
    /* Buttons --edge from the top and right, so the corner button's curve
       runs parallel to the window's (whose radius is button + edge). */
    padding: var(--edge) var(--edge) var(--edge) var(--text-inset); /* title in line with the text */
    /* The adhesive strip, as solid as the theme says (see NotePane). */
    background-color: color-mix(in srgb, var(--note-header) var(--note-header-mix), transparent);
    --pat-base: color-mix(in srgb, var(--note-header) var(--note-header-mix), transparent);
    --pat-ink: color-mix(in srgb, var(--note-ink) var(--note-pat-mix), transparent);
    box-shadow: var(--own-strip, var(--note-strip)); /* the adhesive tint (lighter on dark notes) */
    cursor: move;
    user-select: none;
  }
  /* A pattern's title bar: its exact colours (as in its list row), opaque
     over the note's shade, without the adhesive tint. Contrast is the
     pattern's own (a custom one sets both of its colours). */
  /* Tucked right, the way back leads the bar: in the corner, --edge from
     both sides like the right-hand buttons, not at the title's inset. */
  .bar.lead {
    padding-left: var(--edge);
  }
  .bar.patterned {
    --pat-base: var(--pat-exact-base);
    --pat-ink: var(--pat-exact-ink);
    background-color: var(--pat-exact-base);
    box-shadow: none;
  }
  .ttl {
    flex: 1;
    font-weight: 700;
    font-size: 17px; /* a step under the main window's 20px: a sticky is small */
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ttl-edit {
    flex: 1;
    min-width: 0;
    font: inherit;
    font-weight: 700;
    font-size: 17px;
    padding: 1px 6px;
    margin: -2px 0;
    border: 1px solid var(--note-fg);
    border-radius: var(--radius-sm);
    background: var(--note-bg);
    color: var(--note-fg);
    outline: none;
  }
  .x {
    border: none;
    background: transparent;
    color: var(--note-fg);
    cursor: pointer;
    width: var(--btn);
    height: var(--btn);
    padding: 0;
    border-radius: var(--btn-radius);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  @media (hover: hover) {
    .x:hover {
      background: color-mix(in srgb, var(--note-fg) 8%, transparent);
    }
  }
  .x:active {
    background: color-mix(in srgb, var(--note-fg) 16%, transparent);
  }
  .x.on {
    opacity: 1;
    background: var(--note-fg);
    color: var(--solid-bg, var(--note-bg));
  }
  /* The ⋯ menu: a small sticker, as in the main window. */
  .smenu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 200px;
    padding: var(--edge);
    background: var(--app-panel);
    border: 1px solid var(--app-border);
    border-radius: var(--sticker-radius);
    box-shadow: var(--sticker-shadow);
  }
  .mi {
    display: flex;
    align-items: center;
    gap: 12px;
    font: inherit;
    font-size: 15px;
    font-weight: 400;
    text-align: left;
    padding: 9px 10px;
    border: none;
    border-radius: var(--btn-radius);
    background: transparent;
    color: var(--app-fg);
    cursor: pointer;
  }
  .mi:hover,
  .mi:active {
    background: var(--app-bg);
  }
  .mi:disabled {
    opacity: 0.4;
    cursor: default;
    background: transparent;
  }
  .mi .mv {
    margin-left: auto;
    font-size: 13px;
    color: var(--app-muted);
  }
  .cwrap {
    position: relative;
    display: inline-flex;
  }
  /* Hangs under the bar, right-aligned to its button; scrolls if the sticky
     is shorter than the picker. */
  /* The transparency sticker: cut from the note (its colour, no edge), three
     buttons wide, hanging under its button. */
  .opop {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 5;
    display: flex;
    justify-content: center;
    width: calc(var(--btn) * 3 + 4px);
    /* White, the slider in the note's colour (as in the app's balloon). */
    padding: 20px 0 18px;
    background: var(--balloon, #fff);
    --note-fg: var(--slider-ink);
    color: var(--slider-ink);
    border-radius: var(--sticker-radius);
    box-shadow: var(--sticker-shadow);
  }
  .cpop {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    width: 226px;
    max-height: calc(100vh - 104px); /* bar + bottom toolbar + gaps */
    overflow-y: auto;
    background: var(--app-panel);
    color: var(--app-fg);
    border: 1px solid var(--app-border);
    border-radius: var(--sticker-radius);
    box-shadow: var(--sticker-shadow);
    cursor: default;
  }
  .x:hover {
    opacity: 1;
    background: rgba(0, 0, 0, 0.12);
  }
  .body {
    flex: 1;
    min-height: 0;
  }
  .corner {
    position: absolute;
    width: 10px;
    height: 10px;
    z-index: 2;
  }
  .corner.nw { left: 0; top: 0; cursor: nwse-resize; }
  .corner.ne { right: 0; top: 0; cursor: nesw-resize; }
  .corner.sw { left: 0; bottom: 0; cursor: nesw-resize; }
  .corner.se { right: 0; bottom: 0; cursor: nwse-resize; }
  .loading {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    background: #fbfaf6;
    color: #8a8a82;
    border-radius: var(--radius-lg);
    font-size: 15px;
  }
</style>
