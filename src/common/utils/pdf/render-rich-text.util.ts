import * as PDFDocument from 'pdfkit';
import { parse, HTMLElement, Node } from 'node-html-parser';
import {
  applyHouseNumbering,
  hasHouseStyle,
  kindOf,
  type HouseBlock,
} from '../contract-house-style.util';

type FontCategory = 'sans' | 'serif' | 'mono';

interface TextStyle {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  align: 'left' | 'center' | 'right' | 'justify';
  fontCategory: FontCategory;
  // Real point size, already converted from the editor's CSS px —
  // null means "use whatever size the enclosing block chose"
  // (11pt body text, or the heading's own size).
  fontSize: number | null;
}

const DEFAULT_STYLE: TextStyle = {
  bold: false,
  italic: false,
  underline: false,
  align: 'left',
  fontCategory: 'sans',
  fontSize: null,
};
const HEADING_SIZES: Record<string, number> = { h1: 18, h2: 15, h3: 13 };

// PDFKit ships exactly 14 built-in fonts: Helvetica, Times, Courier
// (each with Bold/Oblique/BoldOblique), Symbol, and ZapfDingbats —
// nothing else is available without embedding a real TTF file.
// Arial, Calibri, Trebuchet MS, Georgia, and Verdana are proprietary
// Microsoft fonts we have no license to embed, so a tenant's exact
// typeface choice maps to the closest of the three real families
// (sans-serif, serif, or monospace) rather than being silently
// dropped — the category the tenant picked survives, even if the
// exact glyphs don't.
function fontCategoryFor(fontFamilyValue: string): FontCategory {
  const v = fontFamilyValue.toLowerCase();
  if (
    v.includes('times') ||
    v.includes('georgia') ||
    v.includes('garamond') ||
    v.includes('cambria') ||
    v.includes('book antiqua') ||
    v.includes('serif')
  ) {
    return 'serif';
  }
  if (v.includes('courier') || v.includes('mono')) {
    return 'mono';
  }
  return 'sans';
}

const FONT_FAMILIES: Record<
  FontCategory,
  { regular: string; bold: string; italic: string; boldItalic: string }
> = {
  sans: {
    regular: 'Helvetica',
    bold: 'Helvetica-Bold',
    italic: 'Helvetica-Oblique',
    boldItalic: 'Helvetica-BoldOblique',
  },
  serif: {
    regular: 'Times-Roman',
    bold: 'Times-Bold',
    italic: 'Times-Italic',
    boldItalic: 'Times-BoldItalic',
  },
  mono: {
    regular: 'Courier',
    bold: 'Courier-Bold',
    italic: 'Courier-Oblique',
    boldItalic: 'Courier-BoldOblique',
  },
};

function fontFor(style: TextStyle): string {
  const set = FONT_FAMILIES[style.fontCategory];
  if (style.bold && style.italic) return set.boldItalic;
  if (style.bold) return set.bold;
  if (style.italic) return set.italic;
  return set.regular;
}

// CSS px and PDF pt are both real, fixed-ratio units — a CSS pixel
// is defined as 1/96 inch, a point as 1/72 inch, so 1px = 0.75pt
// exactly. Treating the editor's px values as pt directly (skipping
// this conversion) would render everything a third too large.
const PX_TO_PT = 0.75;

