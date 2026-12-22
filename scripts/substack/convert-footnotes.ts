export type CitationCategory = 'Citation' | 'Commentary' | 'Aside' | 'Note';

export interface FootnoteDefinition {
  originalLabel: string;
  number: number;
  rawMarkdown: string;
  category: CitationCategory;
  occurrences: number;
}

export interface FootnoteExtractionResult {
  /** Markdown with footnote definitions stripped and inline [^label] replaced by deterministic placeholders */
  cleanedMarkdown: string;
  /** Ordered footnotes matching assigned 1..N numbering */
  footnotes: FootnoteDefinition[];
  /** Any [^label] markers in body that had no matching definition */
  unresolvedLabels: string[];
  /** Any [^label]: definitions that were never referenced in the body */
  unusedLabels: string[];
}

export const FOOTNOTE_TOKEN_PREFIX = '%%SUBSTACK_FN_';
export const FOOTNOTE_TOKEN_SUFFIX = '%%';
export const FOOTNOTE_TOKEN_REGEX = /%%SUBSTACK_FN_(\d+)%%/g;

/**
 * Mirrors classification in src/lib/markdown.ts so editorial distinctions
 * (Citation / Commentary / Aside / Note) are preserved in Substack footnotes.
 */
export function classifyFootnote(rawDef: string): CitationCategory {
  const lower = rawDef.toLowerCase();
  if (
    /https?:\/\//i.test(rawDef) ||
    /\*[^*]+\*/.test(rawDef) ||
    /§|pp?\.|vol\.|ed\.|op\.\s*cit\.|cf\.|recommend reading/i.test(lower)
  ) {
    return 'Citation';
  }
  if (rawDef.length < 60 || /\blol\b|\bhaha\b/i.test(lower)) {
    return 'Aside';
  }
  if (
    /\b(i reckon|i think|i believe|came to me|month after|argue|would say)\b/i.test(lower) ||
    rawDef.length >= 90
  ) {
    return 'Commentary';
  }
  return 'Note';
}

export function extractFootnotes(
  markdown: string,
  startingNumber = 1
): FootnoteExtractionResult {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const defMap = new Map<string, string>();
  const lines = normalized.split('\n');
  const keptLines: string[] = [];

  let inFencedCode = false;
  let fenceChar = '';
  let activeDefLabel: string | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFencedCode) {
        inFencedCode = true;
        fenceChar = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fenceChar) {
        inFencedCode = false;
        fenceChar = '';
      }
      activeDefLabel = null;
      keptLines.push(line);
      continue;
    }

    if (inFencedCode) {
      keptLines.push(line);
      continue;
    }

    const defMatch = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/);
    if (defMatch) {
      const label = defMatch[1].trim();
      const body = defMatch[2].trim();
      defMap.set(label, body);
      activeDefLabel = label;
      continue;
    }

    // Indented continuation lines for multi-line footnote definitions
    if (activeDefLabel && /^(?: {2,}|\t)\S/.test(line)) {
      const prev = defMap.get(activeDefLabel) ?? '';
      defMap.set(activeDefLabel, `${prev}\n${line.trim()}`.trim());
      continue;
    }

    activeDefLabel = null;
    keptLines.push(line);
  }

  const bodyWithoutDefs = keptLines.join('\n').trim();

  // Assign deterministic sequential numbers in order of first appearance in body
  // while skipping fenced code blocks and inline code spans
  const assignedNumbers = new Map<string, number>();
  const occurrenceCounts = new Map<string, number>();
  const unresolvedSet = new Set<string>();
  let nextNum = startingNumber;

  const outputParts: string[] = [];
  let inCodeFence = false;
  let codeFenceChar = '';

  const bodyLines = bodyWithoutDefs.split('\n');
  for (const line of bodyLines) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inCodeFence) {
        inCodeFence = true;
        codeFenceChar = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === codeFenceChar) {
        inCodeFence = false;
        codeFenceChar = '';
      }
      outputParts.push(line);
      continue;
    }

    if (inCodeFence) {
      outputParts.push(line);
      continue;
    }

    // Split by inline code spans so [^1] inside `code` is untouched
    const segments = line.split(/(`[^`]+`)/g);
    const transformed = segments
      .map((seg) => {
        if (seg.startsWith('`') && seg.endsWith('`')) return seg;
        return seg.replace(/\[\^([^\]]+)\]/g, (fullMatch, rawLabel: string) => {
          const label = rawLabel.trim();
          if (!defMap.has(label)) {
            unresolvedSet.add(label);
            return fullMatch;
          }
          let num = assignedNumbers.get(label);
          if (num === undefined) {
            num = nextNum++;
            assignedNumbers.set(label, num);
          }
          occurrenceCounts.set(label, (occurrenceCounts.get(label) ?? 0) + 1);
          return `${FOOTNOTE_TOKEN_PREFIX}${num}${FOOTNOTE_TOKEN_SUFFIX}`;
        });
      })
      .join('');

    outputParts.push(transformed);
  }

  const footnotes: FootnoteDefinition[] = [];
  const unusedLabels: string[] = [];

  // Referenced footnotes in deterministic appearance order
  for (const [label, number] of assignedNumbers.entries()) {
    const rawMarkdown = defMap.get(label) ?? '';
    footnotes.push({
      originalLabel: label,
      number,
      rawMarkdown,
      category: classifyFootnote(rawMarkdown),
      occurrences: occurrenceCounts.get(label) ?? 0,
    });
  }

  // Track unreferenced definitions (preserve them as warnings rather than silently losing data)
  for (const [label, rawMarkdown] of defMap.entries()) {
    if (!assignedNumbers.has(label)) {
      unusedLabels.push(label);
      const number = nextNum++;
      footnotes.push({
        originalLabel: label,
        number,
        rawMarkdown,
        category: classifyFootnote(rawMarkdown),
        occurrences: 0,
      });
    }
  }

  return {
    cleanedMarkdown: outputParts.join('\n').trim(),
    footnotes,
    unresolvedLabels: Array.from(unresolvedSet),
    unusedLabels,
  };
}
