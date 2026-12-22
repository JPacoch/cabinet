export interface DialogueTurn {
  speaker: string;
  speech: string;
}

const SPEAKER_LINE_REGEX = /^([A-ZÀ-Ž][a-zA-ZÀ-ž'-]*):\s+([\s\S]+)$/;

/**
 * Splits dialogue markdown into structured speaker turns, preserving
 * non-dialogue blocks (headings, horizontal rules, epigraphs, etc.) in order.
 *
 * Mirrors the speaker convention in src/lib/markdown.ts:
 * "Alexander: Greetings, Timon! ..."
 */
export type DialogueSegment =
  | { kind: 'turn'; turn: DialogueTurn }
  | { kind: 'markdown'; content: string };

export function parseDialogueMarkdown(markdown: string): DialogueSegment[] {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const blocks = normalized.split(/\n{2,}/);
  const segments: DialogueSegment[] = [];

  for (const block of blocks) {
    const trimmedBlock = block.trim();
    if (!trimmedBlock) continue;

    // A block may contain multiple single-newline speaker handoffs
    const lines = trimmedBlock.split('\n');
    let currentTurn: DialogueTurn | null = null;
    let nonTurnLines: string[] = [];

    const flushNonTurn = () => {
      if (nonTurnLines.length > 0) {
        segments.push({ kind: 'markdown', content: nonTurnLines.join('\n') });
        nonTurnLines = [];
      }
    };

    const flushTurn = () => {
      if (currentTurn) {
        segments.push({
          kind: 'turn',
          turn: {
            speaker: currentTurn.speaker.trim(),
            speech: currentTurn.speech.trim(),
          },
        });
        currentTurn = null;
      }
    };

    for (const line of lines) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;

      const speakerMatch = trimmedLine.match(SPEAKER_LINE_REGEX);
      if (speakerMatch) {
        flushNonTurn();
        flushTurn();
        currentTurn = {
          speaker: speakerMatch[1],
          speech: speakerMatch[2],
        };
      } else if (currentTurn) {
        currentTurn.speech += ` ${trimmedLine}`;
      } else {
        nonTurnLines.push(line);
      }
    }

    flushNonTurn();
    flushTurn();
  }

  return segments;
}
