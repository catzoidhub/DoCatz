import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import type { EngineConfig, EngineGpu } from '@shared/types';
import { wslRootfs } from '../components';
import { fetchPinned } from '../download';
import { docatzDir, ENGINE_PIPE } from '../paths';
import { killTree, lastLine, run } from '../proc';
import { store } from '../store';
import { cancelled, runAsAdminWin } from '../system';
import type { Backend, BackendStatus, StepReporter } from './backend';
import { relayRequests } from './winpaths';

/**
 * Windows: a WSL2 distro of DoCatz's own (Alpine, dockerd from apk) — DoCatz TODO #29. NOT TESTED YET: written with
 * the Mac version so the code is Windows-ready from the start; the first Windows test round checks it.
 *
 * - The distro `docatz` is imported from Alpine's minimal root file system into ~/.docatz/vm/wsl.
 * - dockerd runs as a child of DoCatz (`wsl.exe -d docatz -u root -- dockerd`): WSL ends a distro once no wsl.exe
 *   process uses it, so the engine runs while DoCatz runs.
 * - The named pipe \\.\pipe\docatz_engine relays each connection to /var/run/docker.sock through
 *   `wsl.exe … socat`, so the docker CLI and DoCatz talk to it like Docker Desktop's pipe.
 * - Published ports reach Windows' localhost through WSL2's own localhost forwarding.
 * - CPU / memory are WSL-wide settings (%USERPROFILE%\.wslconfig), so DoCatz shows them but does not change them.
 */

const DISTRO = 'docatz';
const WSL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
const distroDir = () => docatzDir('vm', 'wsl');

/** wsl.exe writes UTF-16LE when its output goes to a pipe. */
const text = (s: string) => s.replace(/\u0000/g, '');

/** What wsl.exe's own answers mean, in words a user can act on (its last line is only "If this error was unexpected…"). */
const WSL_ERRORS: [RegExp, string][] = [
  [/HCS_E_HYPERV_NOT_INSTALLED|virtuali[sz]ation is not enabled/i, 'WSL 2 needs virtualisation: turn on “Virtual Machine Platform” (Windows features) and virtualisation in the PC’s firmware (BIOS / UEFI), then restart. In a virtual machine, its host has to allow nested virtualisation.'],
  [/WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|not installed/i, 'WSL is not installed: run “wsl --install --no-distribution” in an administrator terminal, restart, then start the engine again.'],
  [/ERROR_FILE_NOT_FOUND|cannot find the file/i, 'WSL could not find the downloaded Linux files: start the engine again to download them anew.'],
];
/** The useful part of a failed wsl.exe call: a known error in plain words, else its first line and error code. */
function wslError(out: string): string {
  const t = text(out);
  const known = WSL_ERRORS.find(([re]) => re.test(t));
  if (known) return known[1];
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^(If this error was unexpected|For information|For more information)/i.test(l));
  const code = lines.find((l) => /^Error code:/i.test(l));
  return [lines.find((l) => !/^Error code:/i.test(l)), code].filter(Boolean).join(' ') || lastLine(t);
}
const wsl = (args: string[], o: Parameters<typeof run>[2] = {}) => run(WSL, args, { timeout: 60_000, ...o, env: { ...process.env, WSL_UTF8: '1' } });
/**
 * dockerd as WSL starts it: its output in /var/log/docker.log (the engine log; the last run's kept as docker.log.1),
 * mounts shared (bind propagation for containers), and `host-gateway` pointed at Windows — the distro's default route
 * under WSL 2's NAT — so host.docker.internal reaches this PC as on a Mac, not the WSL VM's own docker0.
 */
