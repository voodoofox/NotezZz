// Tauri doesn't have a Node.js server to do proper SSR
// so we use adapter-static with a fallback to index.html to put the site in SPA mode
// See: https://svelte.dev/docs/kit/single-page-apps
// See: https://v2.tauri.app/start/frontend/sveltekit/ for more info
import adapter from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// ---- what the web app may load and run (its Content-Security-Policy) -------
// A note is HTML, and it arrives from elsewhere: pasted, shared, imported,
// synced. The editor only keeps what its schema knows, and this is the wall
// behind it: a script that got into the page some other way does not run,
// because the page only runs its own files, Google's sign-in and picker,
// and the inline scripts named here by their hash. (The page holds the
// Drive sign-in: a script running in it could read and write the notes.)
//
// Web build only (deploy-web.ps1 sets BASE_PATH). The PC and Android apps
// get theirs from tauri.conf.json, with the hashes added by Tauri itself;
// the dev server has none (Vite injects scripts of its own).
const web = !!process.env.BASE_PATH;

// The inline script in app.html (the theme, before first paint), as the
// browser will hash it: the HTML parser reads CRLF as LF.
const appHtml = readFileSync(new URL("./src/app.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const inlineScripts = [...appHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
  (m) => `sha256-${createHash("sha256").update(m[1]).digest("base64")}`
);

const GOOGLE_SIGN_IN = "https://accounts.google.com";
const csp = {
  // SvelteKit adds the hashes of its own inline scripts.
  mode: "hash",
  directives: {
    "default-src": ["self"],
    "script-src": ["self", ...inlineScripts, `${GOOGLE_SIGN_IN}/gsi/client`, "https://apis.google.com"],
    // Styles are set on elements all over (a note's colour is one); a
    // style cannot run code.
    "style-src": ["self", "unsafe-inline", `${GOOGLE_SIGN_IN}/gsi/style`],
    // Pictures already in notes from before pasted ones were taken in as
    // data may still point at the web.
    "img-src": ["self", "data:", "blob:", "https:"],
    "media-src": ["self", "data:", "blob:"],
    "font-src": ["self", "data:"],
    "connect-src": [
      "self",
      "https://www.googleapis.com",
      "https://oauth2.googleapis.com",
      "https://openidconnect.googleapis.com",
      GOOGLE_SIGN_IN,
      "https://apis.google.com",
      "https://content.googleapis.com",
      "https://api.github.com",
    ],
    // Google's sign-in and the Drive folder picker open in frames.
    "frame-src": [GOOGLE_SIGN_IN, "https://docs.google.com", "https://drive.google.com", "https://content.googleapis.com"],
    "worker-src": ["self"],
    "manifest-src": ["self"],
    "object-src": ["none"],
    "base-uri": ["self"],
    "form-action": ["self"],
  },
};

/** @type {import('@sveltejs/kit').Config} */
const config = {
  preprocess: vitePreprocess(),
  kit: {
    adapter: adapter({
      fallback: "index.html",
    }),
    // Desktop serves at root (BASE_PATH unset); the web host serves the app
    // under /NotezZz. Set BASE_PATH=/NotezZz when building the web bundle.
    paths: {
      base: process.env.BASE_PATH ?? "",
    },
    // The offline shell is for the installed PWA only. Auto-registration put
    // it in the desktop app too, where it pinned the main window to the build
    // it first cached (WebView2 never let it update): every release after
    // 0.17.0 ran on desktop with 0.17.0's shell. +layout registers it on web.
    serviceWorker: {
      register: false,
    },
    ...(web ? { csp } : {}),
  },
};

export default config;
