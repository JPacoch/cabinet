import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SITE_ORIGIN } from './config';
import {
  ArticleValidationError,
  type ArticleFrontmatter,
  type ParsedArticle,
  type ValidationIssue,
} from './types/article';

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function unquoteYamlString(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t');
    }
    return inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlInlineArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new Error(`Invalid YAML array syntax: ${raw}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];

  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      items.push(unquoteYamlString(current));
      current = '';
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw new Error(`Unterminated string inside YAML array: ${raw}`);
  }
  if (current.trim().length > 0) {
    items.push(unquoteYamlString(current));
  }
  return items.filter((s) => s.length > 0);
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

export function parseYamlFrontmatter(yamlBlock: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlBlock.replace(/\r\n/g, '\n').split('\n');

  let currentArrayKey: string | null = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // YAML block sequence item: "  - value"
    if (currentArrayKey && /^\s+-\s+/.test(rawLine)) {
      const val = unquoteYamlString(stripInlineComment(rawLine.replace(/^\s+-\s+/, '')));
      (result[currentArrayKey] as string[]).push(val);
      continue;
    }

    currentArrayKey = null;

    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) {
      throw new Error(`Malformed frontmatter line ${idx + 1}: "${trimmed}"`);
    }

    const key = rawLine.slice(0, colonIdx).trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      throw new Error(`Invalid frontmatter key on line ${idx + 1}: "${key}"`);
    }

    const rawValue = stripInlineComment(rawLine.slice(colonIdx + 1));

    if (rawValue === '') {
      // May start a multi-line sequence
      result[key] = [];
      currentArrayKey = key;
      continue;
    }

    if (rawValue.startsWith('[')) {
      result[key] = parseYamlInlineArray(rawValue);
      continue;
    }

    if (rawValue === 'true') {
      result[key] = true;
      continue;
    }

    if (rawValue === 'false') {
      result[key] = false;
      continue;
    }

    if (rawValue === 'null' || rawValue === '~') {
      result[key] = undefined;
      continue;
    }

    result[key] = unquoteYamlString(rawValue);
  }

  return result;
}

export function extractFrontmatterAndBody(rawContent: string): {
  yamlBlock: string;
  body: string;
} {
  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    throw new Error('Missing or unterminated YAML frontmatter delimited by "---".');
  }
  return {
    yamlBlock: match[1],
    body: match[2].trim(),
  };
}

export function extractSlugFromPath(filePath: string): string {
  return path.basename(filePath).replace(/\.mdx$/i, '');
}

export function buildCanonicalUrl(slug: string, siteOrigin = DEFAULT_SITE_ORIGIN): string {
  const origin = siteOrigin.replace(/\/$/, '');
  return `${origin}/writing/${slug}/`;
}

export function parseArticleContent(
  rawContent: string,
  filePath: string,
  siteOrigin = DEFAULT_SITE_ORIGIN
): ParsedArticle {
  const slug = extractSlugFromPath(filePath);
  const issues: ValidationIssue[] = [];

  if (!SLUG_PATTERN.test(slug)) {
    issues.push({
      field: 'slug',
      message: `Invalid slug "${slug}". Expected lowercase alphanumeric words separated by hyphens.`,
    });
  }

  let yamlBlock: string;
  let body: string;
  try {
    const extracted = extractFrontmatterAndBody(rawContent);
    yamlBlock = extracted.yamlBlock;
    body = extracted.body;
  } catch (err) {
    issues.push({
      field: 'frontmatter',
      message: err instanceof Error ? err.message : 'Unable to extract YAML frontmatter.',
    });
    throw new ArticleValidationError(slug, filePath, issues);
  }

  let data: Record<string, unknown>;
  try {
    data = parseYamlFrontmatter(yamlBlock);
  } catch (err) {
    issues.push({
      field: 'frontmatter',
      message: err instanceof Error ? err.message : 'Unable to parse YAML frontmatter.',
    });
    throw new ArticleValidationError(slug, filePath, issues);
  }

  const title = typeof data.title === 'string' ? data.title.trim() : '';
  if (!title) {
    issues.push({ field: 'title', message: 'Title is required and must be non-empty.' });
  }

  const type = typeof data.type === 'string' ? data.type.trim() : '';
  if (!type) {
    issues.push({ field: 'type', message: 'Type is required and must be non-empty.' });
  }

  const readingTime = typeof data.readingTime === 'string' ? data.readingTime.trim() : '';
  if (!readingTime) {
    issues.push({ field: 'readingTime', message: 'readingTime is required and must be non-empty.' });
  }

  const excerpt = typeof data.excerpt === 'string' ? data.excerpt.trim() : '';
  if (!excerpt) {
    issues.push({ field: 'excerpt', message: 'excerpt is required and must be non-empty.' });
  }

  const rawDate = typeof data.date === 'string' ? data.date.trim() : '';
  let date = new Date(NaN);
  if (!rawDate) {
    issues.push({ field: 'date', message: 'date is required.' });
  } else {
    // Reject impossible calendar dates like 2026-02-31
    const isoDateMatch = rawDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoDateMatch) {
      const year = Number(isoDateMatch[1]);
      const month = Number(isoDateMatch[2]);
      const day = Number(isoDateMatch[3]);
      date = new Date(Date.UTC(year, month - 1, day));
      if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
      ) {
        date = new Date(NaN);
      }
    } else {
      date = new Date(rawDate);
    }

    if (Number.isNaN(date.getTime())) {
      issues.push({ field: 'date', message: `Invalid date "${rawDate}".` });
    }
  }

  let tags: string[] = [];
  if (data.tags !== undefined) {
    if (Array.isArray(data.tags) && data.tags.every((t) => typeof t === 'string')) {
      tags = data.tags.map((t) => t.trim()).filter(Boolean);
    } else {
      issues.push({ field: 'tags', message: 'tags must be an array of strings.' });
    }
  }

  const summary = typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : undefined;
  const featured = typeof data.featured === 'boolean' ? data.featured : false;
  const isDialogue = typeof data.isDialogue === 'boolean' ? data.isDialogue : false;
  const legacyUrl = typeof data.legacyUrl === 'string' && data.legacyUrl.trim() ? data.legacyUrl.trim() : undefined;

  let diagram: 'd2' | undefined;
  if (data.diagram !== undefined) {
    if (data.diagram === 'd2') {
      diagram = 'd2';
    } else {
      issues.push({
        field: 'diagram',
        message: `Unsupported diagram value "${String(data.diagram)}". Only "d2" is supported.`,
      });
    }
  }

  // Meaningful body content check (strip footnote definitions and bilingual separator to check real prose)
  const strippedBody = body
    .replace(/^\[\^[^\]]+\]:.*$/gm, '')
    .replace(/^---lang:[a-z-]+---$/gm, '')
    .trim();
  if (strippedBody.length < 10) {
    issues.push({
      field: 'body',
      message: 'Article body must contain meaningful content.',
    });
  }

  if (issues.length > 0) {
    throw new ArticleValidationError(slug, filePath, issues);
  }

  const frontmatter: ArticleFrontmatter = {
    title,
    type,
    date,
    dateIso: date.toISOString().slice(0, 10),
    readingTime,
    excerpt,
    summary,
    tags,
    featured,
    diagram,
    isDialogue,
    legacyUrl,
  };

  return {
    slug,
    filePath,
    canonicalUrl: buildCanonicalUrl(slug, siteOrigin),
    frontmatter,
    body,
    rawContent,
  };
}

export function parseArticleFile(filePath: string, siteOrigin = DEFAULT_SITE_ORIGIN): ParsedArticle {
  const absPath = path.resolve(filePath);
  const rawContent = fs.readFileSync(absPath, 'utf8');
  return parseArticleContent(rawContent, absPath, siteOrigin);
}