// Reads every inline style this editor can actually produce —
// alignment, font-size, and font-family (as a real CSS value, or as
// the face="" attribute execCommand('fontName', …) writes on a
// <font> tag in most browsers) — falling back to whatever the
// enclosing block already resolved to.
function extractInlineStyle(el: HTMLElement, inherited: TextStyle): TextStyle {
  const styleAttr = el.getAttribute?.('style') ?? '';
  const alignMatch = styleAttr.match(
    /text-align:\s*(left|center|right|justify)/,
  );
  const sizeMatch = styleAttr.match(/font-size:\s*(\d+(?:\.\d+)?)(px|pt)/);
  const familyMatch = styleAttr.match(/font-family:\s*([^;]+)/);
  const faceAttr =
    el.tagName?.toLowerCase() === 'font' ? el.getAttribute?.('face') : null;

  return {
    ...inherited,
    align: (alignMatch?.[1] as TextStyle['align']) ?? inherited.align,
    // the editor writes px (or pt, in the contract house style); a point is
    // already a point, a px is three quarters of one
    fontSize: sizeMatch
      ? parseFloat(sizeMatch[1]) * (sizeMatch[2] === 'pt' ? 1 : PX_TO_PT)
      : inherited.fontSize,
    fontCategory: familyMatch
      ? fontCategoryFor(familyMatch[1])
      : faceAttr
        ? fontCategoryFor(faceAttr)
        : inherited.fontCategory,
  };
}

const BLOCK_TAGS = new Set([
  'section',
  'p',
  'div',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'table',
  'blockquote',
]);

// A container only counts as "transparent" (its children rendered
// as separate blocks) if it actually has a block-level child.
// <p>Some <b>bold</b> text</p> must still render as one inline
// paragraph — only a wrapper that itself contains a <p>, <div>,
// <ul>, etc. should be split apart instead of flattened.
function hasBlockChild(el: HTMLElement): boolean {
  return el.childNodes.some((child) => {
    const tag = (child as HTMLElement).tagName?.toLowerCase();
    return tag ? BLOCK_TAGS.has(tag) : false;
  });
}

// Renders the formatting this editor's toolbar exposes: bold/italic/
// underline, 3 alignments, font family and size, bulleted/numbered
// lists, H1-H3 headings, and simple bordered tables. Table cell text
// renders as PLAIN TEXT — inline bold/italic/font styling inside a
// cell is not preserved, a deliberate scope limit. Not a general
// HTML-to-PDF renderer.
export function renderRichText(doc: PDFKit.PDFDocument, html: string): void {
  if (!html?.trim()) {
    doc
      .font('Helvetica')
      .fontSize(11)
      .text('(No minutes recorded.)', { align: 'left' });
    return;
  }
  // A contents page lists the page each heading lands on, which is only
  // known once the document has been laid out. So it is laid out once on a
  // scratch document first (same page size, margins and starting point) to
  // learn the page numbers, then for real with the numbers filled in. The
  // numbers take the same room as the placeholders, so the pages do not move.
  if (/data-toc-entry/.test(html) && !tocCtx) {
    const probe = new PDFDocument({
      size: [doc.page.width, doc.page.height],
      margins: { ...doc.page.margins },
      bufferPages: true,
    });
    probe.on('data', () => undefined);
    probe.x = doc.x;
    probe.y = doc.y;
    const ctx: TocContext = { mode: 'collect', pages: [], next: 0 };
    tocCtx = ctx;
    try {
      renderTree(probe, html);
      probe.end();
    } finally {
      tocCtx = null;
    }
    tocCtx = { mode: 'use', pages: ctx.pages, next: 0 };
    try {
      renderTree(doc, html);
    } finally {
      tocCtx = null;
    }
    return;
  }
  renderTree(doc, html);
}

function renderTree(doc: PDFKit.PDFDocument, html: string): void {
  const root = parse(html);
  // House-style contracts (paragraphs typed h / c1 / c2 / a / r / sch): the
  // numbers are worked out here, so the PDF never shows a stale number.
  houseMeta = hasHouseStyle(html)
    ? new Map(applyHouseNumbering(root).map((b) => [b.el, b]))
    : null;
  inBody = false;
  partsStarted = 0;
  try {
    for (const child of root.childNodes) {
      renderBlock(doc, child, DEFAULT_STYLE);
    }
  } finally {
    houseMeta = null;
    inBody = false;
  }
}

// The page each contents-page heading lands on. `collect` runs on the scratch
// document and records them in order; `use` reads them back on the real one.
interface TocContext {
  mode: 'collect' | 'use';
  pages: number[];
  next: number;
}
let tocCtx: TocContext | null = null;
// True while the body part of a structured contract is being drawn (the
// headings of the cover and contents pages are not contents entries).
let inBody = false;
// How many parts (cover, contents, body) of a structured contract have been
// started, so the first one stays on the first page.
let partsStarted = 0;

