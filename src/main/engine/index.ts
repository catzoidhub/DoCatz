import { cpus as hostCpus, totalmem } from 'node:os';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineConfig, EngineState, TaskProgress } from '@shared/types';
import { cliInstalled, cliVersion, contextState, inPath, installCli, otherDocker, setContext, setPath } from '../cli';
import { docker } from '../docker/client';
import { Cancelled } from '../download';
import { binDir, dockerHost } from '../paths';
import { isLinux, isWin } from '../platform';
import { store } from '../store';
import type { Backend, BackendStatus } from './backend';
import { LimaBackend } from './lima';
import { LiteBackend } from './lite';
import { WslBackend } from './wsl';
import { LinuxBackend } from './linux';
import { machineArch } from '../machine';

/**
 * The engine (DoCatz TODO #5): one backend per platform, its settings, a start with visible steps, and the state
 * the window, the menu bar and Ask DoCatz read. Docker's own answer (GET /info) is what "running" means: a VM that
 * is up but whose Docker does not answer shows as starting.
 */

const KEY = 'engine';
const GiB = 1024 ** 3;
const host = { cpus: hostCpus().length, memoryGiB: Math.round(totalmem() / GiB), arch: machineArch(), rosetta: process.platform === 'darwin' && machineArch() === 'arm64' };

function defaults(): EngineConfig {
  return { cpus: Math.max(2, Math.min(4, Math.floor(host.cpus / 2))), memoryGiB: Math.max(2, Math.min(4, Math.floor(host.memoryGiB / 2))), diskGiB: 64, rosetta: host.rosetta, autoStart: true, keepRunning: false, kind: 'standard', onDemand: false };
}

/** CPUs, memory and disk: on a Mac each engine keeps its own (Lite and Standard are two VMs with their own disks), so a
 * switch brings back that engine's sizes, never the other's — Lima refuses a disk smaller than its own. On Windows Lite
 * is the same WSL distro, so one set. */
type Resources = Pick<EngineConfig, 'cpus' | 'memoryGiB' | 'diskGiB'>;
type Saved = Partial<EngineConfig> & { kinds?: Partial<Record<EngineConfig['kind'], Partial<Resources>>> };
const perKind = process.platform === 'darwin';
const pickRes = (c: Resources): Resources => ({ cpus: c.cpus, memoryGiB: c.memoryGiB, diskGiB: c.diskGiB });

/** The settings, with the sizes of the engine in use — or of `forKind` (Move between engines starts the other one). */
export function engineConfig(forKind?: EngineConfig['kind']): EngineConfig {
  const d = defaults();
  const s = store.extra<Saved>(KEY) ?? {};
  const int = (v: unknown, min: number, max: number, fallback: number) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v as number))) : fallback);
  // Lite runs on macOS and Windows (#106); elsewhere the choice stays Standard.
  const kind = s.kind === 'lite' && (process.platform === 'darwin' || process.platform === 'win32') ? 'lite' : 'standard';
  const sizesOf = forKind ?? kind;
  // Before sizes were kept per engine (no `kinds` yet), the flat ones belong to the engine in use.
  const r: Partial<Resources> = perKind && s.kinds ? (s.kinds[sizesOf] ?? {}) : sizesOf === kind ? s : {};
  return {
    cpus: int(r.cpus, 1, host.cpus, d.cpus),
    memoryGiB: int(r.memoryGiB, 1, Math.max(1, host.memoryGiB - 2), d.memoryGiB),
    diskGiB: int(r.diskGiB, 16, 2048, d.diskGiB),
    rosetta: host.rosetta && s.rosetta !== false,
    autoStart: s.autoStart !== false,
    keepRunning: s.keepRunning === true,
    kind,
    onDemand: isLinux && s.onDemand === true,
  };
}

/** Saves the settings; on a Mac the sizes go to the engine in use, and a switch leaves each engine's own sizes where they
 * were (the new one gets what it had, or its defaults). */
