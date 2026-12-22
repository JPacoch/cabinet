import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT_STATE_VERSION,
  createEmptySyncState,
  loadSyncState,
  migrateAndValidateSyncState,
  resolveRenamedSlugInState,
  saveSyncStateAtomic,
  SyncStateError,
} from '../sync-state';

describe('sync-state', () => {
  test('returns empty v1 state when file does not exist', () => {
    const missing = path.join(os.tmpdir(), `nonexistent-substack-state-${Date.now()}.json`);
    expect(loadSyncState(missing)).toEqual({
      version: CURRENT_STATE_VERSION,
      articles: {},
    });
  });

  test('migrates legacy unversioned state files into version 1', () => {
    const legacy = {
      articles: {
        'sample-essay': {
          draftId: '999',
          lastSyncedCommit: 'abc123',
          lastSyncedAt: '2026-12-01T00:00:00.000Z',
          contentHash: 'deadbeef',
          status: 'draft',
        },
      },
    };
    const migrated = migrateAndValidateSyncState(legacy);
    expect(migrated.version).toBe(1);
    expect(migrated.articles['sample-essay'].draftId).toBe('999');
  });

  test('rejects malformed state files, invalid JSON, bad statuses, and unknown versions', () => {
    expect(() => migrateAndValidateSyncState(null)).toThrow(SyncStateError);
    expect(() => migrateAndValidateSyncState({ version: 99, articles: {} })).toThrow(SyncStateError);
    expect(() =>
      migrateAndValidateSyncState({
        version: 1,
        articles: {
          bad: {
            draftId: '',
            lastSyncedCommit: 'a',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
            contentHash: 'h',
            status: 'draft',
          },
        },
      })
    ).toThrow(SyncStateError);
    expect(() =>
      migrateAndValidateSyncState({
        version: 1,
        articles: {
          bad: {
            draftId: '1',
            lastSyncedCommit: 'a',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
            contentHash: 'h',
            status: 'scheduled',
          },
        },
      })
    ).toThrow(SyncStateError);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-state-bad-'));
    try {
      const badJsonPath = path.join(tmpDir, 'state.json');
      fs.writeFileSync(badJsonPath, '{ invalid json', 'utf8');
      expect(() => loadSyncState(badJsonPath)).toThrow(SyncStateError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('saves atomically with deterministic sorted keys', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-state-save-'));
    try {
      const statePath = path.join(tmpDir, 'substack-sync.json');
      const state = createEmptySyncState();
      state.articles['z-essay'] = {
        draftId: '2',
        lastSyncedCommit: 'c2',
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        contentHash: 'h2',
        status: 'draft',
      };
      state.articles['a-essay'] = {
        draftId: '1',
        lastSyncedCommit: 'c1',
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        contentHash: 'h1',
        status: 'published',
      };

      saveSyncStateAtomic(statePath, state);
      const raw = fs.readFileSync(statePath, 'utf8');
      expect(raw.indexOf('"a-essay"')).toBeLessThan(raw.indexOf('"z-essay"'));
      expect(loadSyncState(statePath).articles['a-essay'].status).toBe('published');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('resolves renamed slugs safely and flags ambiguous or published renames', () => {
    const state = createEmptySyncState();
    state.articles['old-draft'] = {
      draftId: '100',
      lastSyncedCommit: 'c1',
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      contentHash: 'h1',
      status: 'draft',
    };
    state.articles['published-slug'] = {
      draftId: '200',
      lastSyncedCommit: 'c1',
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      contentHash: 'h2',
      status: 'published',
    };
    state.articles['target-existing'] = {
      draftId: '300',
      lastSyncedCommit: 'c1',
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      contentHash: 'h3',
      status: 'draft',
    };

    expect(resolveRenamedSlugInState(state, 'old-draft', 'new-draft')).toEqual({
      kind: 'migrated',
      entry: state.articles['old-draft'],
    });
    expect(resolveRenamedSlugInState(state, 'untracked', 'new-slug')).toEqual({
      kind: 'unchanged',
    });
    expect(resolveRenamedSlugInState(state, 'published-slug', 'renamed-published').kind).toBe(
      'ambiguous'
    );
    expect(resolveRenamedSlugInState(state, 'old-draft', 'target-existing').kind).toBe(
      'ambiguous'
    );
  });
});
