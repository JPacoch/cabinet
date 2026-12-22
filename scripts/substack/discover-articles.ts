import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { extractSlugFromPath } from './parse-article';
import type { CliOptions, DiscoveredArticle } from './types/sync';

export const ZERO_COMMIT_SHA = '0000000000000000000000000000000000000000';

export function discoverAllArticles(articlesDir: string): DiscoveredArticle[] {
  const absDir = path.resolve(articlesDir);
  if (!fs.existsSync(absDir)) return [];

  const entries = fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.mdx'))
    .map((d) => {
      const filePath = path.join(absDir, d.name);
      return {
        slug: extractSlugFromPath(filePath),
        filePath,
        kind: 'modified' as const,
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));

  return entries;
}

export function discoverArticlesBySlugs(
  slugs: string[],
  articlesDir: string
): DiscoveredArticle[] {
  const absDir = path.resolve(articlesDir);
  return slugs.map((rawSlug) => {
    const slug = rawSlug.replace(/\.mdx$/i, '').trim();
    const filePath = path.join(absDir, `${slug}.mdx`);
    const exists = fs.existsSync(filePath);
    return {
      slug,
      filePath,
      kind: exists ? 'modified' : 'deleted',
    };
  });
}

/**
 * Pure parser for `git diff --name-status -M -- <articlesRelDir>` output.
 */
export function parseGitNameStatus(
  diffOutput: string,
  repoRoot: string,
  articlesRelDir: string
): DiscoveredArticle[] {
  const normalizedPrefix = `${articlesRelDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/`;
  const results: DiscoveredArticle[] = [];

  for (const rawLine of diffOutput.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    const cols = line.split('\t');
    const status = cols[0];
    if (!status) continue;

    if (status.startsWith('R') && cols.length >= 3) {
      const oldRel = cols[1].replace(/\\/g, '/');
      const newRel = cols[2].replace(/\\/g, '/');
      const oldMatches = oldRel.startsWith(normalizedPrefix) && oldRel.endsWith('.mdx');
      const newMatches = newRel.startsWith(normalizedPrefix) && newRel.endsWith('.mdx');

      if (oldMatches && newMatches) {
        const newAbs = path.resolve(repoRoot, newRel);
        const oldAbs = path.resolve(repoRoot, oldRel);
        results.push({
          slug: extractSlugFromPath(newAbs),
          filePath: newAbs,
          kind: 'renamed',
          previousSlug: extractSlugFromPath(oldAbs),
          previousPath: oldAbs,
        });
      } else if (newMatches) {
        const newAbs = path.resolve(repoRoot, newRel);
        results.push({
          slug: extractSlugFromPath(newAbs),
          filePath: newAbs,
          kind: 'added',
        });
      } else if (oldMatches) {
        const oldAbs = path.resolve(repoRoot, oldRel);
        results.push({
          slug: extractSlugFromPath(oldAbs),
          filePath: oldAbs,
          kind: 'deleted',
        });
      }
      continue;
    }

    if (cols.length < 2) continue;
    const relPath = cols[1].replace(/\\/g, '/');
    if (!relPath.startsWith(normalizedPrefix) || !relPath.endsWith('.mdx')) {
      continue;
    }

    const absPath = path.resolve(repoRoot, relPath);
    const slug = extractSlugFromPath(absPath);

    if (status === 'A' || status.startsWith('C')) {
      results.push({ slug, filePath: absPath, kind: 'added' });
    } else if (status === 'M' || status === 'T') {
      results.push({ slug, filePath: absPath, kind: 'modified' });
    } else if (status === 'D') {
      results.push({ slug, filePath: absPath, kind: 'deleted' });
    }
  }

  return results;
}

export function getHeadCommitSha(repoRoot: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

export function discoverChangedArticlesFromGit(options: {
  repoRoot: string;
  articlesDir: string;
  base?: string;
  head?: string;
}): DiscoveredArticle[] {
  const absRoot = path.resolve(options.repoRoot);
  const relArticles = path.relative(absRoot, path.resolve(options.articlesDir)).replace(/\\/g, '/');
  const base = options.base?.trim();
  const head = options.head?.trim() || 'HEAD';

  // GitHub Actions initial push sets before SHA to all zeroes: use safe full discovery
  if (!base || base === ZERO_COMMIT_SHA) {
    return discoverAllArticles(options.articlesDir);
  }

  // Verify base commit exists in local git history (shallow clone safeguard)
  try {
    execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], {
      cwd: absRoot,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    return discoverAllArticles(options.articlesDir);
  }

  const diffOutput = execFileSync(
    'git',
    ['diff', '--name-status', '-M', `${base}..${head}`, '--', relArticles],
    {
      cwd: absRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  return parseGitNameStatus(diffOutput, absRoot, relArticles);
}

export function discoverArticles(
  options: CliOptions,
  repoRoot = process.cwd()
): DiscoveredArticle[] {
  if (options.slugs.length > 0) {
    return discoverArticlesBySlugs(options.slugs, options.articlesDir);
  }
  if (options.all) {
    return discoverAllArticles(options.articlesDir);
  }
  if (options.base || options.head) {
    return discoverChangedArticlesFromGit({
      repoRoot,
      articlesDir: options.articlesDir,
      base: options.base,
      head: options.head,
    });
  }
  // Default when invoked locally with no filters: discover all articles safely
  return discoverAllArticles(options.articlesDir);
}