function saveConfig(next: EngineConfig, before = engineConfig()): void {
  const s = store.extra<Saved>(KEY) ?? {};
  if (!perKind) return store.setExtra(KEY, next);
  const kinds = { ...(s.kinds ?? { [before.kind]: pickRes(before) }) };
  if (next.kind === before.kind) kinds[next.kind] = pickRes(next);
  store.setExtra(KEY, { ...s, ...next, kinds });
  if (next.kind !== before.kind) store.setExtra(KEY, { ...s, ...next, kinds, ...pickRes(engineConfig()) });
}

/** A Mac engine whose sizes were never saved (the first switch to it) or whose disk is bigger than saved takes its VM's
 * own: the window then shows what the engine really has, and a change never asks Lima for a smaller disk. */
function adoptSizes(kind: EngineConfig['kind'], running: Resources | null): void {
  if (!perKind || !running) return;
  const s = store.extra<Saved>(KEY) ?? {};
  const c = engineConfig();
  // Settings from before per-engine sizes count as the engine in use's own (a change saved while it ran stays pending).
  const have = s.kinds ? s.kinds[kind] : kind === c.kind ? pickRes(c) : undefined;
  const sizes = have ? { ...pickRes(c), diskGiB: Math.max(c.diskGiB, running.diskGiB) } : pickRes(running);
  if (have && sizes.diskGiB === c.diskGiB) return;
  const kinds = { ...(s.kinds ?? {}), [kind]: sizes };
  store.setExtra(KEY, { ...s, kinds, ...(kind === c.kind ? sizes : {}) });
}

/** After a Reset the disk is gone: its saved size goes back to the default (and the slider's floor to 16 GB), so the next
 * start does not make the new disk as big as the old one had grown. CPUs and memory stay. */
function forgetDisk(kind: EngineConfig['kind']): void {
  if (!perKind) return;
  const s = store.extra<Saved>(KEY) ?? {};
  const kinds = { ...(s.kinds ?? {}), [kind]: { ...pickRes(engineConfig()), diskGiB: defaults().diskGiB } };
  store.setExtra(KEY, { ...s, kinds, ...(kind === engineConfig().kind ? { diskGiB: defaults().diskGiB } : {}) });
}

export class Engine {
  readonly backend: Backend = isWin ? new WslBackend() : isLinux ? new LinuxBackend() : engineConfig().kind === 'lite' ? new LiteBackend() : new LimaBackend();
  private task: TaskProgress | null = null;
  private abort: AbortController | null = null;
  private busy: 'starting' | 'stopping' | null = null;
  private last: BackendStatus | null = null;
  private dockerInfo: EngineState['docker'] = null;
  /** Called when anything the window shows changed. */
  onChange: (s: EngineState) => void = () => undefined;
  /** Docker answers now (after a start, or found running at launch). */
  onUp: () => void = () => undefined;

  constructor() {
    this.backend.onChange = () => void this.changed();
  }

  config(): EngineConfig {
    return engineConfig();
  }

  /** Is Docker answering? (cheap: one ping) */
  async up(): Promise<boolean> {
    // A sleeping Lite VM wakes on the first connection to its socket: asleep counts as not up, without a ping.
    if (this.backend.sleeping && (await this.backend.sleeping().catch(() => false))) return false;
    return docker.ping();
  }

