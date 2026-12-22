import crypto from 'node:crypto';
import { marked, type Token, type Tokens } from 'marked';
import { parseDialogueMarkdown } from './convert-dialogues';
import {
  extractFootnotes,
  FOOTNOTE_TOKEN_REGEX,
  type FootnoteDefinition,
} from './convert-footnotes';
import type { Logger } from './logger';
import type { ParsedArticle } from './types/article';
import type { ProseMirrorDoc, ProseMirrorMark, ProseMirrorNode } from './types/substack';
import type { ImageAssetResolver } from './upload-images';

export const CONVERTER_VERSION = 1;
const BILINGUAL_SEPARATOR = '---lang:pl---';

export interface ConversionWarning {
  code:
    | 'UNRESOLVED_FOOTNOTE'
    | 'UNUSED_FOOTNOTE'
    | 'MDX_IMPORT_EXPORT'
    | 'UNSUPPORTED_JSX'
    | 'DIAGRAM_FALLBACK'
    | 'UNSAFE_LINK';
  message: string;
}

export interface ConvertedArticle {
  slug: string;
  title: string;
  subtitle: string;
  canonicalUrl: string;
  tags: string[];
  doc: ProseMirrorDoc;
  plainTextPreview: string;
  contentHash: string;
  imagesResolved: number;
  footnotesCount: number;
  warnings: ConversionWarning[];
}

export class ContentConversionError extends Error {
  readonly slug: string;
  constructor(slug: string, message: string) {
    super(`Conversion failed for "${slug}": ${message}`);
    this.name = 'ContentConversionError';
    this.slug = slug;
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function sanitizeHref(rawHref: string, warnings: ConversionWarning[]): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return `https://fromthecabinet.com${trimmed}`;
  }
  if (trimmed.startsWith('#')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' ||
      parsed.protocol === 'http:' ||
      parsed.protocol === 'mailto:'
    ) {
      return parsed.toString();
    }
    warnings.push({
      code: 'UNSAFE_LINK',
      message: `Stripped link with unsupported protocol "${parsed.protocol}".`,
    });
    return null;
  } catch {
    warnings.push({
      code: 'UNSAFE_LINK',
      message: `Stripped malformed link URL "${trimmed}".`,
    });
    return null;
  }
}

function textNode(value: string, marks: ProseMirrorMark[] = []): ProseMirrorNode {
  const node: ProseMirrorNode = { type: 'text', text: value };
  if (marks.length > 0) {
    node.marks = marks.map((m) => (m.attrs ? { type: m.type, attrs: { ...m.attrs } } : { type: m.type }));
  }
  return node;
}

function splitTextWithFootnoteAnchors(
  rawText: string,
  marks: ProseMirrorMark[]
): ProseMirrorNode[] {
  const decoded = decodeHtmlEntities(rawText);
  const nodes: ProseMirrorNode[] = [];
  let lastIndex = 0;

  FOOTNOTE_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FOOTNOTE_TOKEN_REGEX.exec(decoded)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(textNode(decoded.slice(lastIndex, match.index), marks));
    }
    const num = Number(match[1]);
    nodes.push({
      type: 'footnoteAnchor',
      attrs: { number: num },
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < decoded.length) {
    nodes.push(textNode(decoded.slice(lastIndex), marks));
  }

  return nodes;
}

function extractTextFromHtmlOrJsx(
  rawHtml: string,
  slug: string,
  warnings: ConversionWarning[]
): string {
  const trimmed = rawHtml.trim();
  // Pure HTML comments can be omitted cleanly
  if (/^<!--[\s\S]*-->$/.test(trimmed)) return '';

  // Detect custom JSX/PascalCase component tags or dangerous script/style tags
  const isClosingTag = /^<\s*\//.test(trimmed);
  const tagMatch = trimmed.match(/^<\s*\/?\s*([A-Za-z][A-Za-z0-9._-]*)/);
  const tagName = tagMatch?.[1];
  if (tagName && /^(script|style|iframe|object|embed)$/i.test(tagName)) {
    if (!isClosingTag) {
      warnings.push({
        code: 'UNSUPPORTED_JSX',
        message: `Stripped unsafe <${tagName}> block in "${slug}".`,
      });
    }
    return '';
  }

  if (!isClosingTag && tagName && /^[A-Z]/.test(tagName)) {
    warnings.push({
      code: 'UNSUPPORTED_JSX',
      message: `Unsupported MDX/JSX component <${tagName}> in "${slug}" converted to plain-text fallback.`,
    });
  }

  const innerText = decodeHtmlEntities(trimmed.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return innerText;
}

function stripMdxImportExports(
  markdown: string,
  slug: string,
  warnings: ConversionWarning[]
): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let inFence = false;
  let fenceChar = '';

  for (const line of lines) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      kept.push(line);
      continue;
    }

    if (!inFence && /^(?:import|export)\s+.+$/.test(line.trim())) {
      warnings.push({
        code: 'MDX_IMPORT_EXPORT',
        message: `Removed MDX module statement in "${slug}": ${line.trim().slice(0, 80)}`,
      });
      continue;
    }

    kept.push(line);
  }

  return kept.join('\n');
}

