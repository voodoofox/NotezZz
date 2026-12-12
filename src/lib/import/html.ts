// What an imported note may say, in the editor's own words.
//
// A note's text is stored as the HTML the editor writes. Text from another
// app is rebuilt here, tag by tag, into that same small vocabulary
// (paragraphs, headings, lists, checklists, bold/italic/underline/strike,
// code, links): nothing of the file's own markup is carried over as it
// stands, so nothing in a file can bring a script, a style or a tracker.

export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A link a note may carry: the web and mail, nothing that runs. */
export function safeHref(href: string | null | undefined): string | null {
  const url = (href ?? '').trim();
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}

/** Plain text, a paragraph a line: the way it was typed. */
export function textToHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n');
  return lines.map((l) => `<p>${linkify(esc(l))}</p>`).join('');
}

/** Bare web addresses in escaped text become links. */
function linkify(escaped: string): string {
  return escaped.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (_, lead: string, url: string) => {
    return `${lead}<a href="${url}">${url}</a>`;
  });
}

/** A checklist in the editor's form. */
export function checklistHtml(items: { text: string; checked: boolean }[]): string {
  if (items.length === 0) return '';
  const li = items
    .map(
      (i) =>
        `<li data-checked="${i.checked}" data-type="taskItem"><label><input type="checkbox"${i.checked ? ' checked="checked"' : ''}><span></span></label><div><p>${linkify(esc(i.text))}</p></div></li>`
    )
    .join('');
  return `<ul data-type="taskList">${li}</ul>`;
}

// ---- HTML from another app ----------------------------------------------------

const DROP = new Set(['script', 'style', 'head', 'title', 'meta', 'link', 'iframe', 'object', 'embed', 'svg', 'template', 'noscript']);
const BLOCKS: Record<string, string> = {
  p: 'p',
  div: 'p',
  h1: 'h1',
  h2: 'h2',
  h3: 'h3',
  h4: 'h3',
  h5: 'h3',
  h6: 'h3',
  blockquote: 'blockquote',
  pre: 'pre',
};
const MARKS: Record<string, string> = {
  b: 'strong',
  strong: 'strong',
  i: 'em',
  em: 'em',
  u: 'u',
  s: 's',
  strike: 's',
  del: 's',
  code: 'code',
};

/** The marks a span's inline style asks for (Keep writes bold that way). */
function styleMarks(el: Element): string[] {
  const style = el.getAttribute('style') ?? '';
  const out: string[] = [];
  const weight = /font-weight:\s*([^;]+)/i.exec(style)?.[1].trim();
  if (weight && (weight === 'bold' || Number(weight) >= 600)) out.push('strong');
  if (/font-style:\s*italic/i.test(style)) out.push('em');
  if (/text-decoration[^;]*:\s*[^;]*underline/i.test(style)) out.push('u');
  if (/text-decoration[^;]*:\s*[^;]*line-through/i.test(style)) out.push('s');
  return out;
}

function inlineHtml(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return esc(node.textContent ?? '');
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (DROP.has(tag)) return '';
  if (tag === 'br') return '<br>';
  let inner = Array.from(el.childNodes).map(inlineHtml).join('');
  if (!inner) return '';
  if (tag === 'a') {
    const href = safeHref(el.getAttribute('href'));
    return href ? `<a href="${esc(href)}">${inner}</a>` : inner;
  }
  const marks = MARKS[tag] ? [MARKS[tag]] : styleMarks(el);
  for (const m of marks) inner = `<${m}>${inner}</${m}>`;
  return inner;
}

const isBlock = (n: Node) =>
  n.nodeType === Node.ELEMENT_NODE && /^(p|div|h[1-6]|ul|ol|li|blockquote|pre|hr|table|tr|section|article)$/i.test((n as Element).tagName);

function listHtml(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const items = Array.from(el.children)
    .filter((c) => c.tagName.toLowerCase() === 'li')
    .map((li) => `<li>${blocksHtml(li) || '<p></p>'}</li>`)
    .join('');
  return items ? `<${tag}>${items}</${tag}>` : '';
}

/** A container's children as blocks: loose text and marks gather into paragraphs. */
function blocksHtml(parent: Node): string {
  let out = '';
  let run = '';
  const flush = () => {
    if (run.replace(/<br>/g, '').trim()) out += `<p>${run.trim()}</p>`;
    run = '';
  };
  for (const node of Array.from(parent.childNodes)) {
    if (!isBlock(node)) {
      run += inlineHtml(node);
      continue;
    }
    flush();
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'ul' || tag === 'ol') out += listHtml(el);
    else if (tag === 'hr') out += '<hr>';
    else if (tag === 'pre') out += `<pre><code>${esc(el.textContent ?? '')}</code></pre>`;
    else if (BLOCKS[tag] && !Array.from(el.childNodes).some(isBlock)) {
      const inner = Array.from(el.childNodes).map(inlineHtml).join('');
      out += `<${BLOCKS[tag]}>${inner}</${BLOCKS[tag]}>`;
    } else out += blocksHtml(el); // a wrapper: what is inside it counts
  }
  flush();
  return out;
}

/** HTML from another app, rebuilt in the editor's vocabulary. */
export function cleanHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return blocksHtml(doc.body);
}

/** The words of a piece of HTML, spacing aside: for telling two versions apart. */
export function wordsOf(html: string): string {
  const doc = new DOMParser().parseFromString(html.replace(/<(br|\/p|\/div|\/li|\/h\d)>/gi, '$& '), 'text/html');
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}

