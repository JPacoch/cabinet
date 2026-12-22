import { describe, expect, test } from 'bun:test';
import {
  classifyFootnote,
  extractFootnotes,
  FOOTNOTE_TOKEN_PREFIX,
  FOOTNOTE_TOKEN_SUFFIX,
} from '../convert-footnotes';

describe('classifyFootnote', () => {
  test('distinguishes Citation, Aside, Commentary, and Note', () => {
    expect(classifyFootnote('See *Being and Nothingness*, p. 42.')).toBe('Citation');
    expect(classifyFootnote('Read https://ai-2027.com/ for details.')).toBe('Citation');
    expect(classifyFootnote('how thoughtful')).toBe('Aside');
    expect(classifyFootnote('One must imagine Sisyphus happy lol')).toBe('Aside');
    expect(
      classifyFootnote(
        'I reckon Sartre would say that the sole idea of wall staring is a project of its own.'
      )
    ).toBe('Commentary');
    expect(
      classifyFootnote(
        'A plain explanatory footnote spanning roughly seventy characters for testing.'
      )
    ).toBe('Note');
  });
});

describe('extractFootnotes', () => {
  test('numbers footnotes deterministically by first appearance and handles repeated citations without duplicating definitions', () => {
    const md = `
First point[^b] and second point[^a], then repeat[^b].

[^a]: Marx, Engels; *The Communist Manifesto*.
[^b]: Short aside.
`;
    const res = extractFootnotes(md);
    expect(res.unresolvedLabels).toEqual([]);
    expect(res.unusedLabels).toEqual([]);
    expect(res.footnotes).toHaveLength(2);

    // [^b] appeared first so it receives number 1; [^a] receives number 2
    expect(res.footnotes[0]).toMatchObject({
      originalLabel: 'b',
      number: 1,
      category: 'Aside',
      occurrences: 2,
    });
    expect(res.footnotes[1]).toMatchObject({
      originalLabel: 'a',
      number: 2,
      category: 'Citation',
      occurrences: 1,
    });

    expect(res.cleanedMarkdown).toBe(
      `First point${FOOTNOTE_TOKEN_PREFIX}1${FOOTNOTE_TOKEN_SUFFIX} and second point${FOOTNOTE_TOKEN_PREFIX}2${FOOTNOTE_TOKEN_SUFFIX}, then repeat${FOOTNOTE_TOKEN_PREFIX}1${FOOTNOTE_TOKEN_SUFFIX}.`
    );
  });

  test('ignores footnote-like syntax inside fenced code blocks and inline code spans', () => {
    const md = `
Inline code \`[^1]\` should stay untouched, unlike real ref[^1].

\`\`\`md
[^1] inside code fence
[^1]: fake definition inside fence
\`\`\`

[^1]: Real citation at https://example.com
`;
    const res = extractFootnotes(md);
    expect(res.footnotes).toHaveLength(1);
    expect(res.footnotes[0].occurrences).toBe(1);
    expect(res.cleanedMarkdown).toContain('`[^1]`');
    expect(res.cleanedMarkdown).toContain('[^1] inside code fence');
    expect(res.cleanedMarkdown).toContain('[^1]: fake definition inside fence');
    expect(res.cleanedMarkdown).toContain(`real ref${FOOTNOTE_TOKEN_PREFIX}1${FOOTNOTE_TOKEN_SUFFIX}.`);
  });

  test('supports multi-line indented footnote definitions and reports unresolved/unused labels', () => {
    const md = `
Text with valid[^1] and missing[^missing] refs.

[^1]: First line of commentary.
  Second indented continuation line.
[^unused]: Leftover definition.
`;
    const res = extractFootnotes(md);
    expect(res.unresolvedLabels).toEqual(['missing']);
    expect(res.unusedLabels).toEqual(['unused']);
    expect(res.footnotes).toHaveLength(2);
    expect(res.footnotes[0].rawMarkdown).toBe(
      'First line of commentary.\nSecond indented continuation line.'
    );
    expect(res.footnotes[1]).toMatchObject({
      originalLabel: 'unused',
      number: 2,
      occurrences: 0,
    });
  });

  test('supports custom starting numbers for continuous bilingual numbering', () => {
    const res = extractFootnotes('Polish text[^1].\n\n[^1]: Przypis.', 4);
    expect(res.footnotes[0].number).toBe(4);
    expect(res.cleanedMarkdown).toContain(`${FOOTNOTE_TOKEN_PREFIX}4${FOOTNOTE_TOKEN_SUFFIX}`);
  });
});