function buildCaptionedImageNode(
  src: string,
  alt: string,
  options: {
    width?: number;
    height?: number;
    bytes?: number;
    mimeType?: string;
    captionNodes?: ProseMirrorNode[];
    href?: string;
  } = {}
): ProseMirrorNode {
  const content: ProseMirrorNode[] = [
    {
      type: 'image2',
      attrs: {
        src,
        srcNoWatermark: null,
        fullscreen: false,
        imageSize: 'normal',
        height: options.height ?? 819,
        width: options.width ?? 1456,
        resizeWidth: 728,
        bytes: options.bytes ?? null,
        alt: alt || null,
        title: null,
        type: options.mimeType ?? null,
        href: options.href ?? null,
        belowTheFold: false,
        topImage: false,
        internalRedirect: null,
        isProcessing: false,
        align: null,
        offset: false,
      },
    },
  ];

  if (options.captionNodes && options.captionNodes.length > 0) {
    content.push({
      type: 'caption',
      content: options.captionNodes,
    });
  }

  return {
    type: 'captionedImage',
    content,
  };
}

interface ConversionContext {
  article: ParsedArticle;
  resolver: ImageAssetResolver;
  warnings: ConversionWarning[];
  imagesResolved: number;
}

async function convertInlineTokens(
  tokens: Token[] | undefined,
  marks: ProseMirrorMark[],
  ctx: ConversionContext
): Promise<ProseMirrorNode[]> {
  if (!tokens || tokens.length === 0) return [];
  const out: ProseMirrorNode[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          out.push(...(await convertInlineTokens(t.tokens, marks, ctx)));
        } else if (t.text) {
          out.push(...splitTextWithFootnoteAnchors(t.text, marks));
        }
        break;
      }
      case 'escape': {
        const e = token as Tokens.Escape;
        out.push(...splitTextWithFootnoteAnchors(e.text, marks));
        break;
      }
      case 'strong': {
        const s = token as Tokens.Strong;
        out.push(...(await convertInlineTokens(s.tokens, [...marks, { type: 'strong' }], ctx)));
        break;
      }
      case 'em': {
        const em = token as Tokens.Em;
        out.push(...(await convertInlineTokens(em.tokens, [...marks, { type: 'em' }], ctx)));
        break;
      }
      case 'del': {
        const del = token as Tokens.Del;
        out.push(
          ...(await convertInlineTokens(del.tokens, [...marks, { type: 'strikethrough' }], ctx))
        );
        break;
      }
      case 'codespan': {
        const cs = token as Tokens.Codespan;
        out.push(textNode(decodeHtmlEntities(cs.text), [...marks, { type: 'code' }]));
        break;
      }
      case 'link': {
        const link = token as Tokens.Link;
        const safeHref = sanitizeHref(link.href, ctx.warnings);
        const nextMarks: ProseMirrorMark[] = safeHref
          ? [...marks, { type: 'link', attrs: { href: safeHref } }]
          : marks;
        if (link.tokens && link.tokens.length > 0) {
          out.push(...(await convertInlineTokens(link.tokens, nextMarks, ctx)));
        } else if (link.text) {
          out.push(...splitTextWithFootnoteAnchors(link.text, nextMarks));
        }
        break;
      }
      case 'br': {
        out.push(textNode(' ', marks));
        break;
      }
      case 'image': {
        // Inline images are promoted safely if standalone; if inline inside text, fallback to linked alt text
        const img = token as Tokens.Image;
        const resolved = await ctx.resolver.resolveImage(img.href, img.text || '', ctx.article.filePath);
        ctx.imagesResolved += 1;
        const label = img.text?.trim() || 'Image';
        out.push(textNode(label, [...marks, { type: 'link', attrs: { href: resolved.src } }]));
        break;
      }
      case 'html': {
        const htmlTok = token as Tokens.HTML;
        const extracted = extractTextFromHtmlOrJsx(htmlTok.raw, ctx.article.slug, ctx.warnings);
        if (extracted) {
          out.push(...splitTextWithFootnoteAnchors(extracted, marks));
        }
        break;
      }
      default: {
        const fallbackText = 'text' in token && typeof token.text === 'string' ? token.text : '';
        if (fallbackText) {
          out.push(...splitTextWithFootnoteAnchors(fallbackText, marks));
        }
        break;
      }
    }
  }

  return out;
}

