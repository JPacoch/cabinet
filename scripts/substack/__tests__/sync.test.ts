import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigError,
  loadSubstackAuthConfig,
  normalizePublicationUrl,
  normalizeSessionCookie,
  parseCliArgs,
} from '../config';
import { parseGitNameStatus, ZERO_COMMIT_SHA, discoverChangedArticlesFromGit } from '../discover-articles';
import { createLogger, type Logger } from '../logger';
import {
  PublishedPostProtectionError,
  SubstackAuthError,
  SubstackHttpClient,
} from '../substack-client';
import { runSubstackSync } from '../sync';
import { loadSyncState, saveSyncStateAtomic, SyncStateError } from '../sync-state';
import type {
  CreateDraftInput,
  SubstackClient,
  SubstackDraft,
  SubstackPost,
  UpdateDraftInput,
  UploadedImage,
  UploadImageInput,
} from '../types/substack';
import type { CliOptions } from '../types/sync';

function makeTempWorkspace(): {
  root: string;
  articlesDir: string;
  statePath: string;
  cleanup: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-sync-int-'));
  const articlesDir = path.join(root, 'src/content/articles');
  const statePath = path.join(root, '.github/substack-sync.json');
  fs.mkdirSync(articlesDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'public/images'), { recursive: true });
  return {
    root,
    articlesDir,
    statePath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function writeArticle(
  articlesDir: string,
  slug: string,
  overrides: { title?: string; body?: string; excerpt?: string } = {}
): string {
  const filePath = path.join(articlesDir, `${slug}.mdx`);
  const content = `---
title: "${overrides.title ?? `Title for ${slug}`}"
type: "Essay"
date: "2026-12-10"
readingTime: "4 min read"
excerpt: "${overrides.excerpt ?? 'A thoughtful excerpt about philosophy.'}"
tags: ["Philosophy", "2026"]
---

${overrides.body ?? 'This is a sufficiently detailed essay paragraph for synchronization testing.'}
`;
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function makeCapturingLogger(secrets: string[] = []): { logger: Logger; logs: string[] } {
  const logs: string[] = [];
  const base = createLogger({ verbose: true, secrets });
  const logger: Logger = {
    info: (m) => logs.push(`[INFO] ${base.redact(m)}`),
    warn: (m) => logs.push(`[WARN] ${base.redact(m)}`),
    error: (m) => logs.push(`[ERROR] ${base.redact(m)}`),
    debug: (m) => logs.push(`[DEBUG] ${base.redact(m)}`),
    addSecret: (s) => base.addSecret(s),
    redact: (s) => base.redact(s),
  };
  return { logger, logs };
}

class MockSubstackClient implements SubstackClient {
  nextId = 1000;
  posts = new Map<string, SubstackPost>();
  createdCalls: CreateDraftInput[] = [];
  updatedCalls: Array<{ draftId: string; input: UpdateDraftInput }> = [];
  uploadedCalls: UploadImageInput[] = [];
  failAuth?: Error;
  failUpload?: Error;
  failCreate?: Error;

  async verifyAuth(): Promise<{ userId: number }> {
    if (this.failAuth) throw this.failAuth;
    return { userId: 42 };
  }

  async createDraft(input: CreateDraftInput): Promise<SubstackDraft> {
    if (this.failCreate) throw this.failCreate;
    this.createdCalls.push(input);
    const id = String(++this.nextId);
    const post: SubstackPost = {
      id,
      title: input.title,
      subtitle: input.subtitle,
      isPublished: false,
      postDate: null,
      url: `https://jakubpacocha.substack.com/publish/post/${id}`,
    };
    this.posts.set(id, post);
    return { ...post };
  }

  async updateDraft(draftId: string, input: UpdateDraftInput): Promise<SubstackDraft> {
    const existing = this.posts.get(draftId);
    if (!existing) throw new Error(`Draft ${draftId} not found`);
    if (existing.isPublished || existing.postDate) {
      throw new PublishedPostProtectionError(draftId);
    }
    this.updatedCalls.push({ draftId, input });
    existing.title = input.title;
    existing.subtitle = input.subtitle;
    return { ...existing };
  }

  async getPost(postId: string): Promise<SubstackPost | null> {
    return this.posts.get(postId) ?? null;
  }

  async listDrafts(): Promise<SubstackDraft[]> {
    return Array.from(this.posts.values()).filter((p) => !p.isPublished);
  }

  async uploadImage(input: UploadImageInput): Promise<UploadedImage> {
    if (this.failUpload) throw this.failUpload;
    this.uploadedCalls.push(input);
    return {
      url: `https://substackcdn.com/image/${input.filename}`,
      width: 640,
      height: 480,
      bytes: input.data.byteLength,
      contentType: input.mimeType,
    };
  }
}

function baseOptions(ws: ReturnType<typeof makeTempWorkspace>, overrides: Partial<CliOptions> = {}): CliOptions {
  return {
    dryRun: false,
    validateOnly: false,
    all: true,
    slugs: [],
    verbose: false,
    statePath: ws.statePath,
    articlesDir: ws.articlesDir,
    ...overrides,
  };
}

describe('config and secret redaction', () => {
  test('validates env config and normalizes publication URL / session cookie', () => {
    expect(normalizePublicationUrl('jakubpacocha.substack.com/')).toBe(
      'https://jakubpacocha.substack.com'
    );
    expect(() => normalizePublicationUrl('http://insecure.substack.com')).toThrow(ConfigError);
    expect(normalizeSessionCookie('raw-cookie-token')).toBe('substack.sid=raw-cookie-token');
    expect(normalizeSessionCookie('substack.sid=abc; connect.sid=xyz')).toBe(
      'substack.sid=abc; connect.sid=xyz'
    );
    expect(() => loadSubstackAuthConfig({})).toThrow(/SUBSTACK_SESSION_COOKIE/);

    const cli = parseCliArgs(['--dry-run', '--slug', 'happy-new-year', '--verbose']);
    expect(cli.dryRun).toBe(true);
    expect(cli.slugs).toEqual(['happy-new-year']);
    expect(cli.verbose).toBe(true);
  });

  test('redacts cookies, auth headers, bearer tokens, and registered secrets', () => {
    const secretVal = 's%3AsuperSecretTokenValue12345';
    const logger = createLogger({ secrets: [secretVal] });
    const redacted = logger.redact(
      `Failed with Cookie: substack.sid=${secretVal} and Bearer eyJhbGciOiJIUzI1NiJ9.payload and decoded s:superSecretTokenValue12345`
    );
    expect(redacted).not.toContain(secretVal);
    expect(redacted).not.toContain('superSecretTokenValue12345');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).not.toMatch(/\d+=\[REDACTED\]/);
  });
});

describe('discover-articles git parsing', () => {
  test('parses added, modified, renamed, deleted MDX files and ignores non-article files', () => {
    const diff = [
      'A\tsrc/content/articles/new-essay.mdx',
      'M\tsrc/content/articles/edited-essay.mdx',
      'R100\tsrc/content/articles/old-name.mdx\tsrc/content/articles/new-name.mdx',
      'D\tsrc/content/articles/removed-essay.mdx',
      'M\tREADME.md',
    ].join('\n');

    const discovered = parseGitNameStatus(diff, '/repo', 'src/content/articles');
    expect(discovered.map((d) => ({ slug: d.slug, kind: d.kind, prev: d.previousSlug }))).toEqual([
      { slug: 'new-essay', kind: 'added', prev: undefined },
      { slug: 'edited-essay', kind: 'modified', prev: undefined },
      { slug: 'new-name', kind: 'renamed', prev: 'old-name' },
      { slug: 'removed-essay', kind: 'deleted', prev: undefined },
    ]);
  });

  test('falls back to full discovery on GitHub initial-push all-zeros SHA', () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'first-essay');
      const discovered = discoverChangedArticlesFromGit({
        repoRoot: ws.root,
        articlesDir: ws.articlesDir,
        base: ZERO_COMMIT_SHA,
        head: 'HEAD',
      });
      expect(discovered.map((d) => d.slug)).toEqual(['first-essay']);
    } finally {
      ws.cleanup();
    }
  });
});

