import path from 'node:path';
import type { CliOptions } from './types/sync';

export const DEFAULT_SITE_ORIGIN = 'https://fromthecabinet.com';
export const DEFAULT_ARTICLES_DIR = path.resolve('src/content/articles');
export const DEFAULT_STATE_PATH = path.resolve('.github/substack-sync.json');

export interface SubstackAuthConfig {
  sessionCookie: string;
  publicationUrl: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function normalizePublicationUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ConfigError('SUBSTACK_PUBLICATION_URL is empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`);
  } catch {
    throw new ConfigError(`SUBSTACK_PUBLICATION_URL is not a valid URL: "${trimmed}"`);
  }

  if (parsed.protocol !== 'https:') {
    throw new ConfigError('SUBSTACK_PUBLICATION_URL must use https://.');
  }

  // Strip trailing slash and any accidental /api/v1 suffix
  const origin = parsed.origin.replace(/\/$/, '');
  return origin;
}

export function normalizeSessionCookie(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ConfigError('SUBSTACK_SESSION_COOKIE is empty.');
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new ConfigError('SUBSTACK_SESSION_COOKIE contains invalid newline characters.');
  }
  // Support either raw substack.sid value or full Cookie header pairs (e.g. "substack.sid=...; connect.sid=...")
  if (trimmed.includes('=')) {
    return trimmed;
  }
  return `substack.sid=${trimmed}`;
}

export function loadSubstackAuthConfig(env: NodeJS.ProcessEnv = process.env): SubstackAuthConfig {
  const rawCookie = env.SUBSTACK_SESSION_COOKIE?.trim();
  const rawPubUrl = env.SUBSTACK_PUBLICATION_URL?.trim();

  const missing: string[] = [];
  if (!rawCookie) missing.push('SUBSTACK_SESSION_COOKIE');
  if (!rawPubUrl) missing.push('SUBSTACK_PUBLICATION_URL');

  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required Substack environment variable(s): ${missing.join(', ')}. ` +
        'Configure them in GitHub Actions repository secrets or your local environment (see docs/substack-integration.md).'
    );
  }

  return {
    sessionCookie: normalizeSessionCookie(rawCookie!),
    publicationUrl: normalizePublicationUrl(rawPubUrl!),
  };
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    dryRun: false,
    validateOnly: false,
    all: false,
    slugs: [],
    verbose: false,
    statePath: DEFAULT_STATE_PATH,
    articlesDir: DEFAULT_ARTICLES_DIR,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--validate-only':
        options.validateOnly = true;
        break;
      case '--all':
        options.all = true;
        break;
      case '--verbose':
      case '-v':
        options.verbose = true;
        break;
      case '--slug': {
        const next = argv[++i];
        if (!next || next.startsWith('--')) {
          throw new ConfigError('--slug requires a value.');
        }
        options.slugs.push(next.trim());
        break;
      }
      case '--base': {
        const next = argv[++i];
        if (!next || next.startsWith('--')) {
          throw new ConfigError('--base requires a commit SHA.');
        }
        options.base = next.trim();
        break;
      }
      case '--head': {
        const next = argv[++i];
        if (!next || next.startsWith('--')) {
          throw new ConfigError('--head requires a commit SHA.');
        }
        options.head = next.trim();
        break;
      }
      case '--state': {
        const next = argv[++i];
        if (!next || next.startsWith('--')) {
          throw new ConfigError('--state requires a file path.');
        }
        options.statePath = path.resolve(next);
        break;
      }
      case '--articles-dir': {
        const next = argv[++i];
        if (!next || next.startsWith('--')) {
          throw new ConfigError('--articles-dir requires a directory path.');
        }
        options.articlesDir = path.resolve(next);
        break;
      }
      case '--help':
      case '-h':
        printUsage();
        process.exit(0);
      default:
        throw new ConfigError(`Unknown CLI option: "${arg}". Run with --help for usage.`);
    }
  }

  return options;
}

export function printUsage(): void {
  console.log(`Usage: bun scripts/substack/sync.ts [options]

Options:
  --dry-run             Parse, validate, convert, and preview without calling mutating Substack APIs
  --validate-only       Validate discovered articles and exit non-zero on validation errors
  --slug <slug>         Sync a specific article slug (repeatable)
  --all                 Discover all articles in src/content/articles/
  --base <commit>       Git base commit SHA for changed-file discovery
  --head <commit>       Git head commit SHA for changed-file discovery (default: HEAD)
  --state <path>        Path to sync state JSON (default: .github/substack-sync.json)
  --articles-dir <dir>  Path to articles directory (default: src/content/articles)
  --verbose, -v         Enable debug logging
  --help, -h            Show this help message`);
}