async function convertInlineMarkdown(
  rawInline: string,
  ctx: ConversionContext
): Promise<ProseMirrorNode[]> {
  const tokens = marked.Lexer.lexInline(rawInline, { gfm: true, breaks: false });
  return convertInlineTokens(tokens, [], ctx);
}

async function convertParagraphToken(
  token: Tokens.Paragraph,
  ctx: ConversionContext
): Promise<ProseMirrorNode[]> {
  // Detect standalone image paragraph: ![alt](src) or [![alt](src)](href)
  const nonEmptyTokens = (token.tokens ?? []).filter(
    (t) => !(t.type === 'text' && !(t as Tokens.Text).text.trim())
  );

  if (nonEmptyTokens.length === 1 && nonEmptyTokens[0].type === 'image') {
    const img = nonEmptyTokens[0] as Tokens.Image;
    const resolved = await ctx.resolver.resolveImage(img.href, img.text || '', ctx.article.filePath);
    ctx.imagesResolved += 1;
    return [
      buildCaptionedImageNode(resolved.src, resolved.alt, {
        width: resolved.width,
        height: resolved.height,
        bytes: resolved.bytes,
        mimeType: resolved.mimeType,
        captionNodes: img.title ? [textNode(decodeHtmlEntities(img.title))] : undefined,
      }),
    ];
  }

  if (nonEmptyTokens.length === 1 && nonEmptyTokens[0].type === 'link') {
    const link = nonEmptyTokens[0] as Tokens.Link;
    const inner = (link.tokens ?? []).filter(
      (t) => !(t.type === 'text' && !(t as Tokens.Text).text.trim())
    );
    if (inner.length === 1 && inner[0].type === 'image') {
      const img = inner[0] as Tokens.Image;
      const resolved = await ctx.resolver.resolveImage(img.href, img.text || '', ctx.article.filePath);
      ctx.imagesResolved += 1;
      const safeHref = sanitizeHref(link.href, ctx.warnings) ?? undefined;
      return [
        buildCaptionedImageNode(resolved.src, resolved.alt, {
          width: resolved.width,
          height: resolved.height,
          bytes: resolved.bytes,
          mimeType: resolved.mimeType,
          href: safeHref,
        }),
      ];
    }
  }

  const inlineNodes = await convertInlineTokens(token.tokens, [], ctx);
  if (inlineNodes.length === 0) return [];
  return [{ type: 'paragraph', content: inlineNodes }];
}

async function convertListItemToken(
  item: Tokens.ListItem,
  ctx: ConversionContext
): Promise<ProseMirrorNode> {
  const children: ProseMirrorNode[] = [];

  for (const child of item.tokens) {
    if (child.type === 'text') {
      const t = child as Tokens.Text;
      const inline = t.tokens
        ? await convertInlineTokens(t.tokens, [], ctx)
        : splitTextWithFootnoteAnchors(t.text, []);
      if (inline.length > 0) {
        children.push({ type: 'paragraph', content: inline });
      }
    } else if (child.type === 'list') {
      children.push(await convertListToken(child as Tokens.List, ctx));
    } else if (child.type === 'paragraph') {
      children.push(...(await convertParagraphToken(child as Tokens.Paragraph, ctx)));
    } else if (child.type === 'space') {
      continue;
    } else {
      children.push(...(await convertBlockTokens([child], ctx)));
    }
  }

  if (children.length === 0) {
    children.push({ type: 'paragraph', content: [] });
  }

  return {
    type: 'list_item',
    content: children,
  };
}

async function convertListToken(
  list: Tokens.List,
  ctx: ConversionContext
): Promise<ProseMirrorNode> {
  const items: ProseMirrorNode[] = [];
  for (const item of list.items) {
    items.push(await convertListItemToken(item, ctx));
  }
  return {
    type: list.ordered ? 'ordered_list' : 'bullet_list',
    content: items,
  };
}

