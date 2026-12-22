import fs from 'node:fs';
import path from 'node:path';
import type { SyncArticleState, SyncStateFile, SyncStatus } from './types/sync';

export const CURRENT_STATE_VERSION = 1 as const;

export class SyncStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncStateError';
  }
}

export function createEmptySyncState(): SyncStateFile {
  return {
    version: CURRENT_STATE_VERSION,
    articles: {},
  };
}

function isValidStatus(value: unknown): value is SyncStatus {
  return value === 'draft' || value === 'published';
}

function validateArticleState(slug: string, raw: unknown): SyncArticleState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SyncStateError(`Malformed state entry for slug "${slug}": expected an object.`);
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.draftId !== 'string' || !obj.draftId.trim()) {
    throw new SyncStateError(`Malformed state entry for "${slug}": missing non-empty string "draftId".`);
  }
  if (typeof obj.lastSyncedCommit !== 'string') {
    throw new SyncStateError(`Malformed state entry for "${slug}": missing string "lastSyncedCommit".`);
  }
  if (typeof obj.lastSyncedAt !== 'string' || !obj.lastSyncedAt.trim()) {
    throw new SyncStateError(`Malformed state entry for "${slug}": missing string "lastSyncedAt".`);
  }
  if (typeof obj.contentHash !== 'string') {
    throw new SyncStateError(`Malformed state entry for "${slug}": missing string "contentHash".`);
  }
  if (!isValidStatus(obj.status)) {
    throw new SyncStateError(
      `Malformed state entry for "${slug}": invalid status "${String(obj.status)}". Expected "draft" or "published".`
    );
  }

  return {
    draftId: obj.draftId.trim(),
    lastSyncedCommit: obj.lastSyncedCommit,
    lastSyncedAt: obj.lastSyncedAt,
    contentHash: obj.contentHash,
    status: obj.status,
    ...(typeof obj.substackUrl === 'string' && obj.substackUrl.trim()
      ? { substackUrl: obj.substackUrl.trim() }
      : {}),
    ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
  };
}

/**
 * Validates and migrates a parsed JSON object into the current SyncStateFile schema.
 * Supports migrating legacy unversioned maps ({ articles: { ... } }) into version 1.
 */
export function migrateAndValidateSyncState(raw: unknown): SyncStateFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SyncStateError('Sync state file must contain a top-level JSON object.');
  }

  const obj = raw as Record<string, unknown>;
  const version = obj.version;

  // Support migrating legacy unversioned state files (version omitted / 0)
  if (version !== undefined && version !== 0 && version !== CURRENT_STATE_VERSION) {
    throw new SyncStateError(
      `Unsupported sync state version "${String(version)}". Supported versions: 1 (and legacy unversioned).`
    );
  }

  if (!obj.articles || typeof obj.articles !== 'object' || Array.isArray(obj.articles)) {
    throw new SyncStateError('Sync state file must contain an "articles" object map.');
  }

  const articles: Record<string, SyncArticleState> = {};
  for (const [slug, entry] of Object.entries(obj.articles as Record<string, unknown>)) {
    if (!slug.trim()) {
      throw new SyncStateError('Sync state contains an empty article slug key.');
    }
    articles[slug] = validateArticleState(slug, entry);
  }

  return {
    version: CURRENT_STATE_VERSION,
    articles,
  };
}

export function loadSyncState(statePath: string): SyncStateFile {
  const absPath = path.resolve(statePath);
  if (!fs.existsSync(absPath)) {
    return createEmptySyncState();
  }

  const text = fs.readFileSync(absPath, 'utf8').trim();
  if (!text) {
    throw new SyncStateError(`Sync state file "${absPath}" is empty.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new SyncStateError(
      `Sync state file "${absPath}" contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return migrateAndValidateSyncState(parsed);
}

/**
 * Writes synchronization state atomically (write temp file + rename) with deterministic key sorting.
 */
export function saveSyncStateAtomic(statePath: string, state: SyncStateFile): void {
  const validated = migrateAndValidateSyncState(state);
  const sortedArticles: Record<string, SyncArticleState> = {};
  for (const key of Object.keys(validated.articles).sort()) {
    sortedArticles[key] = validated.articles[key];
  }

  const normalized: SyncStateFile = {
    version: CURRENT_STATE_VERSION,
    articles: sortedArticles,
  };

  const absPath = path.resolve(statePath);
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = path.join(dir, `.${path.basename(absPath)}.tmp-${process.pid}-${Date.now()}`);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export type RenameResolution =
  | { kind: 'migrated'; entry: SyncArticleState }
  | { kind: 'unchanged' }
  | { kind: 'ambiguous'; reason: string };

/**
 * Resolves a renamed article slug in synchronization state without duplicating drafts.
 */
export function resolveRenamedSlugInState(
  state: SyncStateFile,
  previousSlug: string,
  newSlug: string
): RenameResolution {
  const prevEntry = state.articles[previousSlug];
  const nextEntry = state.articles[newSlug];

  if (!prevEntry) {
    return { kind: 'unchanged' };
  }

  if (nextEntry && nextEntry.draftId !== prevEntry.draftId) {
    return {
      kind: 'ambiguous',
      reason: `Cannot auto-migrate rename "${previousSlug}" -> "${newSlug}": both slugs exist in state with different Substack IDs (${prevEntry.draftId} vs ${nextEntry.draftId}).`,
    };
  }

  if (prevEntry.status === 'published') {
    return {
      kind: 'ambiguous',
      reason: `Article "${previousSlug}" was renamed to "${newSlug}", but its mapped Substack post (${prevEntry.draftId}) is already published. Manual review required.`,
    };
  }

  return { kind: 'migrated', entry: prevEntry };
}
