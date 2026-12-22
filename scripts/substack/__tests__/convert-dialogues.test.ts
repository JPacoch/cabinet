import { describe, expect, test } from 'bun:test';
import { parseDialogueMarkdown } from '../convert-dialogues';

describe('parseDialogueMarkdown', () => {
  test('parses speaker turns separated by blank lines and single newlines', () => {
    const md = `
Alexander: The question is whether freedom can exist.

Socrates: That depends on what we mean by freedom.
Alexander: Then let us define it carefully.
`;
    const segments = parseDialogueMarkdown(md);
    expect(segments).toEqual([
      {
        kind: 'turn',
        turn: {
          speaker: 'Alexander',
          speech: 'The question is whether freedom can exist.',
        },
      },
      {
        kind: 'turn',
        turn: {
          speaker: 'Socrates',
          speech: 'That depends on what we mean by freedom.',
        },
      },
      {
        kind: 'turn',
        turn: {
          speaker: 'Alexander',
          speech: 'Then let us define it carefully.',
        },
      },
    ]);
  });

  test('supports Polish diacritics in speaker names and preserves non-dialogue markdown blocks', () => {
    const md = `
## Act I

Łukasz: Powiedz mi, czy to jest prawda?
Kontynuacja tej samej wypowiedzi w kolejnej linii.

---

Żaneta: Prawda wymaga odwagi.
`;
    const segments = parseDialogueMarkdown(md);
    expect(segments).toEqual([
      { kind: 'markdown', content: '## Act I' },
      {
        kind: 'turn',
        turn: {
          speaker: 'Łukasz',
          speech: 'Powiedz mi, czy to jest prawda? Kontynuacja tej samej wypowiedzi w kolejnej linii.',
        },
      },
      { kind: 'markdown', content: '---' },
      {
        kind: 'turn',
        turn: {
          speaker: 'Żaneta',
          speech: 'Prawda wymaga odwagi.',
        },
      },
    ]);
  });
});