async function convertTableToken(
  table: Tokens.Table,
  ctx: ConversionContext
): Promise<ProseMirrorNode[]> {
  // Substack ProseMirror does not have a native table node; preserve all data cleanly as structured list items
  const headers = await Promise.all(
    table.header.map((cell) => convertInlineTokens(cell.tokens, [], ctx))
  );
  const headerLabels = headers.map((nodes) =>
    nodes
      .map((n) => n.text ?? '')
      .join('')
      .trim()
  );

  const listItems: ProseMirrorNode[] = [];
  for (const row of table.rows) {
    const rowContent: ProseMirrorNode[] = [];
    for (let c = 0; c < row.length; c++) {
      if (c > 0) rowContent.push(textNode(' / '));
      const label = headerLabels[c];
      if (label) {
        rowContent.push(textNode(`${label}: `, [{ type: 'strong' }]));
      }
      const cellNodes = await convertInlineTokens(row[c].tokens, [], ctx);
      rowContent.push(...cellNodes);
    }
    listItems.push({
      type: 'list_item',
      content: [{ type: 'paragraph', content: rowContent }],
    });
  }

  return [{ type: 'bullet_list', content: listItems }];
}

async function convertBlockTokens(
  tokens: Token[],
  ctx: ConversionContext
): Promise<ProseMirrorNode[]> {
  const out: ProseMirrorNode[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case 'space':
      case 'def':
        break;
      case 'heading': {
        const heading = token as Tokens.Heading;
        const level = Math.min(Math.max(heading.depth, 1), 3);
        const content = await convertInlineTokens(heading.tokens, [], ctx);
        if (content.length > 0) {
          out.push({
            type: 'heading',
            attrs: { level },
            content,
          });
        }
        break;
      }
      case 'paragraph': {
        out.push(...(await convertParagraphToken(token as Tokens.Paragraph, ctx)));
        break;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        const inner = await convertBlockTokens(bq.tokens, ctx);
        if (inner.length > 0) {
          out.push({
            type: 'blockquote',
            content: inner,
          });
        }
        break;
      }
      case 'list': {
        out.push(await convertListToken(token as Tokens.List, ctx));
        break;
      }
      case 'code': {
        const code = token as Tokens.Code;
        const node: ProseMirrorNode = {
          type: 'codeBlock',
          content: [textNode(code.text)],
        };
        if (code.lang?.trim()) {
          node.attrs = { language: code.lang.trim() };
        }
        out.push(node);
        break;
      }
      case 'hr': {
        out.push({ type: 'horizontal_rule' });
        break;
      }
      case 'table': {
        out.push(...(await convertTableToken(token as Tokens.Table, ctx)));
        break;
      }
      case 'html': {
        const html = token as Tokens.HTML;
        const extracted = extractTextFromHtmlOrJsx(html.raw, ctx.article.slug, ctx.warnings);
        if (extracted) {
          out.push({
            type: 'paragraph',
            content: splitTextWithFootnoteAnchors(extracted, []),
          });
        }
        break;
      }
      default: {
        const raw = 'raw' in token && typeof token.raw === 'string' ? token.raw.trim() : '';
        if (raw) {
          out.push({
            type: 'paragraph',
            content: splitTextWithFootnoteAnchors(raw, []),
          });
        }
        break;
      }
    }
  }

  return out;
}

async function convertLanguagePart(
  rawPartMarkdown: string,
  startingFootnoteNumber: number,
  ctx: ConversionContext
): Promise<{
  nodes: ProseMirrorNode[];
  footnotes: FootnoteDefinition[];
  nextFootnoteNumber: number;
}> {
  const withoutMdxImports = stripMdxImportExports(rawPartMarkdown, ctx.article.slug, ctx.warnings);
  const fnResult = extractFootnotes(withoutMdxImports, startingFootnoteNumber);

  for (const label of fnResult.unresolvedLabels) {
    ctx.warnings.push({
      code: 'UNRESOLVED_FOOTNOTE',
      message: `Unresolved footnote reference [^${label}] in "${ctx.article.slug}".`,
    });
  }

  for (const label of fnResult.unusedLabels) {
    ctx.warnings.push({
      code: 'UNUSED_FOOTNOTE',
      message: `Footnote definition [^${label}] in "${ctx.article.slug}" was not referenced in the body.`,
    });
  }

  const nodes: ProseMirrorNode[] = [];

  if (ctx.article.frontmatter.isDialogue) {
    const segments = parseDialogueMarkdown(fnResult.cleanedMarkdown);
    for (const seg of segments) {
      if (seg.kind === 'turn') {
        const speechNodes = await convertInlineMarkdown(seg.turn.speech, ctx);
        nodes.push({
          type: 'paragraph',
          content: [textNode(`${seg.turn.speaker}: `, [{ type: 'strong' }]), ...speechNodes],
        });
      } else {
        const tokens = marked.lexer(seg.content, { gfm: true, breaks: false });
        nodes.push(...(await convertBlockTokens(tokens, ctx)));
      }
    }
  } else {
    const tokens = marked.lexer(fnResult.cleanedMarkdown, { gfm: true, breaks: false });
    nodes.push(...(await convertBlockTokens(tokens, ctx)));
  }

  const maxNum =
    fnResult.footnotes.length > 0
      ? Math.max(...fnResult.footnotes.map((f) => f.number))
      : startingFootnoteNumber - 1;

  return {
    nodes,
    footnotes: fnResult.footnotes,
    nextFootnoteNumber: maxNum + 1,
  };
}