const DOCKERD = [
  'mount --make-rshared / 2>/dev/null',
  '[ -f /var/log/docker.log ] && mv -f /var/log/docker.log /var/log/docker.log.1',
  "gw=$(ip route show default 2>/dev/null | awk '{print $3; exit}')",
  'exec dockerd --host=unix:///var/run/docker.sock ${gw:+--host-gateway-ip=$gw} >/var/log/docker.log 2>&1',
].join('; ');
/** A file Windows will not let us open alone: WSL still has the disk attached. */
function locked(file: string): boolean {
  try {
    closeSync(openSync(file, 'r+'));
    return false;
  } catch (e) {
    return /EBUSY|EPERM|EACCES/.test((e as NodeJS.ErrnoException).code ?? '');
  }
}
/** The CDI spec for WSL's NVIDIA GPU (see setUpGpu). */
const NVIDIA_CDI = `cdiVersion: 0.5.0
kind: nvidia.com/gpu
devices:
  - name: all
    containerEdits:
      deviceNodes:
        - path: /dev/dxg
containerEdits:
  env:
    - NVIDIA_VISIBLE_DEVICES=void
  mounts:
    - hostPath: /usr/lib/wsl
      containerPath: /usr/lib/wsl
      options: [ro, nosuid, nodev, rbind]
    - hostPath: /usr/lib/wsl/lib
      containerPath: /usr/local/nvidia/lib64
      options: [ro, nosuid, nodev, rbind]
`;
/**
 * Writes the spec and the marker when WSL brings an NVIDIA GPU (says "nvidia"), removes them when it does not. WSL's
 * nvidia-smi is a glibc program and does not run in DoCatz's Alpine distro (Windows PC, 2026-12-04): the GPU is told by
 * its device and CUDA's library, and named by Windows' own nvidia-smi.exe.
 */
const GPU_SETUP = [
  'if [ -e /dev/dxg ] && [ -e /usr/lib/wsl/lib/libcuda.so.1 ]; then',
  '  mkdir -p /etc/cdi',
  `  cat > /etc/cdi/nvidia.yaml <<'DOCATZ_CDI'\n${NVIDIA_CDI}DOCATZ_CDI`,
  "  printf '#!/bin/sh\\n# DoCatz: tells dockerd the NVIDIA CDI spec (/etc/cdi/nvidia.yaml) is there; the spec runs no hook.\\nexit 0\\n' > /usr/local/bin/nvidia-cdi-hook",
  '  chmod 755 /usr/local/bin/nvidia-cdi-hook',
  '  echo nvidia',
  'else',
  '  rm -f /etc/cdi/nvidia.yaml /usr/local/bin/nvidia-cdi-hook',
  'fi',
].join('\n');
/** At most this many relays at once; a request with no answer for this long counts as WSL hanging. */
const MAX_RELAYS = 128;
const RELAY_STALL_MS = 30_000;
/** Whether DoCatz's distro has a sparse disk: 'sparse', 'refused' (WSL says unsafe) or 'unsupported' (older WSL). */
const SPARSE_KEY = 'wslSparse';
/** When DoCatz installed WSL: until Windows has restarted since, the engine waits for that restart. */
const INSTALLED_KEY = 'wslInstalledAt';
const restartPending = () => (store.extra<number>(INSTALLED_KEY) ?? 0) > Date.now() - uptime() * 1000;
/**
 * Virtualisation on in the firmware (SVM / VT-x): a running hypervisor (WSL 2's, Hyper-V's) says yes — Windows then
 * reports the firmware flag as off — else the processor's own flag. null when Windows does not say. A yes stays (it
 * changes only in the BIOS, with a restart); a no is asked again after a minute.
 */
let virt: { at: number; on: boolean | null } | null = null;
async function virtualizationOn(): Promise<boolean | null> {
  if (virt && (virt.on || Date.now() - virt.at < 60_000)) return virt.on;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$c = Get-CimInstance Win32_ComputerSystem; $p = Get-CimInstance Win32_Processor | Select-Object -First 1; "$($c.HypervisorPresent)|$($p.VirtualizationFirmwareEnabled)"'], { timeout: 20_000 });
  const [hv, fw] = r.stdout.trim().split('|');
  const on = r.code !== 0 || fw === undefined ? null : /true/i.test(hv) || /true/i.test(fw);
  virt = { at: Date.now(), on };
  return on;
}
/** --exec: no login shell between wsl.exe and sh (it would expand `$gw`, `$3` … in the script before sh sees it). */
const inDistro = (script: string, o: Parameters<typeof run>[2] = {}) => wsl(['-d', DISTRO, '-u', 'root', '--exec', 'sh', '-c', script], o);

/** Windows Lite (TODO #106): the same distro, put to sleep when idle. */
const lite = (): boolean => store.extra<{ kind?: string }>('engine')?.kind === 'lite';