/** Called right after a contents-worthy heading has been drawn. */
function noteHeadingPage(doc: PDFKit.PDFDocument): void {
  if (!tocCtx || !inBody || tocCtx.mode !== 'collect') return;
  tocCtx.pages.push(doc.bufferedPageRange().count);
}

// Set for the duration of one renderRichText call (it is synchronous).
let houseMeta: Map<HTMLElement, HouseBlock> | null = null;

function renderBlock(
  doc: PDFKit.PDFDocument,
  node: Node,
  inheritedStyle: TextStyle,
): void {
  const el = node as HTMLElement;
  const tag = el.tagName?.toLowerCase();

  if (!tag) {
    const text = node.text?.trim();
    if (text) {
      doc
        .font(fontFor(inheritedStyle))
        .fontSize(inheritedStyle.fontSize ?? 11)
        .text(text, {
          align: inheritedStyle.align,
          underline: inheritedStyle.underline,
        });
      doc.moveDown(0.5);
    }
    return;
  }

  const style = extractInlineStyle(el, inheritedStyle);

  // The parts of a structured contract (cover page, contents, body) — see
  // common/utils/contract-structure.util.ts. Contents and body each start
  // on a new page; the cover is centred and set down the page.
  const part = el.getAttribute?.('data-contract-part');
  if (tag === 'section' && part) {
    renderContractPart(doc, el, part, style);
    return;
  }

  // A page break the person put in the text.
  if (el.getAttribute?.('data-page-break') !== undefined && tag === 'div') {
    if (doc.y > doc.page.margins.top + 1) doc.addPage();
    return;
  }

  // In a house-style document an ordinary paragraph is body text: justified,
  // 6 pt after, like the numbered ones around it.
  const house =
    houseMeta?.get(el) ??
    (houseMeta &&
    tag === 'p' &&
    !hasBlockChild(el) &&
    !el.getAttribute('data-toc-entry')
      ? ({
          el,
          kind: 'cont',
          num: '',
          ref: '',
          indentPt: 0,
          numberPt: 0,
        } as HouseBlock)
      : undefined);
  if (house) {
    renderHouseParagraph(doc, el, house, style);
    return;
  }

  if (tag === 'h1' || tag === 'h2' || tag === 'h3') {
    doc.moveDown(0.4);
    renderInlineParagraph(
      doc,
      el,
      { ...style, bold: true },
      undefined,
      style.fontSize ?? HEADING_SIZES[tag],
    );
    if (el.text.trim()) noteHeadingPage(doc);
    doc.moveDown(0.2);
    return;
  }

  if (tag === 'table') {
    renderTable(doc, el);
    return;
  }

  if (tag === 'ul' || tag === 'ol') {
    let idx = 0;
    for (const child of el.childNodes) {
      const childEl = child as HTMLElement;
      const childTag = childEl.tagName?.toLowerCase();
      // An actual nested sub-list isn't handled here (this editor's
      // toolbar has no way to create one) — better left alone than
      // mis-rendered as a flat item.
      if (childTag === 'ul' || childTag === 'ol') continue;
      // A stray whitespace text node between <li> tags (common in
      // formatted HTML) isn't a real item — only count it if it's
      // an actual element, or non-whitespace text.
      if (!childTag && !child.text?.trim()) continue;
      // Real <li> is the normal case, but a browser occasionally
      // wraps list content in something else (a stray <div>, say) —
      // rendering it as a list item anyway beats silently dropping
      // it, since anything directly inside a <ul>/<ol> is
      // semantically a list item regardless of the exact tag used.
      idx++;
      const prefix = tag === 'ul' ? '•  ' : `${idx}.  `;
      const liStyle = extractInlineStyle(childEl, style);
      renderInlineParagraph(doc, childEl, liStyle, prefix);
    }
    return;
  }

  if (tag === 'li') {
    renderInlineParagraph(doc, el, style);
    return;
  }

  if (tag === 'br') {
    doc.moveDown(0.5);
    return;
  }

  // A wrapper that itself contains block-level content — almost
  // always a <div>, which is what most browsers' contenteditable
  // uses for line breaks — is transparent: each child renders as
  // its own block instead of every line being flattened into one
  // run-on paragraph. This is what makes a paragraph or a list
  // survive being wrapped in a <div>.
  if (hasBlockChild(el)) {
    for (const child of el.childNodes) {
      renderBlock(doc, child, style);
    }
    return;
  }

  renderInlineParagraph(doc, el, style);
}

