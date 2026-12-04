import type { App } from 'electron';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';

/**
 * DoCatz's own log (<data>/logs/main.log, the last one kept as main.log.1 past 2 MB): when it started and why it left,
 * what the updater did, and every warning or error the main process prints. A DoCatz that "closed by itself" on
 * Windows left nothing behind to tell why — no crash report, no log (MARK-7, 2026-12-03). A run that ends without a
 * "quitting" line was ended from outside (Task Manager, a scheduled task's job, the system) or crashed.
 */
const MAX = 2 * 1024 * 1024;
/** Set by startMainLog: before it (and in tests, which load no Electron) nothing is written. */
let file = '';

export function mainLog(...args: unknown[]): void {
  try {
    if (!file) return;
    try {
      if (statSync(file).size > MAX) renameSync(file, `${file}.1`);
    } catch {
      /* no log yet */
    }
    appendFileSync(file, `${new Date().toISOString()} ${format(...args)}\n`);
  } catch {
    /* a log that cannot be written must not take DoCatz down */
  }
}

/** Starts the log: the version and how DoCatz was started, then console.warn / console.error go to it as well. */
export function startMainLog(app: App): void {
  const dir = join(app.getPath('userData'), 'logs');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* written where it can be */
  }
  file = join(dir, 'main.log');
  mainLog(`DoCatz ${app.getVersion()} started (pid ${process.pid}, ${process.platform} ${process.arch}) ${process.argv.slice(1).join(' ')}`.trim());
  for (const level of ['warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...a: unknown[]) => {
      orig(...a);
      mainLog(`${level}:`, ...a);
    };
  }
  app.on('before-quit', () => mainLog('quitting (before-quit)'));
  app.on('will-quit', () => mainLog('will quit'));
  app.on('quit', (_e, code) => mainLog(`quit, exit code ${code}`));
  app.on('child-process-gone', (_e, d) => mainLog(`child process gone: ${d.type} ${d.reason} (exit ${d.exitCode})`));
  process.on('exit', (code) => mainLog(`process exit ${code}`));
}
