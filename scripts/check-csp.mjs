// Before the web app is uploaded: does its policy let its own scripts run?
//
// build/index.html carries a Content-Security-Policy (svelte.config.js)
// that names each inline script by its hash. A script whose hash is not
// there does not run: the page would be blank for everyone, with nothing
// said. So the deploy stops here if any inline script of the built page is
// missing from the policy (or the policy itself is).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'build/index.html';
const html = readFileSync(file, 'utf8');
const policy = /<meta http-equiv="content-security-policy" content="([^"]*)"/i.exec(html)?.[1];
if (!policy) {
  console.error(`${file}: no Content-Security-Policy (was BASE_PATH set for the build?)`);
  process.exit(1);
}
const scriptSrc = policy.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src ')) ?? '';
if (!scriptSrc || scriptSrc.includes("'unsafe-inline'")) {
  console.error(`${file}: the policy has no script-src, or one that lets any inline script run`);
  process.exit(1);
}
let missing = 0;
let count = 0;
for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
  count += 1;
  // As the browser hashes it: the HTML parser reads CRLF as LF.
  const hash = `'sha256-${createHash('sha256').update(m[1].replace(/\r\n/g, '\n')).digest('base64')}'`;
  if (!scriptSrc.includes(hash)) {
    missing += 1;
    console.error(`${file}: inline script not in the policy: ${m[1].trim().slice(0, 60)}...`);
  }
}
if (missing) process.exit(1);
console.log(`${file}: policy covers its ${count} inline scripts`);