export class WslBackend implements Backend {
  readonly id = 'wsl' as const;
  readonly steps = ['Download the Linux image', 'Create the WSL distro', 'Start Docker', 'Connect to Docker'];
  private daemon: ChildProcess | null = null;
  private relay: Server | null = null;
  /**
   * Windows Lite (TODO #106): asleep = dockerd stopped and the distro terminated, so WSL 2's VM gives its memory back
   * to Windows once nothing else uses it; \\.\pipe\docatz_engine stays, and the first connection to it wakes the
   * engine (a few seconds) before it is passed on, as docatz-vmm does on macOS.
   */
  private asleep = false;
  /** wsl.exe … socat relays running now, and the ones whose request got no answer (see the relay). */
  private relays = 0;
  private stalled = new Map<() => void, number>();
  private stalledUntil = 0;
  private relayWarned = 0;
  /**
   * When WSL stopped answering (two relayed requests with no byte back): the page says so and offers Restart WSL.
   * Cleared by the first request that is answered again, or by Restart WSL. Meanwhile status() asks wsl.exe nothing,
   * since every wsl.exe call would hang too (PR #1).
   */
  private hungSince = 0;
  /** A /_ping through a fresh wsl.exe, before requests are taken as hung (one at a time). */
  private probing = false;
  /** What status() last found WSL stands on: shown again while WSL hangs, when it is not asked. */
  private prereqs: BackendStatus['prereqs'] = { virtualization: null, wsl: true, wslInstalled: true };
  onChange?: () => void;

  private setHung(on: boolean): void {
    if (on === !!this.hungSince) return;
    this.hungSince = on ? Date.now() : 0;
    console.warn(on ? 'engine: WSL is not answering; Engine offers Restart WSL' : 'engine: WSL answers again');
    this.onChange?.();
  }
  private waking: Promise<void> | null = null;
  /** Docker connections through the pipe right now (the idle sleep waits while anyone but DoCatz uses it). */
  private connections = 0;

  canSleep(): boolean {
    return lite();
  }

  async sleeping(): Promise<boolean> {
    return this.asleep;
  }

  /** The idle sleep: refused while more pipe connections are open than `maxConnections`. */
  async sleep(maxConnections = 0): Promise<void> {
    if (this.connections > maxConnections) throw new Error('The engine is in use');
    this.asleep = true;
    await inDistro('pkill dockerd; true', { timeout: 30_000 }).catch(() => undefined);
    this.daemon?.kill();
    this.daemon = null;
    await wsl(['--terminate', DISTRO]).catch(() => undefined);
  }

  /** dockerd started (or found) and answering; used by start and by a wake. */
  private async startDaemon(signal?: AbortSignal): Promise<void> {
    // Our wsl.exe can outlive the dockerd it started (WSL ended the distro while Windows slept, or dockerd died): Start
    // then only waited, docker.log untouched, until the user chose Restart (DevCatz, Windows, 2026-11-10). Without a
    // dockerd inside, ours goes and a new one starts.
    if (this.daemon && this.daemon.exitCode === null && (await inDistro('pgrep -x dockerd >/dev/null', { timeout: 15_000 })).code !== 0) {
      this.daemon.kill();
      this.daemon = null;
    }
    if (!this.daemon || this.daemon.exitCode !== null) {
      // A dockerd left from a DoCatz that did not quit cleanly (crashed, ended from Task Manager) holds the socket:
      // ours would exit at once and the engine show as stopped while Docker answers. It goes first; ours is the one
      // that keeps the distro alive and ends with DoCatz.
      await inDistro('pkill -x dockerd 2>/dev/null || exit 0; i=0; while pgrep -x dockerd >/dev/null && [ $i -lt 40 ]; do sleep 0.5; i=$((i+1)); done; pkill -9 -x dockerd 2>/dev/null; rm -f /var/run/docker.pid; true', { timeout: 30_000 });
      this.daemon = spawn(WSL, ['-d', DISTRO, '-u', 'root', '--exec', 'sh', '-c', DOCKERD], { windowsHide: true, stdio: 'ignore' });
      this.daemon.on('exit', () => (this.daemon = null));
    }
    for (let i = 0; i < 60; i++) {
      if (signal?.aborted) throw new Error('Cancelled');
      if ((await inDistro('test -S /var/run/docker.sock && docker info >/dev/null 2>&1', { timeout: 15_000 })).code === 0) return;
      if (i === 59 || !this.daemon) throw new Error(`Docker did not start inside WSL: ${lastLine(text((await inDistro('tail -n 20 /var/log/docker.log', { timeout: 15_000 })).stdout)) || 'see the engine log'}`);
      await new Promise((res) => setTimeout(res, 1000));
    }
  }