  async state(): Promise<EngineState> {
    const b = await this.backend.status().catch((e): BackendStatus => ({ status: 'error', message: (e as Error).message, manager: '', dir: '', running: null }));
    this.last = b;
    if (b.running) adoptSizes(engineConfig().kind, { cpus: b.running.cpus, memoryGiB: b.running.memoryGiB, diskGiB: b.running.diskGiB });
    let status = this.busy ?? b.status;
    let message = this.task?.error ?? b.message;
    // Asleep (Lite / Linux on-demand, #106): a ping would wake it — the state comes from the manager alone.
    if (status === 'running' && this.backend.sleeping && (await this.backend.sleeping().catch(() => false))) {
      // keep what the backend said
    } else if (status === 'running') {
      const answers = await docker.ping();
      if (!answers) {
        status = 'starting';
        message = isLinux ? 'Docker Engine is up; it is not answering yet.' : 'The VM is up; Docker is not answering yet.';
        this.dockerInfo = null;
      } else if (!this.dockerInfo) {
        try {
          const [v, info] = await Promise.all([docker.connect(), docker.get<{ NCPU: number; MemTotal: number; OperatingSystem: string }>('/info')]);
          this.dockerInfo = { version: v.Version, apiVersion: v.ApiVersion, os: info.OperatingSystem, kernel: v.KernelVersion, arch: v.Arch, cpus: info.NCPU, memory: info.MemTotal };
        } catch {
          this.dockerInfo = null;
        }
      }
    } else this.dockerInfo = null;
    const c = engineConfig();
    const pending: string[] = [];
    if (b.running) {
      if (b.running.cpus !== c.cpus) pending.push(`CPUs ${b.running.cpus} → ${c.cpus}`);
      if (b.running.memoryGiB !== c.memoryGiB) pending.push(`memory ${b.running.memoryGiB} → ${c.memoryGiB} GB`);
      if (b.running.diskGiB < c.diskGiB) pending.push(`disk ${b.running.diskGiB} → ${c.diskGiB} GB`);
      if (host.rosetta && b.running.rosetta !== c.rosetta) pending.push(`Rosetta ${c.rosetta ? 'on' : 'off'}`);
    }
    let diskBytes: number | null = null;
    try {
      // Lima's sparse diffdisk (blocks in use); WSL's dynamically growing ext4.vhdx (its size is what it uses).
      const st = b.dir ? statSync(join(b.dir, isWin ? 'ext4.vhdx' : 'diffdisk')) : null;
      diskBytes = st ? (isWin ? st.size : st.blocks * 512) : null;
    } catch {
      diskBytes = null;
    }
    return {
      backend: this.backend.id,
      status,
      message,
      needs: b.needs ?? null,
      prereqs: b.prereqs ?? null,
      gpu: b.gpu ?? null,
      hung: b.hung ?? false,
      config: c,
      pending: b.status === 'running' || b.status === 'stopped' ? pending : [],
      host,
      diskMinGiB: Math.max(16, b.running?.diskGiB ?? 0),
      dockerHost: dockerHost(),
      docker: status === 'running' ? this.dockerInfo : null,
      vm: b.manager ? { manager: b.manager, dir: b.dir, diskBytes } : null,
      task: this.task,
      context: contextState(),
      cli: { installed: cliInstalled(), version: cliVersion(), dir: binDir(), inPath: await inPath().catch(() => false), otherDocker: otherDocker() },
    };
  }

  /**
   * Tells the window. Several can run at once (a step, the end of a start) and state() takes a while (the VM manager,
   * a ping): only the newest one's answer goes out, so an older "starting" never lands after "running".
   */
  private changeSeq = 0;
  private async changed(): Promise<void> {
    const n = ++this.changeSeq;
    const s = await this.state();
    if (n === this.changeSeq) this.onChange(s);
  }

  private progress(patch: Partial<TaskProgress>): void {
    if (!this.task) return;
    this.task = { ...this.task, ...patch };
    void this.changed();
  }

