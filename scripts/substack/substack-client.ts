import type { SubstackAuthConfig } from './config';
import type { Logger } from './logger';
import type {
  CreateDraftInput,
  SubstackClient,
  SubstackDraft,
  SubstackPost,
  UpdateDraftInput,
  UploadedImage,
  UploadImageInput,
} from './types/substack';

const SUBSTACK_GLOBAL_API = 'https://substack.com/api/v1';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2;
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class SubstackAuthError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SubstackAuthError';
    this.status = status;
  }
}

export class SubstackRateLimitError extends Error {
  readonly retryAfterMs?: number;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'SubstackRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class SubstackNetworkError extends Error {
  readonly isTimeout: boolean;
  constructor(message: string, isTimeout = false) {
    super(message);
    this.name = 'SubstackNetworkError';
    this.isTimeout = isTimeout;
  }
}

export class SubstackApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(`Substack API error (HTTP ${status}): ${message}`);
    this.name = 'SubstackApiError';
    this.status = status;
  }
}

export class PublishedPostProtectionError extends Error {
  readonly postId: string;
  constructor(postId: string, message?: string) {
    super(
      message ??
        `Refusing to modify Substack post "${postId}" because it is already published or cannot be verified as an unpublished draft.`
    );
    this.name = 'PublishedPostProtectionError';
    this.postId = postId;
  }
}

export interface SubstackHttpClientOptions {
  auth: SubstackAuthConfig;
  logger: Logger;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface RawSubstackDraftResponse {
  id?: string | number;
  draft_title?: string | null;
  title?: string | null;
  draft_subtitle?: string | null;
  subtitle?: string | null;
  slug?: string | null;
  is_published?: boolean;
  post_date?: string | null;
  draft_updated_at?: string | null;
  canonical_url?: string | null;
}

function parseDraftRecord(raw: unknown): SubstackDraft {
  if (!raw || typeof raw !== 'object') {
    throw new SubstackApiError(502, 'Unexpected non-object Substack draft response.');
  }
  const obj = raw as RawSubstackDraftResponse;
  if (obj.id === undefined || obj.id === null || String(obj.id).trim() === '') {
    throw new SubstackApiError(502, 'Substack draft response missing required "id" field.');
  }

  const isPublished = obj.is_published === true || Boolean(obj.post_date);

  return {
    id: String(obj.id),
    title: String(obj.draft_title ?? obj.title ?? ''),
    subtitle: obj.draft_subtitle ?? obj.subtitle ?? undefined,
    slug: obj.slug ?? undefined,
    isPublished,
    postDate: obj.post_date ?? null,
    draftUpdatedAt: obj.draft_updated_at ?? null,
    url: obj.canonical_url ?? undefined,
  };
}

function assertDraftIsUnpublished(draft: SubstackDraft, context: string): void {
  if (draft.isPublished || draft.postDate) {
    throw new PublishedPostProtectionError(
      draft.id,
      `Safety safeguard triggered during ${context}: Substack post "${draft.id}" is marked published (isPublished=${draft.isPublished}, postDate=${draft.postDate ?? 'null'}).`
    );
  }
}

function isCloudflareChallenge(status: number, body: string): boolean {
  return (
    status === 403 &&
    (/cloudflare|cf-challenge|just a moment|attention required/i.test(body))
  );
}

/**
 * Isolated Substack HTTP adapter exposing ONLY draft-safe operations.
 * Intentionally contains NO publish, prepublish, schedule, or email-sending endpoints.
 */
export class SubstackHttpClient implements SubstackClient {
  private readonly publicationApiBase: string;
  private readonly cookieHeader: string;
  private readonly logger: Logger;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private cachedUserId: number | null = null;

