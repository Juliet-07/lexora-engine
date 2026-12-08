import {
  applyLineChangeToHtml,
  describeLineChange,
} from './contract-tracked-changes.util';
import { htmlToParagraphs } from './html-to-paragraphs.util';

// Accepting a tracked change edits the contract's HTML for the user, however
// the line is formatted.
function accept(html: string, lineIndex: number, proposed: string) {
  const before = htmlToParagraphs(html)[lineIndex];
  const c = describeLineChange(before, proposed);
  return applyLineChangeToHtml(html, lineIndex, before, c.after, c.addedLines);
}

describe('applyLineChangeToHtml', () => {
  it('edits a plain line', () => {
    expect(
      accept('<p>Term is five years.</p>', 0, 'Term is three years.'),
    ).toBe('<p>Term is three years.</p>');
  });

  it('edits words inside bold and keeps the bold', () => {
    const html =
      '<p>Deliver within <strong>thirty (30) days</strong> of the order.</p>';
    expect(
      accept(html, 0, 'Deliver within fifteen (15) days of the order.'),
    ).toBe(
      '<p>Deliver within <strong>fifteen (15) days</strong> of the order.</p>',
    );
  });

  it('keeps links around the edit', () => {
    const html =
      '<p>See <a href="https://x.test">the policy</a> for details.</p>';
    expect(accept(html, 0, 'See the policy for full details.')).toBe(
      '<p>See <a href="https://x.test">the policy</a> for full details.</p>',
    );
  });

  it('edits across a formatting boundary without leaving empty tags', () => {
    const out = accept(
      '<p>Pay <strong>thirty</strong> <em>(30)</em> days</p>',
      0,
      'Pay fifteen days',
    );
    expect(out).toBe('<p>Pay <strong>fifteen</strong> days</p>');
  });

  it('changes the right line when the same sentence appears twice', () => {
    const html =
      '<p>Fees are monthly.</p><p>Other.</p><p>Fees are monthly.</p>';
    expect(accept(html, 2, 'Fees are quarterly.')).toBe(
      '<p>Fees are monthly.</p><p>Other.</p><p>Fees are quarterly.</p>',
    );
  });

  it('copes with non-breaking and doubled spaces', () => {
    const out = accept(
      '<p>Notice&nbsp;period  is  <b>30</b>&nbsp;days.</p>',
      0,
      'Notice period is 60 days.',
    );
    expect(out).toContain('<b>60</b>');
    expect(htmlToParagraphs(out!)[0].replace(/\s+/g, ' ')).toBe(
      'Notice period is 60 days.',
    );
  });

  it('adds extra lines as paragraphs, or list items inside a list', () => {
    expect(accept('<p>One</p><p>Two</p>', 0, 'One\nOne-b')).toBe(
      '<p>One</p><p>One-b</p><p>Two</p>',
    );
    expect(accept('<ul><li>A</li><li>B</li></ul>', 1, 'B\nC')).toBe(
      '<ul><li>A</li><li>B</li><li>C</li></ul>',
    );
  });

  it('leaves every other line byte-for-byte unchanged', () => {
    const html =
      '<div class="x"><p style="a">One <i>x</i></p><p>Two <b>y</b></p></div>';
    expect(accept(html, 1, 'Two z')).toBe(html.replace('<b>y</b>', '<b>z</b>'));
  });

  it('refuses when the line was edited since it was proposed', () => {
    expect(
      applyLineChangeToHtml(
        '<p>Term is ten years.</p>',
        0,
        'Term is five years.',
        'Term is three years.',
      ),
    ).toBeNull();
  });
});
