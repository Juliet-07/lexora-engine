// ═══════════════════════════════════════════════════════════════
// Lexora house style for contracts — the server's half.
//
// A contract paragraph carries its TYPE, not its number:
//
//   <p data-lx="h">Definitions</p>      → "1.  DEFINITIONS"
//   <p data-lx="c1">…</p>               → "1.1"
//   <p data-lx="c2">…</p>               → "1.1.1"
//   <p data-lx="a">…</p>                → "(a)"
//   <p data-lx="r">…</p>                → "(i)"
//   <p data-lx="cont">…</p>             → run-on text under a clause
//   <p data-lx="sch">Fees</p>           → "SCHEDULE 1: FEES" (new page)
//
// The editors work the numbers out and store them as data-n, but a document
// can also be assembled or edited elsewhere (a clause from the library, a
// template merged into a contract), so the numbers are always recomputed
// here before a document is composed or drawn — they can never be stale in a
// PDF. The numbering rules are the same as the editors' (src/lib/houseStyle.ts
// in the tenant and super-admin apps); contract-house-style.util.spec.ts holds
// the same cases as the editors' tests.
//
// A document without data-lx is returned untouched.
// ═══════════════════════════════════════════════════════════════

import { parse, HTMLElement } from 'node-html-parser';

export type LxKind = 'h' | 'c1' | 'c2' | 'a' | 'r' | 'cont' | 'sch';
export const LX_KINDS: LxKind[] = ['h', 'c1', 'c2', 'a', 'r', 'cont', 'sch'];

export const HOUSE = {
  font: 'Aptos',
  fontSizePt: 11,
  paragraphAfterPt: 6,
  headingBeforePt: 12,
  headingAfterPt: 6,
  /** width of the number column, in twips (1/20 pt) */
  numberColumnTw: { c1: 720, c2: 864, a: 576, r: 648 },
};

const px = (tw: number) => tw / 15;
const W = {
  c1: px(HOUSE.numberColumnTw.c1),
  c2: px(HOUSE.numberColumnTw.c2),
  a: px(HOUSE.numberColumnTw.a),
  r: px(HOUSE.numberColumnTw.r),
};

/** One step deeper / shallower in the numbering (Tab / Shift+Tab). */
export const DEMOTE: Record<LxKind | 'p', LxKind | 'p'> = {
  h: 'c1',
  c1: 'a',
  c2: 'a',
  a: 'r',
  r: 'r',
  cont: 'a',
  sch: 'sch',
  p: 'c1',
};
export const PROMOTE: Record<LxKind | 'p', LxKind | 'p'> = {
  r: 'a',
  a: 'c1',
  c2: 'c1',
  c1: 'h',
  cont: 'c1',
  h: 'h',
  sch: 'sch',
  p: 'p',
};

const ROMAN = [
  'i',
  'ii',
  'iii',
  'iv',
  'v',
  'vi',
  'vii',
  'viii',
  'ix',
  'x',
  'xi',
  'xii',
  'xiii',
  'xiv',
  'xv',
  'xvi',
  'xvii',
  'xviii',
  'xix',
  'xx',
];

export function alphaLabel(n: number): string {
  let s = '';
  let k = n - 1;
  do {
    s = String.fromCharCode(97 + (k % 26)) + s;
    k = Math.floor(k / 26) - 1;
  } while (k >= 0);
  return s;
}
export const romanLabel = (n: number) => ROMAN[n - 1] ?? String(n);

// ─────────────────────────────────────────────────────────────
// Numbering — pure, identical to the engine's copy
// ─────────────────────────────────────────────────────────────

export interface KindInput {
  kind: LxKind;
  /** a schedule with a title gets a colon: "SCHEDULE 1: FEES" */
  hasTitle?: boolean;
  /** "SCHEDULE" (default), "ANNEX", "APPENDIX"… */
  word?: string;
}
export interface Numbered {
  /** what is printed in the margin: "1.", "1.1", "(a)", "SCHEDULE 1:" */
  num: string;
  /** how a cross-reference names it: "1", "1.1", "1(a)", "Schedule 1" */
  ref: string;
  /** left indent of the paragraph, px */
  np: number;
  /** width of the number column, px (0 where there is none) */
  w: number;
}