  /** Wakes a sleeping engine once, however many connections arrive meanwhile. */
  private wake(): Promise<void> {
    this.waking ??= this.startDaemon()
      .then(() => {
        this.asleep = false;
      })
      .finally(() => {
        this.waking = null;
      });
    return this.waking;
  }

  private async distroExists(): Promise<boolean> {
    const r = await wsl(['--list', '--quiet']);
    return r.code === 0 && text(r.stdout).split(/\r?\n/).some((l) => l.trim() === DISTRO);
  }

  async status(): Promise<BackendStatus> {
    const manager = 'WSL 2';
    if (process.platform !== 'win32') return { status: 'unsupported', message: 'WSL runs the engine on Windows only', manager, dir: '', running: null };
    if (this.hungSince) return { status: 'error', message: 'WSL is not answering: Docker requests get no answer, and DoCatz holds new ones back so they do not pile up. It may come back by itself; Restart WSL stops every WSL distro on this PC and starts the engine again.', manager, dir: distroDir(), running: null, prereqs: this.prereqs, gpu: this.gpu, hung: true };
    const [st, virtualization] = await Promise.all([existsSync(WSL) ? wsl(['--status']) : null, virtualizationOn()]);
    // `wsl --status` answers 0 also when WSL 2 cannot start a VM ("virtualization is not enabled"): its words say so.
    const vmOff = !!st && /WSL ?2 is unable to start|virtuali[sz]ation is not enabled|HCS_E_HYPERV_NOT_INSTALLED/i.test(text(`${st.stdout}\n${st.stderr}`));
    const notReady = (message: string, needs: BackendStatus['needs'], installed: boolean): BackendStatus => ({ status: 'unsupported', message, manager, dir: '', running: null, needs, prereqs: { virtualization, wsl: false, wslInstalled: installed } });
    if (!st || st.code !== 0 || vmOff) {
      if (restartPending()) return notReady('WSL is installed: restart Windows to finish, then open DoCatz again.', 'restart', true);
      if (virtualization === false) return notReady('Virtualisation is off in the PC’s BIOS / UEFI (SVM Mode on AMD, Intel VT-x on Intel): turn it on there first, then install WSL.', 'install-wsl', vmOff);
      // Installed, but no VM yet: Virtual Machine Platform off, or Windows not restarted since it was turned on.
      if (vmOff) return notReady('WSL is installed, but it cannot start its VM yet: “Virtual Machine Platform” is off, or Windows has not restarted since it was turned on. Install WSL turns it on (administrator approval), then restart Windows.', 'install-wsl', true);
      return notReady('The engine runs on WSL 2, which is not on this PC yet. Install WSL sets it up: Windows asks for administrator approval once, then for a restart.', 'install-wsl', false);
    }
    const prereqs = { virtualization, wsl: true, wslInstalled: true };
    this.prereqs = prereqs;
    if (!(await this.distroExists())) return { status: 'missing', message: 'No engine yet — Start sets it up.', manager, dir: distroDir(), running: null, prereqs };
    if (this.asleep && this.relay) return { status: 'sleeping', message: 'Asleep after a while with nothing running, its memory back with Windows; it wakes in a few seconds when something uses Docker.', manager, dir: distroDir(), running: null, prereqs, gpu: this.gpu };
    const up = this.daemon !== null && this.daemon.exitCode === null && this.relay !== null;
    // Found running (DoCatz reopened, the helper took over): the GPU is looked at once, as a start does.
    if (up && !this.gpuSeen) {
      this.gpuSeen = true;
      void this.setUpGpu().catch(() => undefined);
    }
    return { status: up ? 'running' : 'stopped', message: '', manager, dir: distroDir(), running: null, prereqs, gpu: this.gpu };
  }