// A paragraph of the contract house style: Aptos-style 11 pt (Helvetica here),
// single spacing, 6 pt after, justified; headings bold capitals, left-aligned,
// 12 pt before and kept with what follows; a schedule starts a new page. The
// number hangs in its own column and the text wraps at the text indent.
function renderHouseParagraph(
  doc: PDFKit.PDFDocument,
  el: HTMLElement,
  b: HouseBlock,
  style: TextStyle,
): void {
  const heading = b.kind === 'h' || b.kind === 'sch';
  const explicitAlign = /text-align:/.test(el.getAttribute('style') ?? '');
  const base: TextStyle = {
    ...style,
    bold: heading || style.bold,
    align: heading ? 'left' : explicitAlign ? style.align : 'justify',
  };
  const runs: { text: string; style: TextStyle }[] = [];
  collectInlineRuns(el, base, runs);
  if (heading) {
    for (const r of runs) r.text = r.text.toUpperCase();
  }
  const size = base.fontSize ?? 11;
  const top = doc.page.margins.top;
  const bottom = doc.page.height - doc.page.margins.bottom;
  const lineH = doc.font(fontFor(base)).fontSize(size).currentLineHeight(true);

  if (b.kind === 'sch' && doc.y > top + 1) doc.addPage();
  if (b.kind === 'h') {
    // 12 pt before, and never left alone at the foot of a page
    if (doc.y + 12 + lineH * 3 > bottom) doc.addPage();
    else if (doc.y > top + 1) doc.y += 12;
  } else if (doc.y + lineH > bottom) {
    doc.addPage();
  }

  let hang: Parameters<typeof layoutRuns>[6];
  let indent = b.indentPt;
  const text = runs
    .map((r) => r.text)
    .join('')
    .trim();
  if (heading) {
    // "1.  DEFINITIONS" — the number runs on into the heading text
    runs.unshift({
      text: b.num ? `${b.num}${text ? '  ' : ''}` : '',
      style: base,
    });
  } else if (b.num) {
    hang = {
      label: b.num,
      x: doc.page.margins.left + b.indentPt,
      font: fontFor(base),
      size,
    };
    indent = b.indentPt + b.numberPt;
  }
  if (!runs.some((r) => r.text.trim()) && !hang) {
    doc.y += 6;
    return;
  }
  if (hang && !text) runs.push({ text: ' ', style: base });
  layoutRuns(doc, runs, base.align, size, indent, undefined, hang);
  if ((b.kind === 'h' && text) || b.kind === 'sch') noteHeadingPage(doc);
  doc.y += heading && b.kind === 'sch' ? 12 : 6;
}

