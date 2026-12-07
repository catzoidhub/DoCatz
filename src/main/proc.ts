import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

/**
 * Ends a child and, on Windows, everything it started. There `child.kill()` ends the process alone: a console program
 * run without a window (wsl.exe, docker.exe) leaves its conhost.exe running. With WSL not answering, the engine relay
 * and the 10-second polls left about 25 a minute, over 800 by the afternoon (Windows, 2026-12-07).
 */
export function killTree(child: ChildProcess): void {
  if (process.platform !== 'win32' || child.pid === undefined) return void child.kill();
  // Exited: its PID may belong to another process already. Not yet: Node still holds its handle, so the PID is its.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
}

/** One command's result. Never throws for a non-zero exit: `code` says it. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeout?: number;
  input?: string;
  signal?: AbortSignal;
  /** Each output line as it comes (stdout and stderr). */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /** The child, once it runs (to keep or kill it). */
  onSpawn?: (child: ChildProcess) => void;
}

/**
 * Runs a program by its full path with arguments (no shell, so nothing in an argument is interpreted). Output is
 * kept up to 4 MB per stream.
 */
export function run(cmd: string, args: string[], o: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (r: RunResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { env: o.env ?? process.env, cwd: o.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ code: 127, stdout: '', stderr: (e as Error).message });
    }
    o.onSpawn?.(child);
    const timer = o.timeout ? setTimeout(() => killTree(child), o.timeout) : undefined;
    o.signal?.addEventListener('abort', () => killTree(child), { once: true });
    const lines = (stream: 'stdout' | 'stderr') => {
      let buf = '';
      return (d: Buffer) => {
        const s = d.toString();
        if (stream === 'stdout') stdout = (stdout + s).slice(-4_000_000);
        else stderr = (stderr + s).slice(-4_000_000);
        if (!o.onLine) return;
        buf += s;
        let nl: number;
        while ((nl = buf.search(/\r?\n|\r/)) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + (buf[nl] === '\r' && buf[nl + 1] === '\n' ? 2 : 1));
          if (line.trim()) o.onLine(line, stream);
        }
      };
    };
    child.stdout?.on('data', lines('stdout'));
    child.stderr?.on('data', lines('stderr'));
    child.on('error', (e) => finish({ code: 127, stdout, stderr: stderr || e.message }));
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
    if (o.input !== undefined) child.stdin?.end(o.input);
    else child.stdin?.end();
  });
}

/** The last meaningful line of an error output, for a plain-words message. */
export function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^time="[^"]*"\s+level=\w+\s+msg=/, '').replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? '';
}
