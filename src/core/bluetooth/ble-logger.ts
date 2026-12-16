/**
 * Lightweight logger for Bluetooth diagnostics.
 * - Every entry goes to the console with a "[BLE]" prefix (visible via chrome://inspect / adb logcat).
 * - Entries are also kept in a ring buffer persisted to localStorage, so they survive a page
 *   reload and can be copied from the Connect page without any USB/adb setup.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';

interface LogEntry {
  t: string;
  level: Level;
  msg: string;
}

const STORAGE_KEY = 'opensweat-ble-log';
const MAX_ENTRIES = 500;

function loadEntries(): LogEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as LogEntry[]) : [];
  } catch {
    return [];
  }
}

let entries: LogEntry[] = loadEntries();
let persistTimer: number | null = null;

function persist(): void {
  if (persistTimer !== null) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // storage full or unavailable: keep in-memory only
    }
  }, 250);
}

function stringify(arg: unknown): string {
  if (arg instanceof Error) {
    return `${arg.name}: ${arg.message}`;
  }
  if (typeof arg === 'object' && arg !== null) {
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }
  return String(arg);
}

function log(level: Level, ...args: unknown[]): void {
  const t = new Date().toISOString();
  const msg = args.map(stringify).join(' ');
  entries.push({ t, level, msg });
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(-MAX_ENTRIES);
  }
  persist();

  const line = `[BLE ${t.substring(11, 23)}] ${msg}`;
  const consoleFn = level === 'debug' ? console.log : console[level];
  consoleFn(line);
}

export const bleLog = {
  debug: (...args: unknown[]) => log('debug', ...args),
  info: (...args: unknown[]) => log('info', ...args),
  warn: (...args: unknown[]) => log('warn', ...args),
  error: (...args: unknown[]) => log('error', ...args),

  /** Full log as plain text, for copy/paste into a bug report. */
  dump(): string {
    return entries.map(e => `${e.t} ${e.level.toUpperCase().padEnd(5)} ${e.msg}`).join('\n');
  },

  clear(): void {
    entries = [];
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
};

/** Rejects with a descriptive error if the promise doesn't settle within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: number;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => {
      reject(new Error(`Timeout after ${ms}ms: ${label}`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer));
}