  /**
   * `wsl --install --no-distribution` as administrator (the UAC prompt): WSL 2 and Virtual Machine Platform, no distro
   * of its own. The elevated PowerShell writes wsl.exe's output to a log line by line; its newest line is the step's
   * detail, so the window shows what Windows is doing (a few minutes: it downloads WSL and turns features on).
   */
  async installPrerequisite(r: StepReporter): Promise<void> {
    const log = join(tmpdir(), `docatz-wsl-install-${process.pid}-${Date.now()}.log`);
    r.step(0, 'If Windows’ question is not in front, click the flashing shield in the taskbar');
    const script = [
      // wsl.exe writes to stderr too: those lines go to the log, not stop the script.
      "$ErrorActionPreference = 'Continue'",
      "$env:WSL_UTF8 = '1'",
      `$log = '${log.replace(/'/g, "''")}'`,
      "Set-Content -LiteralPath $log -Value 'Starting wsl --install' -Encoding UTF8",
      '& "$env:SystemRoot\\System32\\wsl.exe" --install --no-distribution 2>&1 | ForEach-Object { Add-Content -LiteralPath $log -Value ("$_" -replace "`0", \'\') -Encoding UTF8 }',
      'exit $LASTEXITCODE',
    ].join('\n');
    let lastSeen = '';
    const poll = setInterval(() => {
      let t = '';
      try {
        t = readFileSync(log, 'utf8');
      } catch {
        return; // not approved yet
      }
      const line = t.split(/\r?\n|\r/).map((l) => l.replace(/^﻿/, '').trim()).filter(Boolean).pop() ?? '';
      if (line === lastSeen) return;
      if (!lastSeen) r.step(1);
      lastSeen = line;
      const pct = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
      r.detail(line, pct ? Math.min(1, Number(pct[1]) / 100) : undefined);
    }, 500);
    let res: Awaited<ReturnType<typeof runAsAdminWin>>;
    try {
      res = await runAsAdminWin(script, 1_800_000);
    } finally {
      clearInterval(poll);
    }
    let out = '';
    try {
      out = readFileSync(log, 'utf8');
      rmSync(log, { force: true });
    } catch {
      /* never written: the question was declined */
    }
    if (r.signal.aborted || cancelled(res)) throw new Error('Cancelled');
    // 3010: done, a restart finishes it.
    if (!res.ok && !/\b3010\b/.test(res.message)) throw new Error(`WSL could not be installed. ${wslError(out || res.message)}`);
    store.setExtra(INSTALLED_KEY, Date.now());
    r.step(2);
  }

  async start(_config: EngineConfig, r: StepReporter): Promise<void> {
    r.step(0);
    const exists = await this.distroExists();
    let rootfs = '';
    if (!exists) rootfs = await fetchPinned(wslRootfs(), (f, got, total) => r.detail(`${(got / 1e6).toFixed(1)} of ${(total / 1e6).toFixed(1)} MB`, f), r.signal);
    r.step(1);
    if (!exists) {
      const i = await wsl(['--import', DISTRO, distroDir(), rootfs, '--version', '2'], { timeout: 300_000, signal: r.signal });
      if (i.code !== 0) throw new Error(`The WSL distro could not be created. ${wslError(i.stderr || i.stdout)}`);
    }
    // Docker inside the distro: on a new one, and on one whose install never finished (cancelled, DoCatz closed, no
    // network then) — every later Start skipped it and the engine log only said "sh: exec: dockerd: not found" (user,
    // Windows PC, 2026-11-21). A new distro's network can take a moment: tried a few times.
    if (!exists || (await inDistro('command -v dockerd >/dev/null && command -v socat >/dev/null', { timeout: 15_000 })).code !== 0) {
      r.detail('Installing Docker in the distro');
      let a = await inDistro('apk add --no-cache docker socat iptables ip6tables', { timeout: 600_000, signal: r.signal, onLine: (l) => r.detail(text(l)) });
      for (let n = 0; n < 2 && a.code !== 0 && !r.signal.aborted; n++) {
        await new Promise((res) => setTimeout(res, 4000));
        a = await inDistro('apk add --no-cache docker socat iptables ip6tables', { timeout: 600_000, signal: r.signal, onLine: (l) => r.detail(text(l)) });
      }
      if (r.signal.aborted) throw new Error('Cancelled');
      if (a.code !== 0) throw new Error(`Docker could not be installed in the distro: ${wslError(a.stderr || a.stdout)}`);
    }
    r.step(2);
    await this.makeSparse();
    await this.setUpGpu().catch((e) => console.warn('gpu:', (e as Error).message));
    await this.startDaemon(r.signal);
    this.asleep = false;
    r.step(3);
    await this.openRelay();
  }