  /** Sets up what is missing and starts the engine; the steps show in the window. Resolves when Docker answers. */
  async start(): Promise<void> {
    if (this.busy) return;
    // DOCATZ_FAKE_NO_DOCKER (tests, Linux): the install runs although Docker answers.
    if (!process.env.DOCATZ_FAKE_NO_DOCKER && (await docker.ping())) return void this.changed();
    this.busy = 'starting';
    this.abort = new AbortController();
    const steps = [...this.backend.steps, ...(cliInstalled() ? [] : ['Install docker, compose and buildx'])];
    const installing = this.backend.id === 'system' && this.last?.status === 'missing';
    this.task = { kind: 'engine', title: installing ? 'Installing Docker Engine' : 'Starting the engine', steps, step: 0 };
    void this.changed();
    const signal = this.abort.signal;
    try {
      // The first start after a switch: take the VM's own sizes before starting it, or the defaults would grow its disk.
      const b = await this.backend.status().catch(() => null);
      if (b?.running) adoptSizes(engineConfig().kind, { cpus: b.running.cpus, memoryGiB: b.running.memoryGiB, diskGiB: b.running.diskGiB });
      await this.backend.start(engineConfig(), {
        step: (i, detail) => this.progress({ step: i, detail, fraction: undefined }),
        detail: (text, fraction) => this.progress({ detail: text, fraction }),
        signal,
      });
      for (let i = 0; i < 90 && !(await docker.ping()); i++) {
        if (signal.aborted) throw new Cancelled();
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!(await docker.ping())) throw new Error(`${isLinux ? 'Docker Engine' : 'The VM'} started, but Docker did not answer — see the engine log`);
      if (!cliInstalled()) {
        this.progress({ step: steps.length - 1, detail: undefined });
        await installCli((text, fraction) => this.progress({ detail: text, fraction }), signal);
      }
      // The context is made (never switched to without the user): docker --context docatz works at once.
      setContext(null);
      this.task = null;
      this.busy = null;
      this.dockerInfo = null;
      this.onUp();
    } catch (e) {
      const cancelled = e instanceof Cancelled || signal.aborted;
      this.task = { ...this.task!, error: cancelled ? undefined : (e as Error).message, cancelled, done: true };
      this.busy = null;
      if (cancelled) this.task = null;
      throw cancelled ? new Error('Cancelled') : e;
    } finally {
      this.abort = null;
      void this.changed();
    }
  }

  cancel(): void {
    this.abort?.abort();
  }

  /**
   * Found running at launch, not started by DoCatz: what a start sets up still has to be there — the `docatz` context
   * (DevCatz runs its gateways through it) and DoCatz's CLIs. Usual on Linux, where the system's Docker Engine starts
   * with the computer (#101).
   */
  async adopt(): Promise<void> {
    setContext(null);
    if (!cliInstalled() && !this.task) await this.installCli().catch((e) => console.warn('docker CLI:', (e as Error).message));
  }

  /** Windows: installs WSL (one administrator prompt); the state then asks for a restart. */
  async setupWsl(): Promise<void> {
    if (this.busy || this.task || !this.backend.installPrerequisite) return;
    this.abort = new AbortController();
    this.task = { kind: 'engine', title: 'Installing WSL', steps: ['Approve Windows’ administrator prompt', 'Install WSL 2 and Virtual Machine Platform (a few minutes)', 'Restart Windows to finish'], step: 0 };
    void this.changed();
    try {
      await this.backend.installPrerequisite({
        step: (i, detail) => this.progress({ step: i, detail }),
        detail: (text, fraction) => this.progress({ detail: text, fraction }),
        signal: this.abort.signal,
      });
      // Done: the state now asks for the restart (needs: 'restart'), with why.
      this.task = null;
    } catch (e) {
      const cancelled = (e as Error).message === 'Cancelled';
      this.task = cancelled ? null : { ...this.task!, error: (e as Error).message, done: true };
      if (!cancelled) throw e;
    } finally {
      this.abort = null;
      void this.changed();
    }
  }

  async stop(): Promise<void> {
    if (this.busy) return;
    this.busy = 'stopping';
    void this.changed();
    try {
      await this.backend.stop();
    } finally {
      this.busy = null;
      this.dockerInfo = null;
      void this.changed();
    }
  }

  /**
   * Windows (TODO #5): the disk gives back what Linux freed — trimmed while it runs, then stopped, compacted (one
   * administrator prompt) and started again if it was running. The sizes before and after, in bytes.
   */
  async compact(): Promise<{ before: number; after: number }> {
    if (!this.backend.compact) throw new Error('Compacting the disk is for Windows');
    if (this.busy) throw new Error('The engine is busy: try again when it has finished');
    const disk = () => (this.last?.dir ? statSync(join(this.last.dir, 'ext4.vhdx')).size : 0);
    await this.state();
    const before = disk();
    const wasUp = await this.up();
    if (wasUp) {
      await this.backend.trim?.().catch(() => undefined);
      await this.stop();
    }
    this.busy = 'stopping';
    void this.changed();
    try {
      await this.backend.compact();
    } finally {
      this.busy = null;
      void this.changed();
      if (wasUp) void this.start().catch(() => undefined);
    }
    return { before, after: disk() };
  }