  constructor(options: SubstackHttpClientOptions) {
    this.publicationApiBase = `${options.auth.publicationUrl.replace(/\/$/, '')}/api/v1`;
    this.cookieHeader = options.auth.sessionCookie;
    this.logger = options.logger;
    this.logger.addSecret(options.auth.sessionCookie);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl =
      options.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async requestJson<T>(
    url: string,
    init: {
      method: 'GET' | 'POST' | 'PUT';
      body?: string;
      contentType?: string;
      idempotent: boolean;
    }
  ): Promise<T> {
    const attempts = init.idempotent ? MAX_RETRIES + 1 : 1;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const headers: Record<string, string> = {
        Cookie: this.cookieHeader,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Origin: this.publicationApiBase.replace(/\/api\/v1$/, ''),
        Referer: `${this.publicationApiBase.replace(/\/api\/v1$/, '')}/publish/posts`,
      };
      if (init.contentType) {
        headers['Content-Type'] = init.contentType;
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: init.method,
          headers,
          body: init.body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const isTimeout =
          err instanceof Error &&
          (err.name === 'TimeoutError' ||
            err.name === 'AbortError' ||
            /timeout|aborted/i.test(err.message));
        const safeMsg = this.logger.redact(err instanceof Error ? err.message : String(err));

        if (init.idempotent && attempt < attempts) {
          const backoffMs = 600 * attempt;
          this.logger.warn(
            `Transient network error on ${init.method} ${url} (attempt ${attempt}/${attempts}): ${safeMsg}. Retrying in ${backoffMs}ms...`
          );
          await this.sleepImpl(backoffMs);
          continue;
        }
        throw new SubstackNetworkError(
          `Network error during ${init.method} ${url}: ${safeMsg}`,
          isTimeout
        );
      }

      const rawText = await response.text();
      const safePreview = this.logger.redact(rawText.slice(0, 240));

      if (response.status === 401) {
        throw new SubstackAuthError(
          'Substack authentication failed (HTTP 401). Your SUBSTACK_SESSION_COOKIE may be invalid or expired; refresh it from your browser session.',
          401
        );
      }

      if (response.status === 403) {
        if (isCloudflareChallenge(403, rawText)) {
          throw new SubstackAuthError(
            'Substack rejected the request with a Cloudflare challenge (HTTP 403). Verify your session cookie or retry from an allowed network.',
            403
          );
        }
        throw new SubstackAuthError(
          `Substack denied access (HTTP 403). Check SUBSTACK_SESSION_COOKIE and publication permissions. Details: ${safePreview}`,
          403
        );
      }

      if (response.status === 429) {
        const retryHeader = response.headers.get('retry-after');
        const retryAfterMs = retryHeader ? Math.max(1000, Number(retryHeader) * 1000 || 2000) : 2000 * attempt;
        if (init.idempotent && attempt < attempts) {
          this.logger.warn(
            `Rate limited by Substack (HTTP 429) on ${init.method} ${url}. Waiting ${retryAfterMs}ms...`
          );
          await this.sleepImpl(Math.min(retryAfterMs, 10_000));
          continue;
        }
        throw new SubstackRateLimitError(
          `Substack rate limit exceeded (HTTP 429) on ${init.method} ${url}.`,
          retryAfterMs
        );
      }

      if (response.status >= 500) {
        if (init.idempotent && attempt < attempts) {
          const backoffMs = 800 * attempt;
          this.logger.warn(
            `Substack server error (HTTP ${response.status}) on ${init.method} ${url}. Retrying in ${backoffMs}ms...`
          );
          await this.sleepImpl(backoffMs);
          continue;
        }
        throw new SubstackApiError(response.status, safePreview || 'Server error');
      }

      if (response.status === 404) {
        throw new SubstackApiError(404, safePreview || 'Resource not found');
      }

      if (!response.ok) {
        throw new SubstackApiError(response.status, safePreview || 'Request failed');
      }

      try {
        return JSON.parse(rawText) as T;
      } catch {
        throw new SubstackApiError(502, `Invalid JSON response from Substack: ${safePreview}`);
      }
    }

    throw new SubstackNetworkError(`Exhausted retries for ${init.method} ${url}`);
  }

  async verifyAuth(): Promise<{ userId: number }> {
    if (this.cachedUserId !== null) {
      return { userId: this.cachedUserId };
    }

    const profile = await this.requestJson<{ id?: number | string }>(`${SUBSTACK_GLOBAL_API}/user/profile/self`, {
      method: 'GET',
      idempotent: true,
    });

    const userId = Number(profile?.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new SubstackAuthError(
        'Authenticated Substack profile response did not contain a valid numeric user ID.'
      );
    }

    this.cachedUserId = userId;
    return { userId };
  }