function buildDiagramFallbackNode(canonicalUrl: string): ProseMirrorNode {
  return {
    type: 'paragraph',
    content: [
      textNode('Interactive diagram: ', [{ type: 'strong' }]),
      textNode('View the interactive zoomable diagram in the original article at ', [{ type: 'em' }]),
      textNode(canonicalUrl, [{ type: 'em' }, { type: 'link', attrs: { href: canonicalUrl } }]),
      textNode('.', [{ type: 'em' }]),
    ],
  };
}

function buildAttributionNodes(canonicalUrl: string): ProseMirrorNode[] {
  return [
    { type: 'horizontal_rule' },
    {
      type: 'paragraph',
      content: [
        textNode('Originally published at ', [{ type: 'em' }]),
        textNode('From the Cabinet', [
          { type: 'em' },
          { type: 'link', attrs: { href: 'https://fromthecabinet.com/' } },
        ]),
        textNode('. Read the original article at ', [{ type: 'em' }]),
        textNode(canonicalUrl, [
          { type: 'em' },
          { type: 'link', attrs: { href: canonicalUrl } },
        ]),
        textNode('. Written by Jakub Pacocha. Licensed under ', [{ type: 'em' }]),
        textNode('CC BY-NC-SA 4.0', [
          { type: 'em' },
          { type: 'link', attrs: { href: 'https://creativecommons.org/licenses/by-nc-sa/4.0/' } },
        ]),
        textNode('.', [{ type: 'em' }]),
      ],
    },
  ];
}

export function extractPlainText(doc: ProseMirrorDoc): string {
  const parts: string[] = [];

  const walk = (node: ProseMirrorNode) => {
    if (node.type === 'text' && node.text) {
      parts.push(node.text);
    } else if (node.type === 'footnoteAnchor' && node.attrs?.number !== undefined) {
      parts.push(`[${node.attrs.number}]`);
    } else if (node.type === 'image2' && node.attrs?.alt) {
      parts.push(`[Image: ${String(node.attrs.alt)}]`);
    } else if (node.type === 'horizontal_rule') {
      parts.push('\n---\n');
    }

    if (node.content) {
      for (const child of node.content) {
        walk(child);
      }
      if (
        node.type === 'paragraph' ||
        node.type === 'heading' ||
        node.type === 'list_item' ||
        node.type === 'codeBlock' ||
        node.type === 'footnote'
      ) {
        parts.push('\n');
      }
    }
  };

  for (const child of doc.content) {
    walk(child);
  }
  return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
}

export function computeContentHash(payload: {
  title: string;
  subtitle: string;
  canonicalUrl: string;
  tags: string[];
  doc: ProseMirrorDoc;
}): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ version: CONVERTER_VERSION, ...payload }))
    .digest('hex');
}

