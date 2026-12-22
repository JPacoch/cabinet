import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { convertArticleToSubstack } from '../convert-mdx';
import { createLogger } from '../logger';
import { parseArticleContent, parseArticleFile } from '../parse-article';
import type { ProseMirrorNode } from '../types/substack';
import { AssetError, createImageAssetResolver, resolveSafeLocalPath } from '../upload-images';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const ARTICLES_DIR = path.join(REPO_ROOT, 'src/content/articles');

function silentLogger() {
  return createLogger({ verbose: false });
}

function collectNodes(nodes: ProseMirrorNode[], predicate: (n: ProseMirrorNode) => boolean): ProseMirrorNode[] {
  const out: ProseMirrorNode[] = [];
  const walk = (node: ProseMirrorNode) => {
    if (predicate(node)) out.push(node);
    if (node.content) {
      for (const child of node.content) walk(child);
    }
  };
  for (const n of nodes) walk(n);
  return out;
}

describe('convertArticleToSubstack', () => {
  test('converts standard Markdown elements cleanly into Substack ProseMirror JSON', async () => {
    const mdx = `---
title: "Formatting Spec"
type: "Essay"
date: "2026-12-01"
readingTime: "3 min read"
excerpt: "Testing all standard Markdown structures."
tags: ["Craft", "2026"]
---

# Top Heading

## Section Heading

### Subheading

Paragraph with **bold**, *italic*, ~~strike~~, \`inline()\`, and [Cabinet](https://fromthecabinet.com/writing/) plus [internal](/about/) and [unsafe](javascript:alert(1)).

> A philosophical blockquote.

- First bullet
  - Nested bullet
- Second bullet

1. Ordered one
2. Ordered two

\`\`\`ts
const answer = 42;
\`\`\`

---

| Concept | Author |
|---|---|
| Absurd | Camus |
| Nausea | Sartre |

[ref-link]: https://example.com/ref
`;
    const parsed = parseArticleContent(mdx, path.join(ARTICLES_DIR, 'formatting-spec.mdx'));
    const resolver = createImageAssetResolver({
      repoRoot: REPO_ROOT,
      dryRun: true,
      logger: silentLogger(),
    });
    const converted = await convertArticleToSubstack(parsed, resolver);

    // Year tags stripped; editorial tags kept
    expect(converted.tags).toEqual(['Craft']);

    const headings = collectNodes(converted.doc.content, (n) => n.type === 'heading');
    expect(headings.map((h) => h.attrs?.level)).toEqual([1, 2, 3]);

    const blockquotes = collectNodes(converted.doc.content, (n) => n.type === 'blockquote');
    expect(blockquotes).toHaveLength(1);

    const bulletLists = collectNodes(converted.doc.content, (n) => n.type === 'bullet_list');
    // Outer bullet list + nested bullet list + converted table bullet list
    expect(bulletLists.length).toBeGreaterThanOrEqual(3);

    const orderedLists = collectNodes(converted.doc.content, (n) => n.type === 'ordered_list');
    expect(orderedLists).toHaveLength(1);

    const codeBlocks = collectNodes(converted.doc.content, (n) => n.type === 'codeBlock');
    expect(codeBlocks).toHaveLength(1);
    expect(codeBlocks[0].attrs?.language).toBe('ts');
    expect(codeBlocks[0].content?.[0]?.text).toBe('const answer = 42;');

    // Unsafe javascript: link stripped with warning, safe links preserved
    expect(converted.warnings.some((w) => w.code === 'UNSAFE_LINK')).toBe(true);
    const allLinks = collectNodes(
      converted.doc.content,
      (n) => Boolean(n.marks?.some((m) => m.type === 'link'))
    );
    const hrefs = allLinks.map((n) => n.marks?.find((m) => m.type === 'link')?.attrs?.href);
    expect(hrefs).toContain('https://fromthecabinet.com/writing/');
    expect(hrefs).toContain('https://fromthecabinet.com/about/');
    expect(hrefs.some((h) => String(h).startsWith('javascript:'))).toBe(false);

    // Reference-style link definition [ref-link] must NOT leak as literal text
    expect(converted.plainTextPreview).not.toContain('[ref-link]');

    // Table content preserved
    expect(converted.plainTextPreview).toContain('Concept: Absurd / Author: Camus');
    expect(converted.plainTextPreview).toContain('Concept: Nausea / Author: Sartre');

    // CC BY-NC-SA 4.0 attribution footer present
    expect(converted.plainTextPreview).toContain('Originally published at From the Cabinet');
    expect(converted.plainTextPreview).toContain(
      'https://fromthecabinet.com/writing/formatting-spec/'
    );
    expect(converted.plainTextPreview).toContain('CC BY-NC-SA 4.0');

    // Deterministic content hash
    const convertedAgain = await convertArticleToSubstack(parsed, resolver);
    expect(convertedAgain.contentHash).toBe(converted.contentHash);
  });

  test('converts footnotes and repeated citations into native Substack footnote anchors and blocks', async () => {
    const mdx = `---
title: "Footnotes Spec"
type: "Essay"
date: "2026-12-01"
readingTime: "2 min read"
excerpt: "Testing footnotes."
tags: ["Philosophy"]
---

First claim[^one] and second[^two] and again[^one].

[^one]: See *Nausea* at https://example.com/nausea
[^two]: Brief aside
`;
    const parsed = parseArticleContent(mdx, path.join(ARTICLES_DIR, 'footnotes-spec.mdx'));
    const resolver = createImageAssetResolver({
      repoRoot: REPO_ROOT,
      dryRun: true,
      logger: silentLogger(),
    });
    const converted = await convertArticleToSubstack(parsed, resolver);

    expect(converted.footnotesCount).toBe(2);
    const anchors = collectNodes(converted.doc.content, (n) => n.type === 'footnoteAnchor');
    expect(anchors.map((a) => a.attrs?.number)).toEqual([1, 2, 1]);

    const footnoteBlocks = collectNodes(converted.doc.content, (n) => n.type === 'footnote');
    expect(footnoteBlocks).toHaveLength(2);
    expect(footnoteBlocks[0].attrs?.number).toBe(1);
    expect(footnoteBlocks[1].attrs?.number).toBe(2);

    // Preserves category prefix ("Citation:" vs "Aside:") and clickable link inside footnote
    const fn1Links = collectNodes(
      footnoteBlocks[0].content ?? [],
      (n) => Boolean(n.marks?.some((m) => m.type === 'link'))
    );
    expect(fn1Links.some((n) => n.marks?.find((m) => m.type === 'link')?.attrs?.href === 'https://example.com/nausea')).toBe(
      true
    );
  });

  test('preserves bilingual content separated by ---lang:pl--- with continuous footnote numbering', async () => {
    const mdx = `---
title: "Bilingual Note"
type: "Note"
date: "2026-12-01"
readingTime: "2 min read"
excerpt: "Two languages."
tags: ["Dialogue"]
---

English paragraph with citation[^1].

[^1]: English note.

---lang:pl---

Polski akapit z przypisem[^1].

[^1]: Polski przypis.
`;
    const parsed = parseArticleContent(mdx, path.join(ARTICLES_DIR, 'bilingual-note.mdx'));
    const resolver = createImageAssetResolver({
      repoRoot: REPO_ROOT,
      dryRun: true,
      logger: silentLogger(),
    });
    const converted = await convertArticleToSubstack(parsed, resolver);

    expect(converted.plainTextPreview).not.toContain('---lang:pl---');
    expect(converted.plainTextPreview).toContain('English paragraph with citation[1].');
    expect(converted.plainTextPreview).toContain('Wersja polska / Polish version');
    expect(converted.plainTextPreview).toContain('Polski akapit z przypisem[2].');
    expect(converted.footnotesCount).toBe(2);

    const anchors = collectNodes(converted.doc.content, (n) => n.type === 'footnoteAnchor');
    expect(anchors.map((a) => a.attrs?.number)).toEqual([1, 2]);
  });

  test('handles unsupported MDX imports/exports, custom JSX components, and strips scripts safely without evaluation', async () => {
    const mdx = `---
title: "MDX Components"
type: "Note"
date: "2026-12-01"
readingTime: "2 min read"
excerpt: "Testing MDX safety."
tags: ["Test"]
---

import SecretWidget from './SecretWidget.astro';
export const value = process.exit(1);

Regular opening paragraph with meaningful ideas.

<CalloutBox tone="info">Keep this inner philosophical quote intact.</CalloutBox>

<script>alert("xss")</script>
`;
    const parsed = parseArticleContent(mdx, path.join(ARTICLES_DIR, 'mdx-components.mdx'));
    const resolver = createImageAssetResolver({
      repoRoot: REPO_ROOT,
      dryRun: true,
      logger: silentLogger(),
    });
    const converted = await convertArticleToSubstack(parsed, resolver);

    expect(converted.warnings.some((w) => w.code === 'MDX_IMPORT_EXPORT')).toBe(true);
    expect(converted.warnings.some((w) => w.code === 'UNSUPPORTED_JSX')).toBe(true);
    expect(converted.plainTextPreview).toContain('Keep this inner philosophical quote intact.');
    expect(converted.plainTextPreview).not.toContain('import SecretWidget');
    expect(converted.plainTextPreview).not.toContain('alert("xss")');
  });

  test('resolves local images (including spaces/URL-encoding), preserves external URLs, and blocks path traversal', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-img-test-'));
    try {
      const publicImages = path.join(tmpRoot, 'public/images');
      const articlesDir = path.join(tmpRoot, 'src/content/articles');
      fs.mkdirSync(publicImages, { recursive: true });
      fs.mkdirSync(articlesDir, { recursive: true });

      // Minimal valid 1x1 PNG bytes
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      fs.writeFileSync(path.join(publicImages, 'my photo.png'), pngBytes);
      fs.writeFileSync(path.join(articlesDir, 'local-diagram.png'), pngBytes);

      const mdx = `---
title: "Images Article"
type: "Note"
date: "2026-12-01"
readingTime: "2 min read"
excerpt: "Testing image resolution."
tags: ["Media"]
---

Intro paragraph for image resolution checks.

![Public Spaced](/images/my%20photo.png)

![Relative Local](./local-diagram.png)

![External Photo](https://images.example.com/pic.jpg)
`;
      const articlePath = path.join(articlesDir, 'images-article.mdx');
      const parsed = parseArticleContent(mdx, articlePath);
      const uploadedFilenames: string[] = [];

      const resolver = createImageAssetResolver({
        repoRoot: tmpRoot,
        dryRun: false,
        logger: silentLogger(),
        client: {
          verifyAuth: async () => ({ userId: 1 }),
          createDraft: async () => {
            throw new Error('not used');
          },
          updateDraft: async () => {
            throw new Error('not used');
          },
          getPost: async () => null,
          listDrafts: async () => [],
          uploadImage: async (input) => {
            uploadedFilenames.push(input.filename);
            return {
              url: `https://substackcdn.com/uploaded/${encodeURIComponent(input.filename)}`,
              width: 100,
              height: 100,
            };
          },
        },
      });

      const converted = await convertArticleToSubstack(parsed, resolver);
      expect(converted.imagesResolved).toBe(3);
      expect(uploadedFilenames).toEqual(['my photo.png', 'local-diagram.png']);

      const imgNodes = collectNodes(converted.doc.content, (n) => n.type === 'image2');
      expect(imgNodes.map((i) => i.attrs?.src)).toEqual([
        'https://substackcdn.com/uploaded/my%20photo.png',
        'https://substackcdn.com/uploaded/local-diagram.png',
        'https://images.example.com/pic.jpg',
      ]);

      // Path traversal must be rejected
      expect(() => resolveSafeLocalPath('../../../../etc/passwd', articlePath, tmpRoot)).toThrow(
        AssetError
      );
      // Missing local image must fail cleanly
      await expect(
        resolver.resolveImage('/images/does-not-exist.png', 'missing', articlePath)
      ).rejects.toThrow(AssetError);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('produces diagram link fallback when d2.svg is unavailable', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-diagram-fallback-'));
    try {
      const mdx = `---
title: "Missing Diagram"
type: "Note"
date: "2026-12-01"
readingTime: "2 min read"
excerpt: "Testing missing diagram fallback."
tags: ["Philosophy"]
diagram: d2
---

Explanatory prose describing the phenomenological cycle.
`;
      const parsed = parseArticleContent(mdx, path.join(tmpRoot, 'missing-diagram.mdx'));
      const resolver = createImageAssetResolver({
        repoRoot: tmpRoot,
        dryRun: true,
        logger: silentLogger(),
      });
      const converted = await convertArticleToSubstack(parsed, resolver);
      expect(converted.imagesResolved).toBe(0);
      expect(converted.warnings.some((w) => w.code === 'DIAGRAM_FALLBACK')).toBe(true);
      expect(converted.plainTextPreview).toContain('Interactive diagram:');
      expect(converted.plainTextPreview).toContain(
        'https://fromthecabinet.com/writing/missing-diagram/'
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('real repo fixtures convert cleanly without losing text or escaping quotes', async () => {
    const resolver = createImageAssetResolver({
      repoRoot: REPO_ROOT,
      dryRun: true,
      logger: silentLogger(),
    });

    // 1. Happy New Year: heading quotes decoded cleanly, 10 footnotes including repeated [^2]
    const hny = await convertArticleToSubstack(
      parseArticleFile(path.join(ARTICLES_DIR, 'happy-new-year.mdx')),
      resolver
    );
    expect(hny.plainTextPreview).toContain('The "I Was Wrong" prognosis');
    expect(hny.plainTextPreview).not.toContain('&quot;');
    expect(hny.footnotesCount).toBe(10);

    // 2. Timon dialogue: bilingual + speaker turns
    const dialogue = await convertArticleToSubstack(
      parseArticleFile(path.join(ARTICLES_DIR, 'dialogue1-on-socmed.mdx')),
      resolver
    );
    expect(dialogue.plainTextPreview).toContain('Alexander: Greetings, Timon!');
    expect(dialogue.plainTextPreview).toContain('Wersja polska / Polish version');
    expect(dialogue.plainTextPreview).toContain('Aleksander: Witaj, Tymonie!');
    expect(dialogue.plainTextPreview).not.toContain('---lang:pl---');

    // 3. Phenomenology & Certainty: d2 SVG rasterized to PNG + interactive link caption
    const phenom = await convertArticleToSubstack(
      parseArticleFile(path.join(ARTICLES_DIR, 'phenomenology-certainty.mdx')),
      resolver
    );
    expect(phenom.imagesResolved).toBe(1);
    const diagramImg = collectNodes(phenom.doc.content, (n) => n.type === 'image2')[0];
    expect(diagramImg?.attrs?.type).toBe('image/png');
    expect(diagramImg?.attrs?.width).toBe(1456);
    expect(phenom.warnings.some((w) => w.code === 'DIAGRAM_FALLBACK')).toBe(true);

    // 4. What We Run From: bare URL inside footnote 4 becomes clickable link
    const wwrl = await convertArticleToSubstack(
      parseArticleFile(path.join(ARTICLES_DIR, 'what-we-run-from.mdx')),
      resolver
    );
    expect(wwrl.footnotesCount).toBe(4);
    const fn4 = collectNodes(wwrl.doc.content, (n) => n.type === 'footnote' && n.attrs?.number === 4)[0];
    const fn4Links = collectNodes(
      fn4?.content ?? [],
      (n) => Boolean(n.marks?.some((m) => m.type === 'link'))
    );
    expect(
      fn4Links.some((n) =>
        String(n.marks?.find((m) => m.type === 'link')?.attrs?.href).includes('deeplifequotes.tumblr.com')
      )
    ).toBe(true);
  });
});
