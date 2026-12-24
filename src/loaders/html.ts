import type { DocumentSource, FileInput } from './index.js';
import { inputsOf, readText } from './input.js';
import type { FileLoaderOptions } from './text.js';

/** An HTML page as text, with what a loader needs from its head and its links. */
export interface HtmlText {
  /** The readable text. Headings become Markdown `#` lines and list items `- ` lines. */
  text: string;
  /** The `<title>`. */
  title?: string;
  /** The `<meta name="description">`. */
  description?: string;
  /** Every `href` on an `<a>`, resolved against `baseUrl` when one is given. */
  links: string[];
}

/** Options for `htmlToText()`. */
export interface HtmlToTextOptions {
  /**
   * Keeps only `<main>`, or else `<article>`, when the page has one, dropping navigation, headers,
   * and footers. On by default.
   */
  mainContent?: boolean;
  /** Resolves relative links. */
  baseUrl?: string | URL;
}

const DROPPED_OPEN = /<(script|style|noscript|template|svg|iframe|canvas|head)\b[^<>]*>/gi;
const HEADING_OPEN = /<(h[1-6])\b[^<>]*>/gi;
const BLOCK =
  /<\/?(p|div|section|article|main|header|footer|nav|aside|blockquote|pre|table|thead|tbody|tfoot|tr|ul|ol|dl|dt|dd|figure|figcaption|form|fieldset|address|hr)\b[^<>]*>/gi;
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  euro: '€',
  pound: '£',
  deg: '°',
};

/**
 * Turns HTML into readable text without a DOM: scripts, styles, and the head are dropped, block
 * elements become line breaks, headings become Markdown headings so `splitOnMarkdownHeadings` splits
 * a page at its sections, and entities are decoded. A heuristic, not a browser: it is built for pages
 * whose content is in the HTML, not rendered by script.
 */
export function htmlToText(html: string, options: HtmlToTextOptions = {}): HtmlText {
  const lowerHtml = asciiLower(html);
  const title = extractTagInner(html, lowerHtml, 'title');
  const description = extractMetaDescription(html);

  let body = replacePairedTags(stripComments(html), DROPPED_OPEN, () => '');
  if (options.mainContent ?? true) {
    const lowerBody = asciiLower(body);
    const region = extractTagInner(body, lowerBody, 'main') ?? extractTagInner(body, lowerBody, 'article');
    if (region !== undefined) body = region;
  }

  const links: string[] = [];
  for (const match of body.matchAll(/<a\b([^<>]*)>/gi)) {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"#][^"]*)"|'([^'#][^']*)')/i.exec(match[1] as string);
    if (!hrefMatch) continue;
    const href = decodeEntities(hrefMatch[1] ?? hrefMatch[2] ?? '');
    try {
      links.push(options.baseUrl ? new URL(href, options.baseUrl).href : href);
    } catch {
      // An unparseable href is not a link a loader can follow.
    }
  }

  const text = replacePairedTags(body, HEADING_OPEN, (tag, inner) => {
    return `\n\n${'#'.repeat(Number(tag[1]))} ${inner.replace(/<[^<>]+>/g, '').trim()}\n\n`;
  })
    .replace(/<li\b[^<>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, '\t')
    .replace(BLOCK, '\n')
    .replace(/<[^<>]+>/g, '');

  return {
    text: tidy(decodeEntities(text)),
    ...(title ? { title: tidy(decodeEntities(title)) } : {}),
    ...(description ? { description: decodeEntities(description).trim() } : {}),
    links: [...new Set(links)],
  };
}

/** Options for `loadHtml()`. */
export interface HtmlLoaderOptions extends FileLoaderOptions, HtmlToTextOptions {}

/** HTML files, one document each, with the page title and description in the metadata. */
export async function* loadHtml(
  inputs: FileInput | Iterable<FileInput>,
  options: HtmlLoaderOptions = {},
): AsyncGenerator<DocumentSource> {
  for (const input of inputsOf(inputs)) {
    const { source, text } = await readText(input);
    const page = htmlToText(text, options);
    yield {
      id: source,
      text: page.text,
      source,
      metadata: {
        ...options.metadata,
        ...(page.title ? { title: page.title } : {}),
        ...(page.description ? { description: page.description } : {}),
      },
    };
  }
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (part) => part.toLowerCase());
}

function findClosingTag(lower: string, tag: string, from: number): { start: number; end: number } | undefined {
  const needle = `</${tag}`;
  let search = from;
  while (search < lower.length) {
    const start = lower.indexOf(needle, search);
    if (start === -1) return undefined;
    let i = start + needle.length;
    while (i < lower.length && /\s/.test(lower[i] as string)) i++;
    if (lower[i] === '>') return { start, end: i + 1 };
    search = i;
  }
  return undefined;
}

function stripComments(html: string): string {
  let result = '';
  let pos = 0;
  while (pos < html.length) {
    const start = html.indexOf('<!--', pos);
    if (start === -1) return pos === 0 ? html : result + html.slice(pos);
    const end = html.indexOf('-->', start + 4);
    if (end === -1) return pos === 0 ? html : result + html.slice(pos);
    result += html.slice(pos, start);
    pos = end + 3;
  }
  return result;
}

function replacePairedTags(html: string, openPattern: RegExp, render: (tag: string, inner: string) => string): string {
  const lower = asciiLower(html);
  const missing = new Set<string>();
  const open = new RegExp(openPattern.source, openPattern.flags);
  let result = '';
  let last = 0;
  for (;;) {
    const match = open.exec(html);
    if (!match) return last === 0 ? html : result + html.slice(last);
    const tag = (match[1] as string).toLowerCase();
    if (missing.has(tag)) continue;
    const innerStart = match.index + match[0].length;
    const close = findClosingTag(lower, tag, innerStart);
    if (!close) {
      missing.add(tag);
      continue;
    }
    result += html.slice(last, match.index) + render(tag, html.slice(innerStart, close.start));
    last = close.end;
    open.lastIndex = close.end;
  }
}

function extractTagInner(html: string, lower: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}\\b[^<>]*>`, 'i').exec(html);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  const close = findClosingTag(lower, tag, start);
  return close ? html.slice(start, close.start) : undefined;
}

function extractMetaDescription(html: string): string | undefined {
  for (const match of html.matchAll(/<meta\b([^<>]*)>/gi)) {
    const attrs = match[1] as string;
    if (!/\bname\s*=\s*(?:"description"|'description')/i.test(attrs)) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    if (content) return content[1] ?? content[2];
  }
  return undefined;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