function renderContractPart(
  doc: PDFKit.PDFDocument,
  el: HTMLElement,
  part: string,
  style: TextStyle,
): void {
  const first = partsStarted++ === 0;
  if (part === 'cover') {
    doc.moveDown(8);
    const centred: TextStyle = { ...style, align: 'center' };
    for (const child of el.childNodes) renderBlock(doc, child, centred);
    return;
  }
  if (part === 'toc') {
    const entries = el.childNodes.filter(
      (c) => (c as HTMLElement).getAttribute?.('data-toc-entry') !== undefined,
    ) as HTMLElement[];
    // a contents page with nothing to list is not printed
    if (!entries.length) return;
    if (!first) doc.addPage();
    let n = 0;
    for (const child of el.childNodes) {
      const c = child as HTMLElement;
      if (c.tagName?.toLowerCase() === 'h2') {
        doc.moveDown(0.5);
        renderInlineParagraph(doc, c, { ...style, bold: true }, undefined, 18);
        doc.moveDown(0.8);
      } else if (c.getAttribute?.('data-toc-entry') !== undefined) {
        const level = Number(c.getAttribute('data-level')) || 1;
        const page = tocCtx?.mode === 'use' ? tocCtx.pages[n] : undefined;
        n++;
        renderTocEntry(doc, c, level, page, style);
      } else {
        renderBlock(doc, child, style);
      }
    }
    return;
  }
  if (!first) doc.addPage();
  inBody = true;
  try {
    for (const child of el.childNodes) renderBlock(doc, child, style);
  } finally {
    inBody = false;
  }
}

// One line of the contents: the heading, a dotted leader, and the page it is
// on, right-aligned to the margin. A heading too long for one line wraps and
// the page number sits on its last line, without the dots.
function renderTocEntry(
  doc: PDFKit.PDFDocument,
  el: HTMLElement,
  level: number,
  page: number | undefined,
  style: TextStyle,
): void {
  const text = el.text.replace(/\s+/g, ' ').trim();
  const bold = level === 1;
  const size = level === 1 ? 11 : 10.5;
  const left = doc.page.margins.left + (level - 1) * 18;
  const right = doc.page.width - doc.page.margins.right;
  const font = fontFor({ ...style, bold });
  doc.font(font).fontSize(size);
  if (
    doc.y + doc.currentLineHeight(true) >
    doc.page.height - doc.page.margins.bottom
  )
    doc.addPage();
  const num = page != null ? String(page) : '00';
  const numW = doc.widthOfString(num);
  const textW = doc.widthOfString(text);
  const gap = 6;
  const y = doc.y;
  if (textW + gap * 2 + numW <= right - left) {
    const dotW = doc.widthOfString('.');
    const dots = '.'.repeat(
      Math.max(0, Math.floor((right - left - textW - numW - gap * 2) / dotW)),
    );
    doc.text(text, left, y, { lineBreak: false });
    doc.text(dots, left + textW + gap, y, { lineBreak: false });
    if (page != null) doc.text(num, right - numW, y, { lineBreak: false });
    doc.x = doc.page.margins.left;
    doc.y = y + doc.currentLineHeight(true) + 5;
  } else {
    // too long for one line: the number goes on the first line, the heading
    // wraps beside it
    if (page != null)
      doc.text(num, right - numW, y, { lineBreak: false, width: numW + 2 });
    doc.text(text, left, y, { width: right - left - numW - gap * 2 });
    doc.x = doc.page.margins.left;
    doc.y += 5;
  }
}

function renderInlineParagraph(
  doc: PDFKit.PDFDocument,
  el: HTMLElement,
  style: TextStyle,
  prefix?: string,
  blockFontSize?: number,
): void {
  const runs: { text: string; style: TextStyle }[] = [];
  collectInlineRuns(el, style, runs);
  const hasText = runs.some((r) => r.text.trim());
  if (!hasText && !prefix) return;

  const defaultSize = blockFontSize ?? style.fontSize ?? 11;

  if (prefix && !hasText) {
    doc
      .font(fontFor(style))
      .fontSize(defaultSize)
      .text(prefix, { continued: false, indent: 20, align: style.align });
    doc.moveDown(defaultSize > 11 ? 0.3 : 0.5);
    return;
  }
  const manual = runs.length > 1 && style.align !== 'left';
  if (prefix && !manual) {
    doc
      .font(fontFor(style))
      .fontSize(defaultSize)
      .text(prefix, { continued: true, indent: 20, align: style.align });
  }
  // pdfkit's own "continued" text mis-places the later pieces of a line
  // when it is centred, right-aligned or justified and mixes fonts (a bold
  // word beside normal text), so the words land on top of each other. Those
  // lines are laid out here instead, word by word.
  if (manual) {
    layoutRuns(doc, runs, style.align, defaultSize, prefix ? 20 : 0, prefix);
    doc.moveDown(
      Math.max(defaultSize, ...runs.map((r) => r.style.fontSize ?? 0)) > 11
        ? 0.3
        : 0.5,
    );
    return;
  }
  let largestSize = defaultSize;
  runs.forEach((run, i) => {
    const isLast = i === runs.length - 1;
    const runSize = run.style.fontSize ?? defaultSize;
    largestSize = Math.max(largestSize, runSize);
    doc.font(fontFor(run.style)).fontSize(runSize).text(run.text, {
      continued: !isLast,
      underline: run.style.underline,
      align: style.align,
    });
  });
  doc.moveDown(largestSize > 11 ? 0.3 : 0.5);
}

