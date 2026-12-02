// ═══════════════════════════════════════════════════════════════
// Tracked changes for deal contracts: a side proposes new wording for a
// line; the change is shown as struck-through / inserted text and, when
// accepted, written into the section's HTML.
// ═══════════════════════════════════════════════════════════════

import {
  decodeHtmlEntities,
  htmlToParagraphs,
} from './html-to-paragraphs.util';

export interface LineChange {
  before: string;
  after: string;
  del: string;
  ins: string;
  offset: number;
  addedLines: string[];
  kind: 'replace' | 'add';
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * What changes between a line and its proposed wording. The first line of
 * `proposed` replaces the line; any further lines are added after it.
 * Only the part that differs is kept: the words in common at the start and
 * end are left out, so "five years" → "three years" is five → three.
 */
export function describeLineChange(line: string, proposed: string): LineChange {
  const [first = '', ...rest] = String(proposed ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l, i) => i === 0 || l);
  const before = line;
  const after = first;
  const a = before.match(/\s+|[^\s]+/g) ?? [];
  const b = after.match(/\s+|[^\s]+/g) ?? [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const offset = a.slice(0, start).join('').length;
  const del = a.slice(start, endA).join('');
  const ins = b.slice(start, endB).join('');
  return {
    before,
    after,
    del,
    ins,
    offset,
    addedLines: rest,
    kind: del ? 'replace' : 'add',
  };
}

// ───────────────────────────────────────────────────────────────
// Applying an accepted change
//
// A change is stored as plain text (the line before and after), but a
// section is stored as HTML, where the same line may be broken up by bold,
// italics, links, colour spans, non-breaking spaces and so on. Accepting a
// change must still just work, so the edit is made on the HTML itself:
//
//  1. The line is found by its position, using exactly the same splitting
//     as `htmlToParagraphs` (so line numbers always agree), not by
//     searching for its text — a sentence that appears twice is no problem.
//  2. Only the words that differ are edited. Every tag stays where it was,
//     so bold, links and spans around and inside the line are kept.
//  3. The result is read back and must say what the proposal says, or
//     nothing is changed.
// ───────────────────────────────────────────────────────────────

const BLOCK_END = /<\/(?:p|div|li|h[1-6])>/gi;
// Inline elements that are left empty when all of their text was replaced.
const EMPTY_INLINE =
  /<(strong|b|em|i|u|s|strike|span|a|font|mark|sub|sup|small)(?:\s[^>]*)?><\/\1>/gi;

const escapeText = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

interface Segment {
  start: number;
  end: number; // start of the closing tag (or end of html)
  closeEnd: number; // just after the closing tag
}

/** The pieces `htmlToParagraphs` reads, with where each sits in the HTML. */
function segmentsOf(html: string): Segment[] {
  const out: Segment[] = [];
  const re = new RegExp(BLOCK_END.source, 'gi');
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    out.push({ start: last, end: m.index, closeEnd: m.index + m[0].length });
    last = m.index + m[0].length;
  }
  out.push({ start: last, end: html.length, closeEnd: html.length });
  return out;
}

const isBlank = (chunk: string) =>
  !decodeHtmlEntities(chunk.replace(/<[^>]+>/g, '')).trim();

interface Piece {
  tag: boolean;
  text: string; // decoded character for text pieces
  raw: string;
}

/** A chunk of HTML as tags and single text characters, in order. */
function pieces(chunk: string): Piece[] {
  const re = /<[^>]+>|&(?:nbsp|amp|lt|gt|quot|apos|#39);|[\s\S]/g;
  const out: Piece[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(chunk))) {
    const raw = m[0];
    if (raw.length > 1 && raw[0] === '<')
      out.push({ tag: true, text: '', raw });
    else out.push({ tag: false, text: decodeHtmlEntities(raw), raw });
  }
  return out;
}

/**
 * Writes a line's new wording into a section's HTML, keeping its formatting.
 * `lineIndex` is the line's position as `htmlToParagraphs` numbers them.
 * Extra lines in `addedLines` become new paragraphs (or list items) after
 * it. Returns null — changing nothing — only when the line no longer reads
 * as it did when the change was proposed, or the result can't be verified.
 */
export function applyLineChangeToHtml(
  html: string,
  lineIndex: number,
  before: string,
  after: string,
  addedLines: string[] = [],
): string | null {
  const source = html ?? '';
  const seg = segmentsOf(source).filter(
    (g) => !isBlank(source.slice(g.start, g.end)),
  )[lineIndex];
  if (!seg) return null;

  const chunk = source.slice(seg.start, seg.end);
  const ps = pieces(chunk);

  // The line's text the way it reads: whitespace collapsed and trimmed,
  // each character remembering which pieces it came from.
  const chars: { c: string; from: number; to: number }[] = [];
  ps.forEach((p, i) => {
    if (p.tag) return;
    const ws = /\s/.test(p.text);
    const prev = chars[chars.length - 1];
    if (ws) {
      if (!prev || prev.c === ' ') return;
      chars.push({ c: ' ', from: i, to: i + 1 });
    } else chars.push({ c: p.text, from: i, to: i + 1 });
  });
  if (chars.length && chars[chars.length - 1].c === ' ') chars.pop();
  const plain = chars.map((x) => x.c).join('');
  if (plain !== norm(before)) return null;

  const change = describeLineChange(plain, norm(after));
  let edited = chunk;
  if (change.del || change.ins) {
    let cutFrom: number; // first piece to rewrite
    let cutTo: number; // piece after the last one to rewrite
    if (change.del) {
      cutFrom = chars[change.offset].from;
      cutTo = chars[change.offset + change.del.length - 1].to;
    } else if (change.offset > 0) {
      cutFrom = cutTo = chars[change.offset - 1].to;
    } else {
      cutFrom = cutTo = chars[0].from;
    }
    // Keep every tag in the stretch being rewritten (so nothing is left
    // open or closed twice), drop its text, and put the new words first.
    const keptTags = ps
      .slice(cutFrom, cutTo)
      .filter((p) => p.tag)
      .map((p) => p.raw)
      .join('');
    edited =
      ps
        .slice(0, cutFrom)
        .map((p) => p.raw)
        .join('') +
      escapeText(change.ins) +
      keptTags +
      ps
        .slice(cutTo)
        .map((p) => p.raw)
        .join('');
    let prevLen: number;
    do {
      prevLen = edited.length;
      edited = edited.replace(EMPTY_INLINE, '');
    } while (edited.length !== prevLen);
  }

  const closing = source.slice(seg.end, seg.closeEnd);
  const asItem = /^<\/li>$/i.test(closing);
  const extra = addedLines
    .map((l) =>
      asItem ? `<li>${escapeText(l)}</li>` : `<p>${escapeText(l)}</p>`,
    )
    .join('');
  const out =
    source.slice(0, seg.start) +
    edited +
    closing +
    extra +
    source.slice(seg.closeEnd);

  // Sanity: the line must now read as proposed, and the other lines must be
  // exactly where they were (plus any added ones).
  const expected = htmlToParagraphs(source).map(norm);
  expected.splice(lineIndex, 1, norm(after), ...addedLines.map(norm));
  const now = htmlToParagraphs(out).map(norm);
  if (now.length !== expected.length || now.some((l, i) => l !== expected[i]))
    return null;
  return out;
}
