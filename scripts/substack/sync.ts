import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SITE_ORIGIN,
  loadSubstackAuthConfig,
  parseCliArgs,
} from './config';
import { convertArticleToSubstack } from './convert-mdx';
import { discoverArticles, getHeadCommitSha } from './discover-articles';
import { createLogger, type Logger } from './logger';
import { parseArticleFile } from './parse-article';
import {
  PublishedPostProtectionError,
  SubstackAuthError,
  SubstackHttpClient,
} from './substack-client';
import {
  loadSyncState,
  resolveRenamedSlugInState,
  saveSyncStateAtomic,
} from './sync-state';
import type { SubstackClient } from './types/substack';
import type {
  ArticleSyncResult,
  CliOptions,
  DiscoveredArticle,
  SyncSummary,
} from './types/sync';
import { createImageAssetResolver } from './upload-images';

export interface SyncDependencies {
  client?: SubstackClient;
  logger?: Logger;
  repoRoot?: string;
  siteOrigin?: string;
  commitSha?: string;
  now?: () => Date;
  discoveredOverride?: DiscoveredArticle[];
}

function emitGitHubAnnotation(kind: 'error' | 'warning', title: string, message: string): void {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const safe = message.replace(/\r?\n/g, ' ');
  console.log(`::${kind} title=${title}::${safe}`);
}