describe('runSubstackSync integration scenarios', () => {
  test('1, 2, 3: creates a new draft, skips unchanged content, and updates existing draft on edit', async () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'attention');
      const client = new MockSubstackClient();
      const { logger } = makeCapturingLogger();

      // 1. Create
      const s1 = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
        commitSha: 'commit-1',
      });
      expect(s1.created).toBe(1);
      expect(client.createdCalls).toHaveLength(1);
      const saved1 = loadSyncState(ws.statePath);
      expect(saved1.articles['attention'].draftId).toBe('1001');
      expect(saved1.articles['attention'].status).toBe('draft');

      // 2. Skip unchanged
      const s2 = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
        commitSha: 'commit-2',
      });
      expect(s2.skipped).toBe(1);
      expect(client.createdCalls).toHaveLength(1);
      expect(client.updatedCalls).toHaveLength(0);

      // 3. Update when content changes
      writeArticle(ws.articlesDir, 'attention', {
        body: 'Updated essay body with new philosophical reflections on attention.',
      });
      const s3 = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
        commitSha: 'commit-3',
      });
      expect(s3.updated).toBe(1);
      expect(client.updatedCalls).toHaveLength(1);
      expect(client.updatedCalls[0].draftId).toBe('1001');
      const saved3 = loadSyncState(ws.statePath);
      expect(saved3.articles['attention'].lastSyncedCommit).toBe('commit-3');
      expect(saved3.articles['attention'].contentHash).not.toBe(
        saved1.articles['attention'].contentHash
      );
    } finally {
      ws.cleanup();
    }
  });

  test('4: protects already-published posts (both local state and remotely published)', async () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'local-pub');
      writeArticle(ws.articlesDir, 'remote-pub');

      saveSyncStateAtomic(ws.statePath, {
        version: 1,
        articles: {
          'local-pub': {
            draftId: '501',
            lastSyncedCommit: 'c0',
            lastSyncedAt: '2026-12-01T00:00:00.000Z',
            contentHash: 'old',
            status: 'published',
          },
          'remote-pub': {
            draftId: '502',
            lastSyncedCommit: 'c0',
            lastSyncedAt: '2026-12-01T00:00:00.000Z',
            contentHash: 'old',
            status: 'draft',
          },
        },
      });

      const client = new MockSubstackClient();
      client.posts.set('502', {
        id: '502',
        title: 'Remote Pub',
        isPublished: true,
        postDate: '2026-12-05T10:00:00.000Z',
        url: 'https://jakubpacocha.substack.com/p/remote-pub',
      });

      const { logger } = makeCapturingLogger();
      const summary = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
        commitSha: 'c1',
      });

      expect(summary.manualReview).toBe(2);
      expect(summary.updated).toBe(0);
      expect(summary.created).toBe(0);
      expect(client.updatedCalls).toHaveLength(0);

      // Remotely discovered published state should be persisted so future runs also skip immediately
      const updatedState = loadSyncState(ws.statePath);
      expect(updatedState.articles['remote-pub'].status).toBe('published');
    } finally {
      ws.cleanup();
    }
  });

  test('5: fails safely on authentication error without modifying state or leaking cookies', async () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'auth-test');
      const client = new MockSubstackClient();
      client.failAuth = new SubstackAuthError('HTTP 401 for Cookie: substack.sid=topsecret123', 401);
      const { logger } = makeCapturingLogger(['topsecret123']);

      await expect(
        runSubstackSync(baseOptions(ws), { client, logger, repoRoot: ws.root })
      ).rejects.toThrow(SubstackAuthError);
      expect(fs.existsSync(ws.statePath)).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  test('6: fails affected article on image upload error and does not create partial draft', async () => {
    const ws = makeTempWorkspace();
    try {
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      fs.writeFileSync(path.join(ws.root, 'public/images/chart.png'), pngBytes);
      writeArticle(ws.articlesDir, 'img-fail', {
        body: 'Opening text.\n\n![Chart](/images/chart.png)\n',
      });

      const client = new MockSubstackClient();
      client.failUpload = new Error('HTTP 500 image service unavailable');
      const { logger } = makeCapturingLogger();

      const summary = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
      });

      expect(summary.failed).toBe(1);
      expect(summary.created).toBe(0);
      expect(client.createdCalls).toHaveLength(0);
      expect(fs.existsSync(ws.statePath)).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  test('9: throws SyncStateError cleanly on malformed synchronization state file', async () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'valid-one');
      fs.mkdirSync(path.dirname(ws.statePath), { recursive: true });
      fs.writeFileSync(ws.statePath, '{ broken json', 'utf8');

      const client = new MockSubstackClient();
      const { logger } = makeCapturingLogger();

      await expect(
        runSubstackSync(baseOptions(ws), { client, logger, repoRoot: ws.root })
      ).rejects.toThrow(SyncStateError);
      expect(client.createdCalls).toHaveLength(0);
    } finally {
      ws.cleanup();
    }
  });

  test('10: handles multiple articles in one push with partial failure isolation', async () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'good-essay');
      fs.writeFileSync(
        path.join(ws.articlesDir, 'broken-essay.mdx'),
        '---\ntitle: ""\ndate: "invalid"\n---\nshort',
        'utf8'
      );

      const client = new MockSubstackClient();
      const { logger } = makeCapturingLogger();
      const summary = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
        commitSha: 'multi-1',
      });

      expect(summary.discovered).toBe(2);
      expect(summary.created).toBe(1);
      expect(summary.failed).toBe(1);

      const state = loadSyncState(ws.statePath);
      expect(state.articles['good-essay']).toBeDefined();
      expect(state.articles['broken-essay']).toBeUndefined();
    } finally {
      ws.cleanup();
    }
  });

  test('11 & 12: handles renamed articles (preserving draft ID) and deleted articles (preserving Substack draft)', async () => {
    const ws = makeTempWorkspace();
    try {
      const renamedPath = writeArticle(ws.articlesDir, 'new-slug');
      saveSyncStateAtomic(ws.statePath, {
        version: 1,
        articles: {
          'old-slug': {
            draftId: '701',
            lastSyncedCommit: 'c0',
            lastSyncedAt: '2026-12-01T00:00:00.000Z',
            contentHash: 'h0',
            status: 'draft',
          },
          'deleted-slug': {
            draftId: '702',
            lastSyncedCommit: 'c0',
            lastSyncedAt: '2026-12-01T00:00:00.000Z',
            contentHash: 'h1',
            status: 'draft',
          },
        },
      });

      const client = new MockSubstackClient();
      client.posts.set('701', {
        id: '701',
        title: 'Old Title',
        isPublished: false,
        postDate: null,
      });
      client.posts.set('702', {
        id: '702',
        title: 'Deleted From Git',
        isPublished: false,
        postDate: null,
      });

      const { logger } = makeCapturingLogger();
      const summary = await runSubstackSync(baseOptions(ws), {
        client,
        logger,
        repoRoot: ws.root,
        commitSha: 'c2',
        discoveredOverride: [
          {
            slug: 'new-slug',
            filePath: renamedPath,
            kind: 'renamed',
            previousSlug: 'old-slug',
          },
          {
            slug: 'deleted-slug',
            filePath: path.join(ws.articlesDir, 'deleted-slug.mdx'),
            kind: 'deleted',
          },
        ],
      });

      expect(summary.updated).toBe(1);
      expect(summary.manualReview).toBe(1);
      expect(summary.created).toBe(0);
      expect(client.updatedCalls[0].draftId).toBe('701');
      expect(client.updatedCalls[0].input.canonicalUrl).toBe(
        'https://fromthecabinet.com/writing/new-slug/'
      );

      // State migrated old-slug -> new-slug and preserved deleted-slug untouched
      const state = loadSyncState(ws.statePath);
      expect(state.articles['old-slug']).toBeUndefined();
      expect(state.articles['new-slug'].draftId).toBe('701');
      expect(state.articles['deleted-slug'].draftId).toBe('702');
      // Remote post 702 was never deleted
      expect(client.posts.has('702')).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  test('dry-run and validate-only modes never call mutating Substack APIs or write state', async () => {
    const ws = makeTempWorkspace();
    try {
      writeArticle(ws.articlesDir, 'dry-essay');
      const client = new MockSubstackClient();
      const { logger } = makeCapturingLogger();

      const drySummary = await runSubstackSync(baseOptions(ws, { dryRun: true, verbose: true }), {
        client,
        logger,
        repoRoot: ws.root,
      });
      expect(drySummary.dryRun).toBe(1);
      expect(client.createdCalls).toHaveLength(0);
      expect(fs.existsSync(ws.statePath)).toBe(false);

      const valSummary = await runSubstackSync(baseOptions(ws, { validateOnly: true }), {
        client,
        logger,
        repoRoot: ws.root,
      });
      expect(valSummary.validated).toBe(1);
      expect(client.createdCalls).toHaveLength(0);
    } finally {
      ws.cleanup();
    }
  });
});

describe('SubstackHttpClient HTTP adapter safeguards', () => {
  test('7: retries transient 429 and 5xx on idempotent GET/PUT requests and enforces draft-only payload', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    let profileAttempts = 0;
    let putAttempts = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.endsWith('/user/profile/self')) {
        profileAttempts++;
        if (profileAttempts === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
        }
        return new Response(JSON.stringify({ id: 777 }), { status: 200 });
      }

      if (method === 'GET' && url.endsWith('/drafts/888')) {
        return new Response(
          JSON.stringify({ id: 888, draft_title: 'Old', is_published: false, post_date: null }),
          { status: 200 }
        );
      }

      if (method === 'PUT' && url.endsWith('/drafts/888')) {
        putAttempts++;
        if (putAttempts === 1) {
          return new Response('temporary 503', { status: 503 });
        }
        return new Response(
          JSON.stringify({ id: 888, draft_title: 'Updated', is_published: false, post_date: null }),
          { status: 200 }
        );
      }

      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const { logger } = makeCapturingLogger(['secret-cookie']);
    const client = new SubstackHttpClient({
      auth: {
        publicationUrl: 'https://jakubpacocha.substack.com',
        sessionCookie: 'substack.sid=secret-cookie',
      },
      logger,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });

    const updated = await client.updateDraft('888', {
      title: 'Updated',
      subtitle: 'Sub',
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] },
      canonicalUrl: 'https://fromthecabinet.com/writing/test/',
    });

    expect(updated.id).toBe('888');
    expect(profileAttempts).toBe(2);
    expect(putAttempts).toBe(2);

    const putCall = calls.find((c) => c.method === 'PUT');
    expect(putCall?.body).toBeDefined();
    const sentPayload = JSON.parse(putCall!.body!);
    expect(sentPayload.draft_bylines).toEqual([{ id: 777, is_guest: false }]);
    expect(sentPayload.is_published).toBeUndefined();
    expect(sentPayload.send_email).toBeUndefined();
    expect(sentPayload.post_date).toBeUndefined();
  });

  test('8: avoids duplicate drafts after ambiguous POST timeout by reconciling via listDrafts', async () => {
    let postCalls = 0;
    let putCalls = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/user/profile/self')) {
        return new Response(JSON.stringify({ id: 777 }), { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/api/v1/drafts')) {
        postCalls++;
        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      if (method === 'GET' && url.includes('/api/v1/drafts?filter=draft')) {
        return new Response(
          JSON.stringify([
            {
              id: 9999,
              draft_title: 'Timeout Essay',
              is_published: false,
              post_date: null,
            },
          ]),
          { status: 200 }
        );
      }
      if (method === 'GET' && url.endsWith('/api/v1/drafts/9999')) {
        return new Response(
          JSON.stringify({
            id: 9999,
            draft_title: 'Timeout Essay',
            is_published: false,
            post_date: null,
          }),
          { status: 200 }
        );
      }
      if (method === 'PUT' && url.endsWith('/api/v1/drafts/9999')) {
        putCalls++;
        return new Response(
          JSON.stringify({
            id: 9999,
            draft_title: 'Timeout Essay',
            is_published: false,
            post_date: null,
          }),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const { logger } = makeCapturingLogger();
    const client = new SubstackHttpClient({
      auth: {
        publicationUrl: 'https://jakubpacocha.substack.com',
        sessionCookie: 'substack.sid=abc123456',
      },
      logger,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });

    const reconciled = await client.createDraft({
      title: 'Timeout Essay',
      subtitle: 'Sub',
      body: { type: 'doc', content: [] },
      canonicalUrl: 'https://fromthecabinet.com/writing/timeout-essay/',
    });

    // POST was attempted ONLY ONCE (never blindly retried); reconciled draft was updated cleanly via PUT
    expect(postCalls).toBe(1);
    expect(putCalls).toBe(1);
    expect(reconciled.id).toBe('9999');
  });

  test('detects HTTP 403 Cloudflare challenges and refuses to update remotely published posts', async () => {
    const cfFetch = (async () =>
      new Response('<html><title>Just a moment...</title>Cloudflare</html>', {
        status: 403,
      })) as typeof fetch;

    const { logger } = makeCapturingLogger();
    const cfClient = new SubstackHttpClient({
      auth: {
        publicationUrl: 'https://jakubpacocha.substack.com',
        sessionCookie: 'substack.sid=abc123456',
      },
      logger,
      fetchImpl: cfFetch,
      sleepImpl: async () => {},
    });

    await expect(cfClient.verifyAuth()).rejects.toThrow(/Cloudflare/);

    const pubFetch = (async () =>
      new Response(
        JSON.stringify({
          id: 555,
          draft_title: 'Published Post',
          is_published: true,
          post_date: '2026-05-06T00:00:00.000Z',
        }),
        { status: 200 }
      )) as typeof fetch;

    const pubClient = new SubstackHttpClient({
      auth: {
        publicationUrl: 'https://jakubpacocha.substack.com',
        sessionCookie: 'substack.sid=abc123456',
      },
      logger,
      fetchImpl: pubFetch,
      sleepImpl: async () => {},
    });

    await expect(
      pubClient.updateDraft('555', {
        title: 'Overwrite attempt',
        subtitle: '',
        body: { type: 'doc', content: [] },
        canonicalUrl: 'https://fromthecabinet.com/writing/published/',
      })
    ).rejects.toThrow(PublishedPostProtectionError);
  });
});