// ---- Markdown -----------------------------------------------------------------

export interface MarkdownResult {
  html: string;
  /** Pictures the text points to, in order; each stands in the HTML as
   *  <img src="import:N"> until it is read (or dropped). */
  images: string[];
}

/** Inline Markdown in one line of text. */
function mdInline(text: string, images: string[]): string {
  // Code first, kept aside: nothing inside it is Markdown.
  const kept: string[] = [];
  const keep = (html: string) => `\u0000${kept.push(html) - 1}\u0000`;
  let s = text.replace(/`([^`]+)`/g, (_, code: string) => keep(`<code>${esc(code)}</code>`));
  s = esc(s);
  // Pictures, then links (escaped text: the brackets and parentheses survive).
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^)]*&quot;)?\)/g, (_, _alt: string, src: string) => {
    images.push(src.replace(/&amp;/g, '&'));
    return keep(`<img src="import:${images.length - 1}">`);
  });
  s = s.replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, (_, src: string) => {
    images.push(src);
    return keep(`<img src="import:${images.length - 1}">`);
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^)]*&quot;)?\)/g, (_, label: string, url: string) => {
    const href = safeHref(url.replace(/&amp;/g, '&'));
    return href ? keep(`<a href="${esc(href)}">`) + label + keep('</a>') : label;
  });
  // Obsidian's [[Note]] and [[Note|shown]]: the words stay.
  s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1');
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_, url: string) => keep(`<a href="${url}">${url}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<\u0000]+[^\s<\u0000.,;:!?)\]'"])/g, (_, lead: string, url: string) => {
    return lead + keep(`<a href="${url}">${url}</a>`);
  });
  s = s
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__([^_\n]+?)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/\*([^*\s][^*\n]*?)\*/g, '<em>$1</em>')
    .replace(/(^|[^\w])_([^_\s][^_\n]*?)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+?)~~/g, '<s>$1</s>')
    .replace(/==([^=\n]+?)==/g, '$1');
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!~>|])/g, '$1');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => kept[Number(i)]);
}

interface Item {
  indent: number;
  kind: 'ul' | 'ol' | 'task';
  checked: boolean;
  text: string;
}

const LIST_LINE = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;

function listItem(line: string): Item | null {
  const m = LIST_LINE.exec(line);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, '    ').length;
  const task = m[4] !== undefined && m[2] !== undefined;
  return {
    indent,
    kind: task ? 'task' : m[2] ? 'ul' : 'ol',
    checked: task && m[4] !== ' ',
    text: task || m[4] === undefined ? m[5] : `[${m[4]}] ${m[5]}`,
  };
}

/** A run of list lines as nested lists (by indentation). */
function mdList(items: Item[], images: string[]): string {
  let at = 0;
  const level = (indent: number): string => {
    let html = '';
    while (at < items.length && items[at].indent >= indent) {
      const kind = items[at].kind;
      const open = kind === 'task' ? '<ul data-type="taskList">' : `<${kind}>`;
      const close = kind === 'ol' ? '</ol>' : '</ul>';
      html += open;
      while (at < items.length && items[at].indent >= indent && items[at].kind === kind) {
        const it = items[at++];
        const text = `<p>${mdInline(it.text, images)}</p>`;
        // What is indented further belongs to this item.
        const deeper = at < items.length && items[at].indent > it.indent ? level(items[at].indent) : '';
        html +=
          kind === 'task'
            ? `<li data-checked="${it.checked}" data-type="taskItem"><label><input type="checkbox"${it.checked ? ' checked="checked"' : ''}><span></span></label><div>${text}${deeper}</div></li>`
            : `<li>${text}${deeper}</li>`;
        if (at < items.length && items[at].indent < indent) break;
      }
      html += close;
      if (at < items.length && items[at].indent < indent) break;
    }
    return html;
  };
  // A list that begins indented and then steps back out is still one list.
  let html = '';
  while (at < items.length) html += level(items[at].indent);
  return html;
}

/**
 * Markdown as notes apps write it (Obsidian, Notion, Joplin, Simplenote,
 * Bear): headings, lists and checklists (nested by indentation), quotes,
 * code, rules, links, pictures, bold/italic/strike. Lines of one paragraph
 * stay lines: in a note, a line break is a line break.
 */
export function markdownToHtml(md: string): MarkdownResult {
  const images: string[] = [];
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  let html = '';
  let para: string[] = [];
  const flush = () => {
    if (para.length) html += `<p>${para.map((l) => mdInline(l, images)).join('<br>')}</p>`;
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      html += `<pre><code>${esc(code.join('\n'))}</code></pre>`;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      const h = Math.min(heading[1].length, 3);
      html += `<h${h}>${mdInline(heading[2], images)}</h${h}>`;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      html += '<hr>';
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ''));
      i--;
      html += `<blockquote><p>${quote.map((l) => mdInline(l, images)).join('<br>')}</p></blockquote>`;
      continue;
    }
    if (listItem(line)) {
      flush();
      const items: Item[] = [];
      for (; i < lines.length; i++) {
        const it = listItem(lines[i]);
        if (it) items.push(it);
        else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length) items[items.length - 1].text += ' ' + lines[i].trim();
        else break;
      }
      i--;
      html += mdList(items, images);
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return { html, images };
}
