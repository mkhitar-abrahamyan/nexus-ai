import type { DocumentSource, FileInput } from './index.js';
import { inputsOf, readText } from './input.js';
import type { FileLoaderOptions } from './text.js';

/** A Markdown file taken apart: its front matter, its title, and its body. */
export interface MarkdownDocument {
  /** The body, without the front matter. */
  text: string;
  /** Fields from a leading `---` block: strings, numbers, booleans, and inline `[a, b]` lists. */
  frontMatter: Record<string, unknown>;
  /** The front matter's `title`, or else the first `#` heading. */
  title?: string;
}

/**
 * Splits off a Markdown file's front matter and finds its title. The front matter is read as flat
 * `key: value` lines — the subset almost every docs site uses — so no YAML parser is needed; a
 * nested value is kept as its raw text.
 */
export function parseMarkdown(markdown: string): MarkdownDocument {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  const frontMatter: Record<string, unknown> = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const field = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (field) frontMatter[field[1]] = scalar(field[2].trim());
    }
  }
  const text = match ? markdown.slice(match[0].length) : markdown;
  const title = typeof frontMatter.title === 'string' ? frontMatter.title : extractHeading(text);
  return { text, frontMatter, ...(title ? { title } : {}) };
}

/** Finds the first `#` ATX heading in one linear pass without regex backtracking. */
function extractHeading(text: string): string | undefined {
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    let lineEnd = end > start && text[end - 1] === '\r' ? end - 1 : end;
    if (text[start] === '#' && start + 1 < lineEnd && (text[start + 1] === ' ' || text[start + 1] === '\t')) {
      let i = start + 1;
      while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i++;
      while (lineEnd > i && (text[lineEnd - 1] === ' ' || text[lineEnd - 1] === '\t')) lineEnd--;
      let stripped = lineEnd;
      while (stripped > i && text[stripped - 1] === '#') stripped--;
      if (stripped < lineEnd && (stripped === i || text[stripped - 1] === ' ' || text[stripped - 1] === '\t')) {
        lineEnd = stripped;
        while (lineEnd > i && (text[lineEnd - 1] === ' ' || text[lineEnd - 1] === '\t')) lineEnd--;
      }
      if (lineEnd > i) return text.slice(i, lineEnd);
    }
    start = end + 1;
  }
  return undefined;
}

/** Options for `loadMarkdown()`. */
export interface MarkdownLoaderOptions extends FileLoaderOptions {
  /**
   * Removes Markdown syntax — link targets, images, emphasis, and code fences — leaving the words.
   * Off by default, because headings are what `splitOnMarkdownHeadings` splits on and models read
   * Markdown well.
   */
  plainText?: boolean;
}

/**
 * Markdown files, one document each. Front matter and the title go into the metadata, so a filter can
 * select by them; ingest with `splitOnMarkdownHeadings` so no chunk spans two sections.
 */
export async function* loadMarkdown(
  inputs: FileInput | Iterable<FileInput>,
  options: MarkdownLoaderOptions = {},
): AsyncGenerator<DocumentSource> {
  for (const input of inputsOf(inputs)) {
    const { source, text } = await readText(input);
    const parsed = parseMarkdown(text);
    yield {
      id: source,
      text: options.plainText ? markdownToPlainText(parsed.text) : parsed.text,
      source,
      metadata: {
        ...options.metadata,
        ...parsed.frontMatter,
        ...(parsed.title ? { title: parsed.title } : {}),
      },
    };
  }
}

/** Markdown with its syntax removed and its words kept. */
export function markdownToPlainText(markdown: string): string {
  const withoutLinks = stripMarkdownLinks(stripMarkdownLinks(markdown.replace(/^(```|~~~).*$/gm, ''), true), false);
  return withoutLinks
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strips `![alt](url)` (when `imagesOnly`) or `[label](url)` in one linear pass. */
function stripMarkdownLinks(text: string, imagesOnly: boolean): string {
  const needle = imagesOnly ? '![' : '[';
  let result = '';
  let last = 0;
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(needle, pos);
    if (start === -1) return last === 0 ? text : result + text.slice(last);
    const labelStart = start + needle.length;
    const closeBracket = text.indexOf(']', labelStart);
    if (closeBracket === -1) return last === 0 ? text : result + text.slice(last);
    if (text[closeBracket + 1] !== '(' || (!imagesOnly && closeBracket === labelStart)) {
      pos = closeBracket + 1;
      continue;
    }
    const closeParen = text.indexOf(')', closeBracket + 2);
    if (closeParen === -1) return last === 0 ? text : result + text.slice(last);
    result += text.slice(last, start) + text.slice(labelStart, closeBracket);
    last = closeParen + 1;
    pos = last;
  }
  return last === 0 ? text : result + text.slice(last);
}

function scalar(value: string): unknown {
  if (/^(['"]).*\1$/.test(value)) return value.slice(1, -1);
  if (value === 'true' || value === 'false') return value === 'true';
  if (value !== '' && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/^\[.*\]$/.test(value)) {
    return value
      .slice(1, -1)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map(scalar);
  }
  return value;
}