  async listDrafts(limit = 50): Promise<SubstackDraft[]> {
    const raw = await this.requestJson<unknown>(
      `${this.publicationApiBase}/drafts?filter=draft&limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        idempotent: true,
      }
    );

    const rows = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { posts?: unknown[] }).posts)
        ? (raw as { posts: unknown[] }).posts
        : [];

    return rows.map((r) => parseDraftRecord(r));
  }

  async getPost(postId: string): Promise<SubstackPost | null> {
    try {
      const raw = await this.requestJson<unknown>(
        `${this.publicationApiBase}/drafts/${encodeURIComponent(postId)}`,
        {
          method: 'GET',
          idempotent: true,
        }
      );
      const parsed = parseDraftRecord(raw);
      return {
        id: parsed.id,
        title: parsed.title,
        subtitle: parsed.subtitle,
        slug: parsed.slug,
        isPublished: parsed.isPublished,
        postDate: parsed.postDate,
        url: parsed.url,
      };
    } catch (err) {
      if (err instanceof SubstackApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  private buildDraftPayload(
    input: CreateDraftInput | UpdateDraftInput,
    userId: number
  ): Record<string, unknown> {
    // Strictly draft-only payload: NEVER includes publish, is_published: true, post_date, or send_email flags.
    return {
      draft_title: input.title,
      draft_subtitle: input.subtitle,
      draft_body: JSON.stringify(input.body),
      draft_bylines: [{ id: userId, is_guest: false }],
      audience: 'audience' in input && input.audience ? input.audience : 'everyone',
      write_comment_permissions:
        'writeCommentPermissions' in input && input.writeCommentPermissions
          ? input.writeCommentPermissions
          : 'everyone',
      draft_section_id: null,
      section_chosen: true,
      type: 'newsletter',
      canonical_url: input.canonicalUrl,
    };
  }

  async createDraft(input: CreateDraftInput): Promise<SubstackDraft> {
    const { userId } = await this.verifyAuth();
    const payload = this.buildDraftPayload(input, userId);

    try {
      // Non-idempotent: idempotent=false prevents blind duplicate retries!
      const raw = await this.requestJson<unknown>(`${this.publicationApiBase}/drafts`, {
        method: 'POST',
        contentType: 'application/json',
        body: JSON.stringify(payload),
        idempotent: false,
      });
      const draft = parseDraftRecord(raw);
      assertDraftIsUnpublished(draft, 'createDraft');
      return draft;
    } catch (err) {
      // Ambiguous timeout reconciliation: check whether Substack actually created the draft
      if (err instanceof SubstackNetworkError && err.isTimeout) {
        this.logger.warn(
          `POST /api/v1/drafts timed out for "${input.title}". Reconciling existing drafts to prevent duplicates...`
        );
        try {
          const drafts = await this.listDrafts(25);
          const match = drafts.find(
            (d) =>
              !d.isPublished &&
              d.title.trim().toLowerCase() === input.title.trim().toLowerCase()
          );
          if (match) {
            this.logger.warn(
              `Reconciled draft "${match.id}" created before timeout; updating it safely instead of duplicating.`
            );
            return await this.updateDraft(match.id, input);
          }
        } catch (reconcileErr) {
          const msg = this.logger.redact(
            reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)
          );
          this.logger.error(`Timeout reconciliation failed: ${msg}`);
        }
      }
      throw err;
    }
  }

  async updateDraft(draftId: string, input: UpdateDraftInput): Promise<SubstackDraft> {
    // Explicit pre-update safeguard: confirm remote target exists and is still an unpublished draft
    const existing = await this.getPost(draftId);
    if (!existing) {
      throw new SubstackApiError(404, `Mapped Substack draft "${draftId}" no longer exists.`);
    }
    if (existing.isPublished || existing.postDate) {
      throw new PublishedPostProtectionError(draftId);
    }

    const { userId } = await this.verifyAuth();
    const payload = this.buildDraftPayload(input, userId);

    const raw = await this.requestJson<unknown>(
      `${this.publicationApiBase}/drafts/${encodeURIComponent(draftId)}`,
      {
        method: 'PUT',
        contentType: 'application/json',
        body: JSON.stringify(payload),
        idempotent: true,
      }
    );

    const updated = parseDraftRecord(raw);
    assertDraftIsUnpublished(updated, 'updateDraft');
    return updated;
  }

  async uploadImage(input: UploadImageInput): Promise<UploadedImage> {
    const b64 = Buffer.from(input.data).toString('base64');
    const dataUri = `data:${input.mimeType};base64,${b64}`;
    const formBody = new URLSearchParams({ image: dataUri }).toString();

    const raw = await this.requestJson<{
      url?: string;
      imageWidth?: number;
      imageHeight?: number;
      bytes?: number;
      contentType?: string;
    }>(`${this.publicationApiBase}/image`, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: formBody,
      idempotent: true,
    });

    if (!raw?.url || typeof raw.url !== 'string') {
      throw new SubstackApiError(502, 'Substack image upload response did not include an image URL.');
    }

    return {
      url: raw.url,
      width: typeof raw.imageWidth === 'number' ? raw.imageWidth : undefined,
      height: typeof raw.imageHeight === 'number' ? raw.imageHeight : undefined,
      bytes: typeof raw.bytes === 'number' ? raw.bytes : input.data.byteLength,
      contentType: raw.contentType ?? input.mimeType,
    };
  }
}