export function formatJobSummaryMarkdown(summary: SyncSummary, modeLabel: string): string {
  const lines: string[] = [
    `## Substack Draft Sync (${modeLabel})`,
    '',
    '| Metric | Count |',
    '|---|---:|',
    `| Discovered | ${summary.discovered} |`,
    `| Created | ${summary.created} |`,
    `| Updated | ${summary.updated} |`,
    `| Skipped | ${summary.skipped} |`,
    `| Manual review | ${summary.manualReview} |`,
    `| Failed | ${summary.failed} |`,
  ];

  if (summary.dryRun > 0) {
    lines.push(`| Dry-run previewed | ${summary.dryRun} |`);
  }
  if (summary.validated > 0) {
    lines.push(`| Validated | ${summary.validated} |`);
  }

  if (summary.results.length > 0) {
    lines.push('', '### Article Details', '', '| Slug | Outcome | Draft ID | Details |', '|---|---|---|---|');
    for (const r of summary.results) {
      const draftCol = r.draftId ? `\`${r.draftId}\`` : '—';
      const detail = r.message.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(`| \`${r.slug}\` | \`${r.outcome}\` | ${draftCol} | ${detail} |`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function runSubstackSync(
  options: CliOptions,
  deps: SyncDependencies = {}
): Promise<SyncSummary> {
  const repoRoot = path.resolve(deps.repoRoot ?? process.cwd());
  const siteOrigin = deps.siteOrigin ?? process.env.SITE_ORIGIN ?? DEFAULT_SITE_ORIGIN;
  const now = deps.now ?? (() => new Date());
  const logger =
    deps.logger ??
    createLogger({
      verbose: options.verbose,
      secrets: [process.env.SUBSTACK_SESSION_COOKIE],
    });

  const discovered = deps.discoveredOverride ?? discoverArticles(options, repoRoot);
  logger.info(`Discovered ${discovered.length} article(s).`);

  const summary: SyncSummary = {
    discovered: discovered.length,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    manualReview: 0,
    validated: 0,
    dryRun: 0,
    results: [],
  };

  if (discovered.length === 0) {
    logger.info('No changed articles to process.');
    return summary;
  }

  const state = loadSyncState(options.statePath);
  let stateDirty = false;
  const commitSha = deps.commitSha ?? getHeadCommitSha(repoRoot);

  // Initialize live Substack client ONLY when actually syncing (never for --dry-run or --validate-only)
  let client: SubstackClient | undefined = deps.client;
  const isMutatingRun = !options.dryRun && !options.validateOnly;

  if (isMutatingRun && !client) {
    const auth = loadSubstackAuthConfig(process.env);
    logger.addSecret(auth.sessionCookie);
    client = new SubstackHttpClient({ auth, logger });
  }

  // Fail fast if live authentication fails before mutating anything
  if (isMutatingRun && client) {
    await client.verifyAuth();
    logger.info('Substack session authentication verified.');
  }

  const imageResolver = createImageAssetResolver({
    repoRoot,
    client: isMutatingRun ? client : undefined,
    dryRun: !isMutatingRun,
    logger,
  });

  for (const item of discovered) {
    logger.info(`Processing: ${item.slug} (${item.kind})`);
    const warnings: string[] = [];

    // 1. Deleted files must NEVER delete or archive Substack drafts
    if (item.kind === 'deleted') {
      const existing = state.articles[item.slug];
      const msg = existing
        ? `Article deleted from Git, preserving Substack ${existing.status} (${existing.draftId}) for manual review.`
        : 'Article deleted from Git (not tracked in Substack sync state); skipped.';
      logger.warn(msg);
      emitGitHubAnnotation('warning', `Deleted article: ${item.slug}`, msg);
      if (existing) {
        summary.manualReview += 1;
        summary.results.push({
          slug: item.slug,
          outcome: 'manual_review',
          draftId: existing.draftId,
          message: msg,
          warnings: [msg],
        });
      } else {
        summary.skipped += 1;
        summary.results.push({
          slug: item.slug,
          outcome: 'skipped',
          message: msg,
          warnings: [msg],
        });
      }
      continue;
    }

    // 2. Renamed files: resolve state mapping safely without creating duplicates
    let migratedFromSlug: string | undefined;
    if (item.kind === 'renamed' && item.previousSlug) {
      const renameRes = resolveRenamedSlugInState(state, item.previousSlug, item.slug);
      if (renameRes.kind === 'ambiguous') {
        logger.warn(renameRes.reason);
        emitGitHubAnnotation('warning', `Ambiguous rename: ${item.slug}`, renameRes.reason);
        summary.manualReview += 1;
        summary.results.push({
          slug: item.slug,
          outcome: 'manual_review',
          draftId: state.articles[item.previousSlug]?.draftId,
          message: renameRes.reason,
          warnings: [renameRes.reason],
        });
        continue;
      }
      if (renameRes.kind === 'migrated') {
        migratedFromSlug = item.previousSlug;
        logger.info(
          `Detected rename "${item.previousSlug}" -> "${item.slug}"; preserving Substack draft ${renameRes.entry.draftId}.`
        );
      }
    }

    const existingState =
      state.articles[item.slug] ??
      (migratedFromSlug ? state.articles[migratedFromSlug] : undefined);

    // 3. Protect already-published posts immediately (except in --validate-only mode, which validates all articles)
    if (!options.validateOnly && existingState?.status === 'published') {
      const msg = `Mapped Substack post (${existingState.draftId}) is already published. Skipping modification; manual review required if you want to update it on Substack.`;
      logger.warn(msg);
      emitGitHubAnnotation('warning', `Published post protected: ${item.slug}`, msg);
      summary.manualReview += 1;
      summary.results.push({
        slug: item.slug,
        outcome: 'manual_review',
        draftId: existingState.draftId,
        message: msg,
        warnings: [msg],
      });
      continue;
    }

    // 4. Parse, validate, and convert MDX
    try {
      const parsed = parseArticleFile(item.filePath, siteOrigin);
      logger.info(`Validated frontmatter for "${parsed.slug}".`);

      const converted = await convertArticleToSubstack(parsed, imageResolver, logger);
      for (const w of converted.warnings) {
        warnings.push(`[${w.code}] ${w.message}`);
      }
      logger.info(
        `Converted "${parsed.slug}" (${converted.footnotesCount} footnote(s), ${converted.imagesResolved} image(s)).`
      );

      // Validate-only mode stops cleanly here
      if (options.validateOnly) {
        summary.validated += 1;
        summary.results.push({
          slug: parsed.slug,
          outcome: 'validated',
          draftId: existingState?.draftId,
          message: `Valid (${converted.footnotesCount} footnotes, ${converted.imagesResolved} images).`,
          warnings,
        });
        continue;
      }

      // Dry-run mode reports exact intended action and prints preview
      if (options.dryRun) {
        let plannedAction: string;
        if (!existingState) {
          plannedAction = 'Would create new Substack draft.';
        } else if (existingState.contentHash === converted.contentHash && !migratedFromSlug) {
          plannedAction = `Would skip unchanged draft (${existingState.draftId}).`;
        } else {
          plannedAction = `Would update existing Substack draft (${existingState.draftId}).`;
        }

        logger.info(`[DRY-RUN] ${plannedAction}`);
        if (options.verbose) {
          logger.debug(
            `[DRY-RUN PREVIEW: ${parsed.slug}]\nTitle: ${converted.title}\nSubtitle: ${converted.subtitle}\nCanonical: ${converted.canonicalUrl}\nHash: ${converted.contentHash.slice(0, 12)}\n---\n${converted.plainTextPreview.slice(0, 600)}`
          );
        }

        summary.dryRun += 1;
        summary.results.push({
          slug: parsed.slug,
          outcome: 'dry_run',
          draftId: existingState?.draftId,
          message: plannedAction,
          warnings,
        });
        continue;
      }

      // 5. Live Substack draft synchronization
      if (!client) {
        throw new Error('Substack client was not initialized.');
      }

      if (existingState) {
        const remote = await client.getPost(existingState.draftId);
        if (!remote) {
          const msg = `Mapped Substack draft (${existingState.draftId}) was not found remotely (HTTP 404). Manual review required rather than creating a duplicate.`;
          logger.warn(msg);
          emitGitHubAnnotation('warning', `Missing remote draft: ${parsed.slug}`, msg);
          summary.manualReview += 1;
          summary.results.push({
            slug: parsed.slug,
            outcome: 'manual_review',
            draftId: existingState.draftId,
            message: msg,
            warnings: [...warnings, msg],
          });
          continue;
        }

        if (remote.isPublished || remote.postDate) {
          // Record discovered published status in state so future runs also protect it immediately
          state.articles[parsed.slug] = {
            ...existingState,
            status: 'published',
            substackUrl: remote.url ?? existingState.substackUrl,
          };
          if (migratedFromSlug && migratedFromSlug !== parsed.slug) {
            delete state.articles[migratedFromSlug];
          }
          stateDirty = true;

          const msg = `Substack post (${existingState.draftId}) is already published remotely. Refusing to overwrite; manual review required.`;
          logger.warn(msg);
          emitGitHubAnnotation('warning', `Published post protected: ${parsed.slug}`, msg);
          summary.manualReview += 1;
          summary.results.push({
            slug: parsed.slug,
            outcome: 'manual_review',
            draftId: existingState.draftId,
            message: msg,
            warnings: [...warnings, msg],
          });
          continue;
        }

        if (existingState.contentHash === converted.contentHash && !migratedFromSlug) {
          logger.info(`Content unchanged for "${parsed.slug}" (draft ${existingState.draftId}); skipping.`);
          summary.skipped += 1;
          summary.results.push({
            slug: parsed.slug,
            outcome: 'skipped',
            draftId: existingState.draftId,
            message: 'Content hash unchanged.',
            warnings,
          });
          continue;
        }

        logger.info(`Updating existing Substack draft (${existingState.draftId}) for "${parsed.slug}"...`);
        const updated = await client.updateDraft(existingState.draftId, {
          title: converted.title,
          subtitle: converted.subtitle,
          body: converted.doc,
          canonicalUrl: converted.canonicalUrl,
          tags: converted.tags,
        });

        state.articles[parsed.slug] = {
          draftId: updated.id,
          lastSyncedCommit: commitSha,
          lastSyncedAt: now().toISOString(),
          contentHash: converted.contentHash,
          status: 'draft',
          title: converted.title,
          ...(updated.url ? { substackUrl: updated.url } : {}),
        };
        if (migratedFromSlug && migratedFromSlug !== parsed.slug) {
          delete state.articles[migratedFromSlug];
        }
        stateDirty = true;

        logger.info(`Draft (${updated.id}) updated successfully for "${parsed.slug}".`);
        summary.updated += 1;
        summary.results.push({
          slug: parsed.slug,
          outcome: 'updated',
          draftId: updated.id,
          message: migratedFromSlug
            ? `Updated existing draft after rename from "${migratedFromSlug}".`
            : 'Updated existing Substack draft.',
          warnings,
        });
      } else {
        logger.info(`Creating new Substack draft for "${parsed.slug}"...`);
        const created = await client.createDraft({
          title: converted.title,
          subtitle: converted.subtitle,
          body: converted.doc,
          canonicalUrl: converted.canonicalUrl,
          tags: converted.tags,
        });

        state.articles[parsed.slug] = {
          draftId: created.id,
          lastSyncedCommit: commitSha,
          lastSyncedAt: now().toISOString(),
          contentHash: converted.contentHash,
          status: 'draft',
          title: converted.title,
          ...(created.url ? { substackUrl: created.url } : {}),
        };
        stateDirty = true;

        logger.info(`Created new Substack draft (${created.id}) for "${parsed.slug}".`);
        summary.created += 1;
        summary.results.push({
          slug: parsed.slug,
          outcome: 'created',
          draftId: created.id,
          message: 'Created new Substack draft.',
          warnings,
        });
      }
    } catch (err) {
      if (err instanceof PublishedPostProtectionError) {
        const msg = logger.redact(err.message);
        logger.warn(msg);
        emitGitHubAnnotation('warning', `Published post protected: ${item.slug}`, msg);
        summary.manualReview += 1;
        summary.results.push({
          slug: item.slug,
          outcome: 'manual_review',
          draftId: err.postId,
          message: msg,
          warnings: [...warnings, msg],
        });
        continue;
      }

      const msg = logger.redact(err instanceof Error ? err.message : String(err));
      logger.error(`Failed processing "${item.slug}": ${msg}`);
      emitGitHubAnnotation('error', `Sync failed: ${item.slug}`, msg);
      summary.failed += 1;
      summary.results.push({
        slug: item.slug,
        outcome: 'failed',
        draftId: existingState?.draftId,
        message: msg,
        warnings,
      });

      // Stop immediately on authentication errors instead of repeating invalid requests
      if (err instanceof SubstackAuthError) {
        break;
      }
    }
  }

  // Persist state atomically ONLY when changes succeeded during a live run
  if (isMutatingRun && stateDirty) {
    saveSyncStateAtomic(options.statePath, state);
    logger.info(`Saved synchronization state to ${options.statePath}.`);
  }

  logger.info(
    `\n[SUMMARY]\nCreated: ${summary.created}\nUpdated: ${summary.updated}\nSkipped: ${summary.skipped}\nFailed: ${summary.failed}\nManual review: ${summary.manualReview}` +
      (summary.dryRun > 0 ? `\nDry-run: ${summary.dryRun}` : '') +
      (summary.validated > 0 ? `\nValidated: ${summary.validated}` : '')
  );

  // Write GitHub Actions step summary if configured
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryPath) {
    try {
      const modeLabel = options.validateOnly
        ? 'validate-only'
        : options.dryRun
          ? 'dry-run'
          : 'live draft sync';
      fs.appendFileSync(stepSummaryPath, formatJobSummaryMarkdown(summary, modeLabel), 'utf8');
    } catch {
      // Non-fatal if summary file is unavailable
    }
  }

  return summary;
}

if (import.meta.main) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const summary = await runSubstackSync(cliOptions);
    if (summary.failed > 0) {
      process.exit(1);
    }
  } catch (err) {
    const logger = createLogger({ secrets: [process.env.SUBSTACK_SESSION_COOKIE] });
    const msg = logger.redact(err instanceof Error ? err.message : String(err));
    logger.error(msg);
    emitGitHubAnnotation('error', 'Substack sync fatal error', msg);
    process.exit(1);
  }
}
