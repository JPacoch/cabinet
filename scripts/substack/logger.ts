export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
  addSecret(secret?: string | null): void;
  redact(input: string): string;
}

const SENSITIVE_REPLACEMENTS: Array<[RegExp, string]> = [
  [/(substack\.sid|connect\.sid)=([^;\s"']+)/gi, '$1=[REDACTED]'],
  [/(Cookie|Set-Cookie|Authorization)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]'],
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
];

export function createLogger(options: { verbose?: boolean; secrets?: Array<string | undefined> } = {}): Logger {
  const verbose = Boolean(options.verbose);
  const secrets = new Set<string>();

  const addSecret = (secret?: string | null) => {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      secrets.add(trimmed);
      try {
        const decoded = decodeURIComponent(trimmed);
        if (decoded.length >= 6) secrets.add(decoded);
      } catch {
        // Ignore malformed URI sequences
      }
    }
  };

  for (const s of options.secrets ?? []) {
    addSecret(s);
  }

  const redact = (input: string): string => {
    let out = input;
    for (const secret of secrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    for (const [pattern, replacement] of SENSITIVE_REPLACEMENTS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };

  const emit = (level: LogLevel, message: string) => {
    if (level === 'DEBUG' && !verbose) return;
    const safe = redact(message);
    if (level === 'ERROR') {
      console.error(`[${level}] ${safe}`);
    } else if (level === 'WARN') {
      console.warn(`[${level}] ${safe}`);
    } else {
      console.log(`[${level}] ${safe}`);
    }
  };

  return {
    info: (msg) => emit('INFO', msg),
    warn: (msg) => emit('WARN', msg),
    error: (msg) => emit('ERROR', msg),
    debug: (msg) => emit('DEBUG', msg),
    addSecret,
    redact,
  };
}
