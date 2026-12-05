import { createHash } from 'node:crypto';

/**
 * What may be kept about a failure. Error messages can carry people's data (a failed query quotes its values), so
 * messages are masked, database errors keep only their code, and only stack frames from our own code are stored.
 */
export function mask(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, '[address]')
    .replace(/[^\s"'<>(),;]+@[^\s"'<>(),;]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}(?:\.[A-Za-z0-9_-]+)*/g, '[secret]')
    .replace(/\+?\d[\d ()-]{6,}\d/g, '[number]');
}

const isDatabaseError = (name: string) => name.startsWith('PrismaClient');

export interface SafeError {
  name: string;
  message: string;
  frames: string[];
}

export function safeError(err: unknown): SafeError {
  const e = err instanceof Error ? err : null;
  const name = e ? e.constructor?.name || e.name : typeof err;
  const code = (err as { code?: unknown } | null)?.code ?? (err as { errorCode?: unknown } | null)?.errorCode;
  const raw = e ? e.message : String(err);
  const message = isDatabaseError(name) ? `database error${typeof code === 'string' ? ` ${code}` : ''}` : mask(raw.split('\n')[0] ?? '').slice(0, 300);
  const frames = (e?.stack ?? '')
    .split('\n')
    .filter((l) => /^\s+at /.test(l) && !l.includes('node_modules') && !l.includes('node:'))
    .slice(0, 6)
    // Keep the path from src/ or dist/ on, so the server's folder layout is not stored.
    .map((l) => l.trim().replace(/(\(|at )[^()]*?[\\/]((?:src|dist)[\\/])/, '$1$2').replace(/\\/g, '/'));
  return { name, message, frames };
}

/** The same fault gets the same fingerprint, whatever values were in its message or which line numbers moved. */
export function fingerprint(kind: string, source: string, err?: SafeError): string {
  const parts = err ? [err.name, ...err.frames.slice(0, 3).map((f) => f.replace(/:\d+:\d+/g, ''))] : [];
  return `${kind}:${source}${parts.length ? `:${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 12)}` : ''}`;
}

export const describe = (e: SafeError) => [`${e.name}: ${e.message}`, ...e.frames].join('\n').slice(0, 2000);