export function numberKinds(items: KindInput[]): Numbered[] {
  const out: Numbered[] = [];
  let h = 0,
    c1 = 0,
    c2 = 0,
    a = 0,
    r = 0,
    s = 0;
  let cText = 0; // where the text of the last clause starts
  let aPos = 0;
  let lastRef = ''; // reference of the last clause paragraph
  let aRef = '';
  for (const it of items) {
    switch (it.kind) {
      case 'h':
        h++;
        c1 = c2 = a = r = 0;
        cText = 0;
        lastRef = String(h);
        out.push({ num: `${h}.`, ref: String(h), np: 0, w: 0 });
        break;
      case 'sch': {
        s++;
        h = c1 = c2 = a = r = 0;
        cText = 0;
        lastRef = '';
        const word = (it.word || 'SCHEDULE').toUpperCase();
        out.push({
          num: `${word} ${s}${it.hasTitle ? ':' : ''}`,
          ref: `${word.charAt(0)}${word.slice(1).toLowerCase()} ${s}`,
          np: 0,
          w: 0,
        });
        break;
      }
      case 'c1': {
        c1++;
        c2 = a = r = 0;
        const n = h ? `${h}.${c1}` : `${c1}.`;
        lastRef = h ? n : String(c1);
        cText = W.c1;
        out.push({ num: n, ref: lastRef, np: 0, w: W.c1 });
        break;
      }
      case 'c2': {
        c2++;
        a = r = 0;
        const n = `${h ? `${h}.${c1 || 1}` : c1 || 1}.${c2}`;
        lastRef = n;
        cText = W.c1 + W.c2;
        out.push({ num: n, ref: n, np: W.c1, w: W.c2 });
        break;
      }
      case 'a': {
        a++;
        r = 0;
        const l = alphaLabel(a);
        aPos = cText;
        aRef = `${lastRef || h}(${l})`;
        out.push({ num: `(${l})`, ref: aRef, np: aPos, w: W.a });
        break;
      }
      case 'r': {
        r++;
        const l = romanLabel(r);
        out.push({
          num: `(${l})`,
          ref: `${aRef}(${l})`,
          np: aPos + W.a,
          w: W.r,
        });
        break;
      }
      default: // cont
        out.push({ num: '', ref: '', np: cText, w: 0 });
    }
  }
  return out;
}

export const kindOf = (el: HTMLElement | null | undefined): LxKind | null => {
  const k = el?.getAttribute?.('data-lx');
  return k && (LX_KINDS as string[]).includes(k) ? (k as LxKind) : null;
};

const normalise = (s: string) =>
  s
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const hasHouseStyle = (html: string | null | undefined): boolean =>
  /data-lx="/.test(html ?? '');

export interface HouseBlock {
  el: HTMLElement;
  kind: LxKind;
  num: string;
  ref: string;
  /** indent of the paragraph and width of the number column, in points */
  indentPt: number;
  numberPt: number;
}

/**
 * Numbers every house-style paragraph of a parsed document, writes the result
 * back as data-n and refreshes the cross-references. Returns the numbered
 * paragraphs in order.
 */
export function applyHouseNumbering(root: HTMLElement): HouseBlock[] {
  const els = root
    .querySelectorAll('[data-lx]')
    .filter((el) => kindOf(el) && !closest(el, ['td', 'th', 'li']));
  const nums = numberKinds(
    els.map((el) => ({
      kind: kindOf(el) as LxKind,
      hasTitle: !!normalise(el.text),
      word: el.getAttribute('data-lx-word') || undefined,
    })),
  );
  const out: HouseBlock[] = [];
  const byId = new Map<string, Numbered>();
  els.forEach((el, i) => {
    const n = nums[i];
    if (n.num) el.setAttribute('data-n', n.num);
    else el.removeAttribute('data-n');
    const id = el.getAttribute('data-lx-id');
    if (id && !byId.has(id)) byId.set(id, n);
    out.push({
      el,
      kind: kindOf(el) as LxKind,
      num: n.num,
      ref: n.ref,
      indentPt: n.np * 0.75,
      numberPt: n.w * 0.75,
    });
  });
  root.querySelectorAll('[data-lx-ref]').forEach((span) => {
    const t = byId.get(span.getAttribute('data-lx-ref') ?? '');
    span.set_content(t ? t.ref : '[deleted reference]');
  });
  return out;
}

function closest(el: HTMLElement, tags: string[]): HTMLElement | null {
  let p = el.parentNode as HTMLElement | null;
  while (p) {
    if (p.tagName && tags.includes(p.tagName.toLowerCase())) return p;
    p = p.parentNode as HTMLElement | null;
  }
  return null;
}

/** Re-numbers a document's HTML (a no-op for one without house style). */
export function refreshHouseNumbering(html: string): string {
  if (!hasHouseStyle(html)) return html;
  const root = parse(html);
  applyHouseNumbering(root);
  return root.toString();
}

/** A heading or schedule as it reads in the contents: "1. DEFINITIONS". */
export function houseHeadingText(el: HTMLElement, num: string): string {
  const text = normalise(el.text).toUpperCase();
  return text ? `${num} ${text}` : num;
}