  /**
   * Windows: WSL stopped answering (the relay saw it). `wsl --shutdown` ends every distro and WSL's VM, then the engine
   * starts again. Asked for in a dialog first (index.ts): other distros close too.
   */
  async restartWsl(): Promise<void> {
    if (!this.backend.restartWsl) throw new Error('Restarting WSL is for Windows');
    if (this.busy) throw new Error('The engine is busy: try again when it has finished');
    this.busy = 'stopping';
    void this.changed();
    try {
      await this.backend.restartWsl();
    } finally {
      this.busy = null;
      void this.changed();
    }
    // WSL's service takes a few seconds to be gone before a new VM can start.
    await new Promise((r) => setTimeout(r, 5000));
    await this.start();
  }

  /** Linux: the GPU's container toolkit (one password); Docker Engine restarts with its `nvidia` driver. */
  async installGpu(): Promise<void> {
    if (!this.backend.installGpu) throw new Error('Setting up the GPU is for Linux; on Windows DoCatz does it by itself');
    await this.backend.installGpu();
    void this.changed();
  }

  /** Stop, apply the settings saved while it ran (pending), start. */
  async restart(): Promise<void> {
    await this.stop();
    await this.backend.configure(engineConfig());
    await this.start();
  }

  async reset(confirm: string): Promise<void> {
    if (confirm.trim().toLowerCase() !== 'reset') throw new Error('Type reset to confirm');
    this.cancel();
    this.busy = 'stopping';
    void this.changed();
    try {
      await this.backend.reset();
      forgetDisk(engineConfig().kind);
    } finally {
      this.busy = null;
      this.task = null;
      this.dockerInfo = null;
      void this.changed();
    }
  }

  async configure(patch: Partial<EngineConfig>): Promise<EngineState> {
    // Linux: on-demand Docker changes the system's setup first (one password prompt); cancelled = nothing saved.
    if (typeof patch.onDemand === 'boolean' && patch.onDemand !== engineConfig().onDemand) {
      if (!this.backend.setOnDemand) throw new Error('Starting Docker only when it is used is for Linux');
      await this.backend.setOnDemand(patch.onDemand);
    }
    const before = engineConfig();
    // A disk never shrinks (Lima and Lite only grow one): below the VM's own size keeps that size.
    const floor = this.last?.running?.diskGiB ?? 0;
    const next = { ...before, ...patch, ...(patch.diskGiB !== undefined && patch.kind === undefined ? { diskGiB: Math.max(patch.diskGiB, floor) } : {}) };
    saveConfig(next, before);
    // A stopped VM takes the values now; a running one at its next start (the window lists them as pending).
    if (this.last?.status !== 'running' && (patch.cpus !== undefined || patch.memoryGiB !== undefined || patch.diskGiB !== undefined || patch.rosetta !== undefined)) await this.backend.configure(engineConfig());
    return this.state();
  }

  async installCli(): Promise<void> {
    this.abort = new AbortController();
    this.task = { kind: 'cli', title: 'Installing docker, compose and buildx', steps: ['Download and install'], step: 0 };
    void this.changed();
    try {
      await installCli((text, fraction) => this.progress({ detail: text, fraction }), this.abort.signal);
      this.task = null;
    } catch (e) {
      this.task = { ...this.task!, error: (e as Error).message, done: true };
      throw e;
    } finally {
      this.abort = null;
      void this.changed();
    }
  }

  async setPath(on: boolean): Promise<EngineState> {
    await setPath(on);
    return this.state();
  }

  async setContext(use: boolean): Promise<EngineState> {
    setContext(use);
    return this.state();
  }

  log(): Promise<string> {
    return this.backend.log();
  }

  dispose(): void {
    this.cancel();
    this.backend.dispose();
  }
}
