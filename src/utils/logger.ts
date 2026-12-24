import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const REDACT_PATTERNS = [
  /(gh[opusr]_[A-Za-z0-9_]{12,})/g,
  /(github_pat_[A-Za-z0-9_]{12,})/g,
  /(sk-[A-Za-z0-9_-]{16,})/g,
];

function redactSecrets(text: string, extraSecrets: string[] = []): string {
  let out = text;
  for (const pattern of REDACT_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export class Logger {
  private logFilePath?: string;
  private secrets: string[] = [];

  configure(opts: { logDir?: string; secrets?: Array<string | undefined> }): void {
    if (opts.logDir) {
      fs.mkdirSync(opts.logDir, { recursive: true });
      this.logFilePath = path.join(opts.logDir, 'peer-bot.log');
    }
    this.secrets = (opts.secrets ?? []).filter((s): s is string => Boolean(s && s.trim()));
  }

  private write(level: LogLevel, message: string, meta?: unknown): void {
    const ts = new Date().toISOString();
    const metaText =
      meta === undefined
        ? ''
        : meta instanceof Error
          ? ` ${meta.stack || meta.message}`
          : ` ${typeof meta === 'string' ? meta : JSON.stringify(meta)}`;
    const line = redactSecrets(`[${ts}] [${level.toUpperCase()}] ${message}${metaText}`, this.secrets);

    if (level === 'error' || level === 'warn') {
      console.error(line);
    } else {
      console.log(line);
    }

    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, `${line}\n`, 'utf8');
      } catch {
        // best effort logging
      }
    }
  }

  debug(message: string, meta?: unknown): void {
    this.write('debug', message, meta);
  }

  info(message: string, meta?: unknown): void {
    this.write('info', message, meta);
  }

  warn(message: string, meta?: unknown): void {
    this.write('warn', message, meta);
  }

  error(message: string, meta?: unknown): void {
    this.write('error', message, meta);
  }
}

export const logger = new Logger();