  /** \\.\pipe\docatz_engine → the distro's docker.sock, one socat per connection; bind mounts' Windows paths translated (winpaths.ts). */
  private openRelay(): Promise<void> {
    if (this.relay) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const server = createServer((conn) => {
        this.connections++;
        let counted = true;
        const leave = () => {
          if (counted) this.connections--;
          counted = false;
        };
        conn.on('close', leave);
        const pass = () => {
          if (conn.destroyed) return;
          // WSL not answering (see the stall below), or too many relays already: refused at once, rather than one more
          // wsl.exe that hangs with the others (PR #1: 618 left behind in 33 minutes).
          if (Date.now() < this.stalledUntil || this.relays >= MAX_RELAYS) {
            if (Date.now() - this.relayWarned > 60_000) {
              this.relayWarned = Date.now();
              console.warn(Date.now() < this.stalledUntil ? 'engine relay: WSL is not answering, connections refused for a while' : `engine relay: ${this.relays} connections open, a new one refused`);
            }
            return void conn.destroy();
          }
          this.relays++;
          const p = spawn(WSL, ['-d', DISTRO, '-u', 'root', '--exec', 'socat', '-', 'UNIX-CONNECT:/var/run/docker.sock'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
          // DoCatz's own client keeps its connections open between requests: they are not "someone using Docker".
          relayRequests(conn, p.stdin!, leave);
          p.stdout!.pipe(conn);
          // Once: the connection's close, its error and wsl.exe's exit all come here.
          let ended = false;
          let watch: ReturnType<typeof setTimeout> | undefined;
          const end = () => {
            if (ended) return;
            ended = true;
            clearTimeout(watch);
            this.relays--;
            this.stalled.delete(end);
            conn.destroy();
            killTree(p);
          };
          // Docker answers within milliseconds, and streams (logs, events, exec, builds) send their headers at once: a
          // request with no byte back after 30 s means WSL itself hangs. Two such within a minute: the relay stops for
          // 30 s and the hanging ones end (their wsl.exe with them).
          let answered = false;
          p.stdout!.once('data', () => {
            answered = true;
            clearTimeout(watch);
            this.setHung(false);
          });
          conn.once('data', () => {
            if (answered) return;
            watch = setTimeout(() => {
              if (answered || ended) return;
              const now = Date.now();
              this.stalled.set(end, now);
              for (const [f, at] of this.stalled) if (now - at > 60_000) this.stalled.delete(f);
              if (this.stalled.size < 2 || this.probing) return;
              // Some requests are slow with nothing to say until done (a stop with a long grace period, a big prune or
              // system df): Docker still answers a /_ping then, and those requests go on.
              this.probing = true;
              void this.answers().then((ok) => {
                this.probing = false;
                if (ok) return void this.stalled.clear();
                this.stalledUntil = Date.now() + 30_000;
                console.warn(`engine relay: ${this.stalled.size === 1 ? 'a request' : `${this.stalled.size} requests`} got no answer for 30 s and Docker's /_ping none for 10 s, WSL is not answering: they end and new connections wait 30 s`);
                this.setHung(true);
                for (const f of [...this.stalled.keys()]) f();
              });
            }, RELAY_STALL_MS);
          });
          conn.on('close', end);
          conn.on('error', end);
          p.on('exit', end);
          conn.resume();
        };
        if (!this.asleep) return pass();
        // Asleep (Windows Lite): the request waits in the pipe while the engine wakes, then goes on as usual.
        conn.pause();
        conn.on('error', () => conn.destroy());
        void this.wake().then(pass, () => conn.destroy());
      });
      server.once('error', reject);
      server.listen(ENGINE_PIPE, () => {
        this.relay = server;
        resolve();
      });
    });
  }