// Lays a paragraph of mixed-style runs out line by line: words are measured
// in their own font and size, wrapped to the page width, then each line is
// placed left, centred, right or justified (extra space shared between the
// words, except on the paragraph's last line).
function layoutRuns(
  doc: PDFKit.PDFDocument,
  runs: { text: string; style: TextStyle }[],
  align: TextStyle['align'],
  defaultSize: number,
  indent: number,
  prefix?: string,
  hang?: { label: string; x: number; font: string; size: number },
): void {
  type Atom = {
    text: string;
    font: string;
    size: number;
    underline: boolean;
    width: number;
    space: boolean;
  };
  const atoms: Atom[] = [];
  const push = (text: string, st: TextStyle, size: number) => {
    const font = fontFor(st);
    for (const part of text.split(/(\s+)/)) {
      if (!part) continue;
      const space = /^\s+$/.test(part);
      const t = space ? ' ' : part;
      atoms.push({
        text: t,
        font,
        size,
        underline: !!st.underline,
        width: doc.font(font).fontSize(size).widthOfString(t),
        space,
      });
    }
  };
  if (prefix) push(prefix, runs[0].style, defaultSize);
  for (const r of runs) push(r.text, r.style, r.style.fontSize ?? defaultSize);

  const left = doc.page.margins.left + indent;
  const maxWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right - indent;

  // Greedy wrap.
  const lines: Atom[][] = [];
  let line: Atom[] = [];
  let used = 0;
  for (const a of atoms) {
    if (a.space && line.length === 0) continue; // no leading spaces
    if (!a.space && line.length && used + a.width > maxWidth) {
      while (line.length && line[line.length - 1].space) line.pop();
      lines.push(line);
      line = [];
      used = 0;
    }
    line.push(a);
    used += a.width;
  }
  while (line.length && line[line.length - 1].space) line.pop();
  if (line.length) lines.push(line);

  lines.forEach((ln, idx) => {
    const natural = ln.reduce((w, a) => w + a.width, 0);
    const height = Math.max(
      ...ln.map((a) =>
        doc.font(a.font).fontSize(a.size).currentLineHeight(true),
      ),
    );
    if (doc.y + height > doc.page.height - doc.page.margins.bottom)
      doc.addPage();
    const y = doc.y;
    let x = left;
    let extra = 0; // added to each space when justifying
    if (align === 'center') x = left + (maxWidth - natural) / 2;
    else if (align === 'right') x = left + (maxWidth - natural);
    else if (align === 'justify' && idx < lines.length - 1) {
      const gaps = ln.filter((a) => a.space).length;
      if (gaps) extra = (maxWidth - natural) / gaps;
    }
    if (hang && idx === 0) {
      doc
        .font(hang.font)
        .fontSize(hang.size)
        .text(hang.label, hang.x, y, { lineBreak: false });
    }
    for (const a of ln) {
      if (!a.space)
        doc
          .font(a.font)
          .fontSize(a.size)
          .text(a.text, x, y, { lineBreak: false, underline: a.underline });
      x += a.width + (a.space ? extra : 0);
    }
    doc.x = doc.page.margins.left;
    doc.y = y + height;
  });
}

