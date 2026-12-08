import type { EngineBackendId, EngineConfig, EngineGpu, EnginePrereqs, EngineStatus } from '@shared/types';

/**
 * The VM layer behind one interface (DoCatz TODO #1 / #29): Lima on Apple's Virtualization.framework on macOS, a
 * WSL2 distro on Windows. Everything above it (the Docker API client, the app) only sees a socket. A later own helper
 * on Virtualization.framework would be one more Backend.
 */

export interface BackendStatus {
  status: EngineStatus;
  message: string;
  /** The VM manager's name and version (Lima 2.2.1, WSL 2.4.13). */
  manager: string;
  /** The VM's folder on the host. */
  dir: string;
  /** What the VM runs with now (null: not created). */
  running: { cpus: number; memoryGiB: number; diskGiB: number; rosetta: boolean } | null;
  /** What the computer needs first (Windows: WSL installed, then a restart). */
  needs?: 'install-wsl' | 'restart' | null;
  /** Windows: what the engine stands on, checked one by one. */
  prereqs?: EnginePrereqs;
  /** The GPU containers can use, when there is one. */
  gpu?: EngineGpu | null;
  /** Windows: WSL stopped answering (Docker requests through the relay got no byte back); Restart WSL is offered. */
  hung?: boolean;
}

/** A step of a setup / start, for the progress shown in the window. */
export interface StepReporter {
  step(index: number, detail?: string): void;
  detail(text: string, fraction?: number): void;
  signal: AbortSignal;
}

export interface Backend {
  readonly id: EngineBackendId;
  /** The steps start() reports, in order (the window shows them all). */
  readonly steps: string[];
  status(): Promise<BackendStatus>;
  /** Downloads what is missing, creates the VM when there is none, starts it and waits for Docker's socket. */
  start(config: EngineConfig, r: StepReporter): Promise<void>;
  stop(): Promise<void>;
  /** Deletes the VM and its disk. */
  reset(): Promise<void>;
  /** Hands the disk space the VM freed back to the computer, now rather than at the VM's weekly trim. */
  trim?(): Promise<void>;
  /** Windows: shrinks the stopped distro's ext4.vhdx to what it holds (administrator: diskpart). */
  compact?(): Promise<void>;
  /** Windows: `wsl --shutdown` (every distro on the PC), for a WSL that stopped answering; the engine starts again after. */
  restartWsl?(): Promise<void>;
  /** Set by the engine: the backend's own state changed between refreshes (WSL stopped or started answering). */
  onChange?: () => void;
  /** Raises file events inside the VM for these folders (the mounts of the running containers). */
  watchMounts?(folders: string[]): void;
  /** Applies CPU / memory / disk / Rosetta to a stopped VM (some need a restart, the window says which). */
  configure(config: EngineConfig): Promise<void>;
  /** Installs what the computer needs first (Windows: WSL, through one administrator prompt). */
  installPrerequisite?(r: StepReporter): Promise<void>;
  /** The VM manager's log, for problems. */
  log(): Promise<string>;
  /**
   * Idle sleep (Lite, TODO #106): the VM stops but keeps the Docker socket, and the first connection to it wakes it.
   * While asleep nothing here may touch that socket (a ping would wake it): `sleeping()` answers from the VM manager.
   */
  sleeping?(): Promise<boolean>;
  /** Whether idle sleep applies now (Linux: only with on-demand Docker on). Missing = always. */
  canSleep?(): boolean;
  /** Linux: turns on-demand Docker on or off in the system (socket activation, the idle stop's permission). */
  setOnDemand?(on: boolean): Promise<void>;
  /** Linux: sets up the GPU's container toolkit (one password), so `--gpus all` reaches it. */
  installGpu?(): Promise<void>;
  /** `maxConnections`: the Docker connections DoCatz itself holds (its events stream); more open = someone is using it, refused. */
  sleep?(maxConnections?: number): Promise<void>;
  /** Stops anything DoCatz itself keeps running for the engine (Windows: the relay) when DoCatz quits. */
  dispose(): void;
}
