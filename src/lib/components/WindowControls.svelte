<script lang="ts">
  // Minimise, maximise and close for the Windows app's main window, which
  // draws its own frame (see "own frame" in app.css): Windows rounds its own
  // frame at a fixed 8px, and this window's corners are a note's.
  //
  // They float in the window's top right corner, over whichever bar is
  // there (the list's header, or the note's title bar beside the list), and
  // over anything opened on top (Settings, the sign-in screen): a window can
  // always be closed. Each bar leaves them room (--winctl).
  import { isDesktop } from '$lib/storage/backend';

  let { ink, maximized }: { ink: string; maximized: boolean } = $props();

  async function act(what: 'minimize' | 'toggleMaximize' | 'close') {
    if (!isDesktop()) return; // the layout's stand-in in a browser (tests)
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow()[what]();
    } catch (e) {
      console.error('window', what, e);
    }
  }
</script>

<div class="winctl" data-testid="window-controls" style="color: {ink}">
  <button data-testid="win-minimise" title="Minimise" aria-label="Minimise" onclick={() => act('minimize')}>
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 10h10" /></svg>
  </button>
  <button
    data-testid="win-maximise"
    title={maximized ? 'Restore' : 'Maximise'}
    aria-label={maximized ? 'Restore' : 'Maximise'}
    onclick={() => act('toggleMaximize')}
  >
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      {#if maximized}
        <path d="M5.5 8h6.5v6.5H5.5zM8 8V5.5h6.5V12H12" />
      {:else}
        <path d="M5.5 5.5h9v9h-9z" />
      {/if}
    </svg>
  </button>
  <button class="close" data-testid="win-close" title="Close" aria-label="Close" onclick={() => act('close')}>
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" /></svg>
  </button>
</div>

<style>
  .winctl {
    position: fixed;
    top: 0;
    right: 0;
    z-index: 200; /* over Settings and every balloon */
    display: flex;
    gap: var(--btn-gap);
    /* The buttons sit the edge in from the top and the right, like every
       bar's: the last one is concentric with the window's corner. */
    padding: var(--edge);
    transition: color 0.28s;
  }
  button {
    width: var(--btn);
    height: var(--btn);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: var(--btn-radius);
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  svg {
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  button:hover {
    background: color-mix(in srgb, currentColor 10%, transparent);
  }
  button:active {
    background: color-mix(in srgb, currentColor 18%, transparent);
  }
  /* Close: the red every Windows window answers with. */
  button.close:hover,
  button.close:active {
    background: #c42b1c;
    color: #fff;
  }
</style>
