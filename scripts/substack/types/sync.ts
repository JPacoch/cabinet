export type SyncStatus = 'draft' | 'published';

export interface SyncArticleState {
  draftId: string;
  lastSyncedCommit: string;
  lastSyncedAt: string;
  contentHash: string;
  status: SyncStatus;
  substackUrl?: string;
  title?: string;
}

export interface SyncStateFile {
  version: 1;
  articles: Record<string, SyncArticleState>;
}

export type ArticleChangeKind = 'added' | 'modified' | 'renamed' | 'deleted';

export interface DiscoveredArticle {
  slug: string;
  filePath: string;
  kind: ArticleChangeKind;
  previousSlug?: string;
  previousPath?: string;
}

export type ArticleSyncOutcome =
  | 'created'
  | 'updated'
  | 'skipped'
  | 'manual_review'
  | 'failed'
  | 'validated'
  | 'dry_run';

export interface ArticleSyncResult {
  slug: string;
  outcome: ArticleSyncOutcome;
  draftId?: string;
  message: string;
  warnings: string[];
}

export interface SyncSummary {
  discovered: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  manualReview: number;
  validated: number;
  dryRun: number;
  results: ArticleSyncResult[];
}

export interface CliOptions {
  dryRun: boolean;
  validateOnly: boolean;
  all: boolean;
  slugs: string[];
  base?: string;
  head?: string;
  verbose: boolean;
  statePath: string;
  articlesDir: string;
}