  /**
   * NVIDIA GPU for containers (user, 2026-12-04: ocr-gateway on the Windows PC): WSL already brings the Windows driver
   * in — /dev/dxg and CUDA's libraries in /usr/lib/wsl/lib — so no toolkit is installed. DoCatz writes a CDI spec
   * (/etc/cdi/nvidia.yaml: the device, those libraries, also at /usr/local/nvidia/lib64 where CUDA images look) and
   * puts `nvidia-cdi-hook` on the PATH: Docker registers its `nvidia` driver (`--gpus all`, compose `driver: nvidia`)
   * only when that program exists, and the spec itself runs no hook. Every start, before dockerd: a GPU added or gone
   * since is followed. Standard and Lite share the distro, so both get it.
   */
  private async setUpGpu(): Promise<void> {
    const r = await inDistro(GPU_SETUP, { timeout: 30_000 });
    if (!/\bnvidia\b/.test(text(r.stdout))) {
      this.gpu = null;
    } else {
      const smi = await run('nvidia-smi.exe', ['-L'], { timeout: 10_000 }).catch(() => null);
      const name = text(smi?.stdout ?? '').split('\n').map((l) => l.trim()).find((l) => l.startsWith('GPU '))?.replace(/^GPU \d+: /, '').replace(/ \(UUID.*$/, '');
      this.gpu = { vendor: 'nvidia', name: name || 'NVIDIA GPU', ready: true, note: null, canInstall: false };
    }
    this.gpuSeen = true;
  }
  private gpuSeen = false;
  private gpu: EngineGpu | null = null;

  /**
   * The distro's disk gives freed space back to Windows (TODO #5): a sparse ext4.vhdx shrinks when Linux trims it (after
   * a prune: `trim`), where a plain one only ever grows. Set once on DoCatz's own distro while it is stopped
   * (`wsl --manage docatz --set-sparse true`, WSL 2.0+); never with --allow-unsafe — a WSL that refuses sparse disks
   * (2.5+ says "potential data corruption") keeps a plain one, and the answer is remembered.
   */
  private async makeSparse(): Promise<void> {
    if (store.extra<string>(SPARSE_KEY)) return;
    await wsl(['--terminate', DISTRO]).catch(() => undefined);
    const r = await wsl(['--manage', DISTRO, '--set-sparse', 'true'], { timeout: 60_000 }).catch(() => null);
    const out = text(`${r?.stdout ?? ''}${r?.stderr ?? ''}`);
    store.setExtra(SPARSE_KEY, r?.code === 0 ? 'sparse' : /allow-unsafe|corruption/i.test(out) ? 'refused' : 'unsupported');
    if (r?.code !== 0) console.warn('wsl sparse disk:', lastLine(out));
  }

  /**
   * Gives the disk space Linux freed back to Windows (TODO #5): a plain (not sparse) ext4.vhdx only ever grows, so with
   * the distro stopped diskpart compacts it — Windows asks for administrator permission once. The caller trims first
   * (so the free blocks are known) and stops the engine.
   */
  async compact(): Promise<void> {
    const vhdx = join(distroDir(), 'ext4.vhdx');
    if (!existsSync(vhdx)) throw new Error('The engine has no disk yet');
    await wsl(['--terminate', DISTRO]).catch(() => undefined);
    // WSL keeps every distro's disk attached while its VM runs: the VM stops about a minute after the last distro, so a
    // distro of the user's own keeps it locked (Windows PC: kiri and docker-desktop, 2026-11-30). DoCatz never stops
    // those (no `wsl --shutdown`): it waits up to 75 s, then says which ones hold it.
    for (let i = 0; i < 25 && locked(vhdx); i++) await new Promise((r) => setTimeout(r, 3000));
    if (locked(vhdx)) {
      const l = await wsl(['-l', '--running', '-q']).catch(() => null);
      const others = text(l?.stdout ?? '').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && x !== DISTRO);
      throw new Error(`WSL is still running${others.length ? ` for ${others.join(', ')}` : ''}, so it holds DoCatz's disk. Close ${others.length ? 'what uses those distros' : 'other WSL apps'} (or run “wsl --shutdown”, which stops every distro), then try again.`);
    }
    // diskpart's own words go to a log the window can quote: an elevated process's output does not come back here. The
    // disk is waited for inside the elevated run too: the administrator prompt can sit open a while.
    const log = join(tmpdir(), `docatz-compact-${process.pid}.log`);
    const script = [
      `$v = '${vhdx.replace(/'/g, "''")}'`,
      `$log = '${log.replace(/'/g, "''")}'`,
      `foreach ($i in 1..30) { try { $h = [IO.File]::Open($v, 'Open', 'Read', 'None'); $h.Close(); break } catch { Start-Sleep 3 } }`,
      `$f = Join-Path $env:TEMP ('docatz-compact-' + [guid]::NewGuid() + '.txt')`,
      `Set-Content -LiteralPath $f -Encoding ASCII -Value @(('select vdisk file="' + $v + '"'), 'attach vdisk readonly', 'compact vdisk', 'detach vdisk')`,
      `$out = & "$env:SystemRoot\\System32\\diskpart.exe" /s $f 2>&1`,
      `$code = $LASTEXITCODE`,
      `Set-Content -LiteralPath $log -Encoding UTF8 -Value $out`,
      `Remove-Item -LiteralPath $f -Force`,
      `exit $code`,
    ].join('\n');
    const r = await runAsAdminWin(script, 900_000);
    let said = '';
    try {
      said = readFileSync(log, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => /error|fail|cannot|not |denied|in use/i.test(l)).pop() ?? '';
      rmSync(log, { force: true });
    } catch {
      /* no log: the prompt was refused */
    }
    if (cancelled(r)) throw new Error('Cancelled');
    if (!r.ok) throw new Error(`The disk could not be compacted: ${said || lastLine(r.message)}`);
  }