export async function convertArticleToSubstack(
  article: ParsedArticle,
  resolver: ImageAssetResolver,
  logger?: Logger
): Promise<ConvertedArticle> {
  const ctx: ConversionContext = {
    article,
    resolver,
    warnings: [],
    imagesResolved: 0,
  };

  const docContent: ProseMirrorNode[] = [];
  const allFootnotes: FootnoteDefinition[] = [];

  // Split bilingual content cleanly BEFORE markdown lexing so `---lang:pl---` is never parsed as <hr>
  const hasBilingual = article.body.includes(BILINGUAL_SEPARATOR);
  if (hasBilingual) {
    const [enRaw, ...plRest] = article.body.split(BILINGUAL_SEPARATOR);
    const plRaw = plRest.join(BILINGUAL_SEPARATOR).trim();

    const enPart = await convertLanguagePart(enRaw.trim(), 1, ctx);
    docContent.push(...enPart.nodes);
    allFootnotes.push(...enPart.footnotes);

    if (plRaw) {
      docContent.push({ type: 'horizontal_rule' });
      docContent.push({
        type: 'heading',
        attrs: { level: 2 },
        content: [textNode('Wersja polska / Polish version')],
      });
      const plPart = await convertLanguagePart(plRaw, enPart.nextFootnoteNumber, ctx);
      docContent.push(...plPart.nodes);
      allFootnotes.push(...plPart.footnotes);
    }
  } else {
    const single = await convertLanguagePart(article.body, 1, ctx);
    docContent.push(...single.nodes);
    allFootnotes.push(...single.footnotes);
  }

  // Handle interactive diagram (diagram: d2)
  if (article.frontmatter.diagram) {
    const diagramAsset = await resolver.resolveDiagram(article.frontmatter.diagram, article.slug);
    if (diagramAsset) {
      ctx.imagesResolved += 1;
      docContent.push(
        buildCaptionedImageNode(diagramAsset.src, diagramAsset.alt, {
          width: diagramAsset.width,
          height: diagramAsset.height,
          bytes: diagramAsset.bytes,
          mimeType: diagramAsset.mimeType,
          href: article.canonicalUrl,
          captionNodes: [
            textNode('Static preview of the diagram. '),
            textNode('Explore the interactive version on From the Cabinet', [
              { type: 'link', attrs: { href: article.canonicalUrl } },
            ]),
            textNode('.'),
          ],
        })
      );
      ctx.warnings.push({
        code: 'DIAGRAM_FALLBACK',
        message: `Interactive diagram (${article.frontmatter.diagram}) rendered as static PNG with link to ${article.canonicalUrl}.`,
      });
    } else {
      docContent.push(buildDiagramFallbackNode(article.canonicalUrl));
      ctx.warnings.push({
        code: 'DIAGRAM_FALLBACK',
        message: `Interactive diagram (${article.frontmatter.diagram}) converted to link fallback.`,
      });
    }
  }

  // Canonical attribution and CC BY-NC-SA 4.0 license footer
  docContent.push(...buildAttributionNodes(article.canonicalUrl));

  // Append Substack native footnote blocks at the end of the document
  for (const fn of allFootnotes) {
    const paragraphs: ProseMirrorNode[] = [];
    const chunks = fn.rawMarkdown.split(/\n\s*\n/).map((c) => c.trim()).filter(Boolean);
    if (chunks.length === 0) {
      paragraphs.push({
        type: 'paragraph',
        content: [textNode(`${fn.category}`, [{ type: 'strong' }])],
      });
    } else {
      for (let i = 0; i < chunks.length; i++) {
        const inline = await convertInlineMarkdown(chunks[i], ctx);
        const content =
          i === 0 ? [textNode(`${fn.category}: `, [{ type: 'strong' }]), ...inline] : inline;
        paragraphs.push({ type: 'paragraph', content });
      }
    }

    docContent.push({
      type: 'footnote',
      attrs: { number: fn.number },
      content: paragraphs,
    });
  }

  const doc: ProseMirrorDoc = {
    type: 'doc',
    content: docContent,
  };

  const plainTextPreview = extractPlainText(doc);
  if (plainTextPreview.length < 20) {
    throw new ContentConversionError(
      article.slug,
      'Converted document is unexpectedly empty; aborting to avoid content loss.'
    );
  }

  const subtitle = article.frontmatter.excerpt || article.frontmatter.summary || '';
  const tags = article.frontmatter.tags.filter((t) => !/^\d{4}$/.test(t));

  const contentHash = computeContentHash({
    title: article.frontmatter.title,
    subtitle,
    canonicalUrl: article.canonicalUrl,
    tags,
    doc,
  });

  if (logger) {
    for (const w of ctx.warnings) {
      logger.warn(`[${w.code}] ${w.message}`);
    }
  }

  return {
    slug: article.slug,
    title: article.frontmatter.title,
    subtitle,
    canonicalUrl: article.canonicalUrl,
    tags,
    doc,
    plainTextPreview,
    contentHash,
    imagesResolved: ctx.imagesResolved,
    footnotesCount: allFootnotes.length,
    warnings: ctx.warnings,
  };
}