function collectInlineRuns(
  node: Node,
  style: TextStyle,
  out: { text: string; style: TextStyle }[],
): void {
  for (const child of node.childNodes) {
    const el = child as HTMLElement;
    const tag = el.tagName?.toLowerCase();
    if (!tag) {
      if (child.text) out.push({ text: child.text, style });
      continue;
    }
    let childStyle = extractInlineStyle(el, style);
    if (tag === 'b' || tag === 'strong')
      childStyle = { ...childStyle, bold: true };
    if (tag === 'i' || tag === 'em')
      childStyle = { ...childStyle, italic: true };
    if (tag === 'u') childStyle = { ...childStyle, underline: true };
    collectInlineRuns(el, childStyle, out);
  }
}

// A cell's text, keeping the break between its paragraphs / lines (a table
// built in the editor wraps each cell's text in a <p>, and several <p> in one
// cell must not run together as one word).
function cellPlainText(cell: HTMLElement): string {
  const withBreaks = cell.innerHTML
    .replace(/<\/(p|div|li|h1|h2|h3)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  return parse(withBreaks)
    .text.split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

// Strips this editor's markup down to readable plain text, preserving
// paragraph/line breaks — for a consumer that only wants a text
// summary rather than full rich-text rendering (e.g. the meeting
// notice PDF's recipients-table note, built with the general-purpose
// report builder rather than renderRichText above).
export function htmlToPlainText(html: string): string {
  if (!html?.trim()) return '';
  const withBreaks = html
    .replace(/<\/(p|div|li|h1|h2|h3|tr)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  const root = parse(withBreaks);
  return root.text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// pdfkit has no native table primitive — cells are drawn manually as
// bordered rectangles with placed text. Columns share the page width equally;
// a cell with colspan (cells merged in the editor) takes that many columns.
// Header cells (<th>) are bold on a light fill.
function renderTable(doc: PDFKit.PDFDocument, tableEl: HTMLElement): void {
  const rows = tableEl.querySelectorAll('tr');
  if (rows.length === 0) return;

  const spanOf = (c: HTMLElement) =>
    Math.max(1, parseInt(c.getAttribute('colspan') ?? '1', 10) || 1);
  const colCount = Math.max(
    ...rows.map((r) =>
      r
        .querySelectorAll('td,th')
        .reduce((sum, c) => sum + spanOf(c as HTMLElement), 0),
    ),
  );
  if (colCount === 0) return;

  const pageWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const colWidth = pageWidth / colCount;
  const padX = 6,
    padY = 4,
    fontSize = 10;

  for (const row of rows) {
    const cells = row.querySelectorAll('td,th') as HTMLElement[];
    const laid = cells.map((c) => ({
      text: cellPlainText(c),
      header: c.tagName?.toLowerCase() === 'th',
      span: spanOf(c),
    }));
    const heights = laid.map((c) =>
      doc
        .font(c.header ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(fontSize)
        .heightOfString(c.text || ' ', {
          width: colWidth * c.span - padX * 2,
        }),
    );
    const rowHeight = Math.max(...heights, fontSize) + padY * 2;

    if (doc.y + rowHeight > doc.page.height - doc.page.margins.bottom)
      doc.addPage();

    const rowY = doc.y;
    let col = 0;
    laid.forEach((c) => {
      const x = doc.page.margins.left + col * colWidth;
      const w = colWidth * c.span;
      if (c.header) doc.rect(x, rowY, w, rowHeight).fill('#f1f5f9');
      doc.rect(x, rowY, w, rowHeight).stroke('#999999');
      doc
        .font(c.header ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(fontSize)
        .fillColor('#000000')
        .text(c.text, x + padX, rowY + padY, { width: w - padX * 2 });
      col += c.span;
    });
    doc.y = rowY + rowHeight;
  }
  doc.moveDown(0.8);
}