  /** Linux trims the freed blocks: a sparse ext4.vhdx gives them back to Windows (after a prune). */
  async trim(): Promise<void> {
    if (this.asleep) return;
    await inDistro('fstrim -v / 2>&1 || true', { timeout: 120_000 });
  }

  async stop(): Promise<void> {
    this.relay?.close();
    this.relay = null;
    // A sleeping engine is already down: nothing to wake just to stop it.
    if (this.asleep) {
      this.asleep = false;
      return;
    }
    await inDistro('pkill dockerd; true', { timeout: 30_000 });
    this.daemon?.kill();
    this.daemon = null;
    await wsl(['--terminate', DISTRO]);
  }

  /** Does Docker answer a /_ping within 10 s, through a wsl.exe of its own (as the relay's)? */
  private async answers(): Promise<boolean> {
    const r = await inDistro(`printf 'GET /_ping HTTP/1.0\\r\\n\\r\\n' | socat - UNIX-CONNECT:/var/run/docker.sock`, { timeout: 10_000 }).catch(() => null);
    return !!r && /\bOK\b/.test(r.stdout);
  }

  /**
   * WSL stopped answering: `wsl --shutdown` ends every distro and WSL's VM (asked for first, index.ts). The relay and
   * our dockerd's wsl.exe go with their whole tree; the engine's start brings both back.
   */
  async restartWsl(): Promise<void> {
    this.relay?.close();
    this.relay = null;
    this.asleep = false;
    if (this.daemon) killTree(this.daemon);
    this.daemon = null;
    const r = await wsl(['--shutdown'], { timeout: 60_000 });
    this.stalled.clear();
    this.stalledUntil = 0;
    this.setHung(false);
    if (r.code !== 0) throw new Error(`WSL did not stop${r.stderr || r.stdout ? `: ${wslError(r.stderr || r.stdout)}` : ' within a minute'}. Restart Windows to bring it back, then open DoCatz again.`);
  }

  async reset(): Promise<void> {
    await this.stop().catch(() => undefined);
    await wsl(['--unregister', DISTRO], { timeout: 120_000 });
    rmSync(distroDir(), { recursive: true, force: true });
    store.setExtra(SPARSE_KEY, null); // a new distro is made sparse again
  }

  async configure(): Promise<void> {
    /* WSL-wide settings (.wslconfig): shown, not changed by DoCatz. */
  }

  async log(): Promise<string> {
    const r = await inDistro('tail -n 200 /var/log/docker.log 2>/dev/null || dmesg | tail -n 100', { timeout: 15_000 });
    return text(r.stdout || r.stderr) || 'No engine log yet.';
  }

  dispose(): void {
    this.relay?.close();
    this.daemon?.kill();
    // Killing wsl.exe does not always end dockerd inside: end the distro, so the engine stops with DoCatz.
    if (this.daemon) spawn(WSL, ['--terminate', DISTRO], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    this.daemon = null;
  }
}
