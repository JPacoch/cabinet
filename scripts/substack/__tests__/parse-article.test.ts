import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { discoverAllArticles } from '../discover-articles';
import {
  buildCanonicalUrl,
  extractSlugFromPath,
  parseArticleContent,
  parseArticleFile,
  parseYamlFrontmatter,
} from '../parse-article';
import { ArticleValidationError } from '../types/article';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const ARTICLES_DIR = path.join(REPO_ROOT, 'src/content/articles');

describe('parseYamlFrontmatter', () => {
  test('parses quoted strings, escapes, booleans, inline arrays, and comments', () => {
    const yaml = `
title: "The \\"I Was Wrong\\" prognosis" # trailing comment
type: 'Essay'
date: "2026-12-02"
readingTime: "7 min read"
excerpt: "Simple # hash inside quotes stays intact."
tags: ["AI", "Marx", "2027"]
featured: true
isDialogue: false
diagram: d2
`;
    const parsed = parseYamlFrontmatter(yaml);
    expect(parsed.title).toBe('The "I Was Wrong" prognosis');
    expect(parsed.type).toBe('Essay');
    expect(parsed.excerpt).toBe('Simple # hash inside quotes stays intact.');
    expect(parsed.tags).toEqual(['AI', 'Marx', '2027']);
    expect(parsed.featured).toBe(true);
    expect(parsed.isDialogue).toBe(false);
    expect(parsed.diagram).toBe('d2');
  });

  test('parses multi-line YAML sequence arrays', () => {
    const yaml = `
title: "Test"
tags:
  - Philosophy
  - "Existentialism"
  - '2026'
`;
    const parsed = parseYamlFrontmatter(yaml);
    expect(parsed.tags).toEqual(['Philosophy', 'Existentialism', '2026']);
  });
});

describe('parseArticleContent', () => {
  const validMdx = `---
title: "The Nature of Attention"
type: "Essay"
date: "2026-11-13"
readingTime: "6 min read"
excerpt: "One-sentence summary of attention."
tags: ["Philosophy", "2026"]
summary: "Longer optional summary."
featured: false
---

Attention is the rarest and purest form of generosity in the modern reading space.
`;

  test('parses a valid article and computes canonical URL', () => {
    const article = parseArticleContent(validMdx, '/repo/src/content/articles/the-nature-of-attention.mdx');
    expect(article.slug).toBe('the-nature-of-attention');
    expect(article.canonicalUrl).toBe('https://fromthecabinet.com/writing/the-nature-of-attention/');
    expect(article.frontmatter.title).toBe('The Nature of Attention');
    expect(article.frontmatter.dateIso).toBe('2026-11-13');
    expect(article.frontmatter.tags).toEqual(['Philosophy', '2026']);
    expect(article.frontmatter.featured).toBe(false);
    expect(article.frontmatter.isDialogue).toBe(false);
  });

  test('extracts slugs and builds canonical URLs cleanly', () => {
    expect(extractSlugFromPath('/a/b/my-essay.mdx')).toBe('my-essay');
    expect(buildCanonicalUrl('my-essay', 'https://fromthecabinet.com/')).toBe(
      'https://fromthecabinet.com/writing/my-essay/'
    );
  });

  test('rejects missing required metadata fields with actionable errors', () => {
    const missingMeta = `---
title: ""
type: "Essay"
date: "2026-11-13"
---

This body is long enough to pass body validation.
`;
    expect(() => parseArticleContent(missingMeta, '/repo/missing-meta.mdx')).toThrow(
      ArticleValidationError
    );

    try {
      parseArticleContent(missingMeta, '/repo/missing-meta.mdx');
    } catch (err) {
      expect(err).toBeInstanceOf(ArticleValidationError);
      const ve = err as ArticleValidationError;
      const fields = ve.issues.map((i) => i.field);
      expect(fields).toContain('title');
      expect(fields).toContain('readingTime');
      expect(fields).toContain('excerpt');
    }
  });

  test('rejects impossible calendar dates and malformed dates', () => {
    const badCalendarDate = validMdx.replace('2026-11-13', '2026-02-31');
    expect(() => parseArticleContent(badCalendarDate, '/repo/bad-date.mdx')).toThrow(/Invalid date/);

    const garbageDate = validMdx.replace('2026-11-13', 'not-a-date');
    expect(() => parseArticleContent(garbageDate, '/repo/bad-date.mdx')).toThrow(/Invalid date/);
  });

  test('rejects invalid slugs, empty body, and unsupported diagram values', () => {
    expect(() => parseArticleContent(validMdx, '/repo/Bad Slug!.mdx')).toThrow(/Invalid slug/);

    const emptyBody = `---
title: "Empty"
type: "Note"
date: "2026-11-13"
readingTime: "1 min read"
excerpt: "Short."
---

[^1]: Only a footnote, no real prose.
`;
    expect(() => parseArticleContent(emptyBody, '/repo/empty-body.mdx')).toThrow(
      /meaningful content/
    );

    const badDiagram = validMdx.replace('featured: false', 'diagram: mermaid');
    expect(() => parseArticleContent(badDiagram, '/repo/bad-diagram.mdx')).toThrow(
      /Unsupported diagram value/
    );
  });

  test('rejects files missing frontmatter delimiters', () => {
    expect(() => parseArticleContent('# Just markdown', '/repo/no-fm.mdx')).toThrow(
      /Missing or unterminated YAML frontmatter/
    );
  });

  test('parses every real article currently in src/content/articles/', () => {
    const discovered = discoverAllArticles(ARTICLES_DIR);
    expect(discovered.length).toBeGreaterThanOrEqual(8);

    for (const item of discovered) {
      const parsed = parseArticleFile(item.filePath);
      expect(parsed.slug).toBe(item.slug);
      expect(parsed.frontmatter.title.length).toBeGreaterThan(0);
      expect(parsed.canonicalUrl).toBe(`https://fromthecabinet.com/writing/${item.slug}/`);
    }
  });
});
