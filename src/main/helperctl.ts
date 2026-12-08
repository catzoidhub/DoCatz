import { app } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { EngineConfig, EngineState } from '@shared/types';
import type { EngineLike } from './enginehost';
import { HELPER_PROTOCOL, HelperClient } from './helperproto';
import { isLinux, isMac, isWin } from './platform';

/**
 * DoCatz's side of the engine helper (#107): starting it (a per-user launchd agent on macOS; on Windows a detached process
 * plus a Run entry for login; on Linux a detached process until its login item lands), checking its version, stopping it, and RemoteEngine — the
 * Engine's methods answered by the helper over the control channel, so the rest of DoCatz uses one shape either way.
 */

const LABEL = 'tech.catzoid.docatz.engine';
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const helperScript = () => join(app.getAppPath(), 'out', 'helper', 'index.js');
const logFile = () => join(app.getPath('userData'), 'logs', 'helper.log');

/** Which helper build this DoCatz carries: a hash of out/helper/index.js, so a rebuilt DoCatz of the same version replaces it too. */
let build = '';
function helperBuild(): string {
  if (!build) {
    try {
      build = createHash('sha256').update(readFileSync(helperScript())).digest('hex').slice(0, 16);
    } catch {
      build = app.getVersion();
    }
  }
  return build;
}

function helperEnv(): Record<string, string> {
  return {
    DOCATZ_HELPER_BUILD: helperBuild(),
    ELECTRON_RUN_AS_NODE: '1',
    DOCATZ_USERDATA: app.getPath('userData'),
    DOCATZ_VERSION: app.getVersion(),
    DOCATZ_PACKAGED: app.isPackaged ? '1' : '0',
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    ...(process.env.DOCATZ_HOME ? { DOCATZ_HOME: process.env.DOCATZ_HOME } : {}),
    // Lite from a local docatz-engine build until its release (engine/lite.ts).
    ...(process.env.DOCATZ_LITE_LOCAL ? { DOCATZ_LITE_LOCAL: process.env.DOCATZ_LITE_LOCAL } : {}),
  };
}

const xml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function plist(): string {
  const env = Object.entries(helperEnv())
    .map(([k, v]) => `      <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array><string>${xml(process.execPath)}</string><string>${xml(helperScript())}</string></array>
    <key>EnvironmentVariables</key>
    <dict>
${env}
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>ProcessType</key><string>Background</string>
    <key>StandardOutPath</key><string>${xml(logFile())}</string>
    <key>StandardErrorPath</key><string>${xml(logFile())}</string>
  </dict>
</plist>
`;
}

const launchctl = (...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => execFile('launchctl', args, { timeout: 20_000 }, (e, stdout, stderr) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` })));
const domain = () => `gui/${userInfo().uid}`;

/**
 * Windows' login item (#107): a value under HKCU\…\Run that starts DoCatz.exe with `--docatz-engine-helper` — per user, no
 * administrator. A Run entry cannot carry the helper's environment (ELECTRON_RUN_AS_NODE …), so that DoCatz starts the
 * helper and leaves at once, before any window (startHelperFromLogin). Written each time the helper starts, so a moved
 * or updated DoCatz is the one it runs.
 */
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'DoCatz Engine';
export const LOGIN_FLAG = '--docatz-engine-helper';
const reg = (...args: string[]) => new Promise<number>((resolve) => execFile('reg.exe', args, { timeout: 15_000, windowsHide: true }, (e) => resolve(e ? 1 : 0)));
function runCommand(): string {
  // A development run is electron.exe with the app folder first.
  const parts = app.isPackaged ? [process.execPath, LOGIN_FLAG] : [process.execPath, app.getAppPath(), LOGIN_FLAG];
  return parts.map((p) => (p.startsWith('--') ? p : `"${p}"`)).join(' ');
}
const writeLoginItem = () => reg('add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', runCommand(), '/f');
const removeLoginItem = () => reg('delete', RUN_KEY, '/v', RUN_VALUE, '/f');
let loginItemSeen: boolean | null = null;

/**
 * Linux's login item (#107): a systemd user unit, ~/.config/systemd/user/docatz-engine.service, enabled (starts at login)
 * and started now — systemd keeps the helper apart from DoCatz, as launchd does on macOS. Written each time the helper
 * starts. An AppImage is mounted under /tmp only while something runs from it and its AppRun puts --no-sandbox before
 * every argument (Node refuses it): the unit keeps `<AppImage> --appimage-mount` open for the helper's life and runs
 * the mounted docatz as Node itself. The .deb and a development run start their binary and script directly.
 */
const UNIT = 'docatz-engine.service';
const unitPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', UNIT);
const systemctlUser = (...args: string[]) => new Promise<number>((resolve) => execFile('systemctl', ['--user', ...args], { timeout: 30_000 }, (e) => resolve(e ? 1 : 0)));
/** A systemd unit value: `$` doubled (systemd expands $VAR), quoted. */
const unitQuote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$')}"`;
function unitFile(): string {
  const env = Object.entries(helperEnv())
    .map(([k, v]) => `Environment=${unitQuote(`${k}=${v}`)}`)
    .join('\n');
  const appImage = process.env.APPIMAGE;
  const exec = appImage
    ? // bash keeps the AppImage mounted (coproc) while the helper runs from it, and lets it go when the helper ends.
      `/bin/bash -c ${unitQuote('coproc M { exec "$1" --appimage-mount; }; read -r D <&"${M[0]}" || exit 1; trap \'kill "$M_PID"\' EXIT; "$D/docatz" "$D/resources/app.asar/out/helper/index.js"')} docatz-engine ${unitQuote(appImage)}`
    : `${unitQuote(process.execPath)} ${unitQuote(helperScript())}`;
  return `[Unit]
Description=DoCatz engine helper (keeps the engine, container domains and database ports running)

[Service]
Type=simple
${env}
ExecStart=${exec}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

/** Linux: the unit written, enabled and (re)started; false when there is no systemd user session (the caller spawns it). */
async function launchLinuxUnit(): Promise<boolean> {
  if ((await systemctlUser('--version')) !== 0) return false;
  mkdirSync(join(unitPath(), '..'), { recursive: true });
  writeFileSync(unitPath(), unitFile());
  await systemctlUser('daemon-reload');
  await systemctlUser('enable', UNIT);
  return (await systemctlUser('restart', UNIT)) === 0;
}

/** Starts the helper as its own process (Windows, Linux), with the environment it runs in. */
function spawnHelper(): void {
  mkdirSync(join(app.getPath('userData'), 'logs'), { recursive: true });
  const child = spawn(process.execPath, [helperScript()], { env: { ...process.env, ...helperEnv() }, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

/** DoCatz started by the login item: the helper starts (it leaves by itself when one already answers); no window. */
export function startHelperFromLogin(): void {
  spawnHelper();
}

/** Starts the helper: the launchd agent (written each time, so a moved or updated DoCatz is the one it runs) or a detached process. */
async function launch(): Promise<void> {
  mkdirSync(join(app.getPath('userData'), 'logs'), { recursive: true });
  if (isMac) {
    mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(plistPath(), plist());
    await launchctl('bootout', `${domain()}/${LABEL}`);
    const r = await launchctl('bootstrap', domain(), plistPath());
    if (r.code !== 0) await launchctl('kickstart', '-k', `${domain()}/${LABEL}`);
    return;
  }
  if (isWin) loginItemSeen = (await writeLoginItem()) === 0;
  if (isLinux && (await launchLinuxUnit())) return;
  spawnHelper();
}

/** Connects to a running helper of this version, else (re)starts it and waits up to 20 s. */
export async function ensureHelper(client: HelperClient): Promise<void> {
  if (await client.connect()) {
    const v = await client.call<{ version: string; protocol: number; build?: string }>('helper.version').catch(() => null);
    if (v && v.version === app.getVersion() && v.protocol === HELPER_PROTOCOL && v.build === helperBuild()) return;
    // An older (or newer) helper: it goes, the engine itself keeps running on macOS (Lima's VM is not its child).
    await client.call('helper.quit', false).catch(() => undefined);
    client.close();
    await new Promise((r) => setTimeout(r, 800));
  }
  await launch();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await client.connect(1000)) return;
  }
  throw new Error(`The engine helper did not start (see ${logFile()})`);
}

/** Stops the helper for good: no restart by launchd, nothing at login. `stopEngine` also stops the VM / dockerd. */
export async function removeHelper(stopEngine: boolean): Promise<void> {
  const c = new HelperClient();
  if (await c.connect()) {
    await c.call('helper.quit', stopEngine).catch(() => undefined);
    c.close();
  }
  if (isMac) {
    await launchctl('bootout', `${domain()}/${LABEL}`);
    rmSync(plistPath(), { force: true });
  }
  if (isWin) {
    await removeLoginItem();
    loginItemSeen = false;
  }
  if (isLinux && existsSync(unitPath())) {
    await systemctlUser('disable', '--now', UNIT);
    rmSync(unitPath(), { force: true });
    await systemctlUser('daemon-reload');
  }
}

export const helperInstalled = (): boolean => (isMac ? existsSync(plistPath()) : isWin ? loginItemSeen === true : existsSync(unitPath()));

/** The Engine, answered by the helper. Its state changes arrive as the helper's `engine` events. */
export class RemoteEngine implements EngineLike {
  onChange: (s: EngineState) => void = () => undefined;
  onUp: () => void = () => undefined;
  /** The VM's disk gives freed space back (after a prune): done by the helper, which owns the VM. */
  readonly backend = { trim: () => this.client.call<void>('engine.trim'), sleeping: () => this.client.call<boolean>('engine.sleeping').catch(() => false) };
  private wasUp = false;
  constructor(private client: HelperClient) {}

  /** An `engine` event from the helper. */
  changed(s: EngineState): void {
    this.onChange(s);
    const up = s.status === 'running';
    if (up && !this.wasUp) this.onUp();
    this.wasUp = up;
  }

  private call<T>(m: string, ...a: unknown[]): Promise<T> {
    return this.client.call<T>(`engine.${m}`, ...a);
  }
  up = () => this.call<boolean>('up').catch(() => false);
  state = () => this.call<EngineState>('state');
  start = () => this.call<void>('start');
  stop = () => this.call<void>('stop');
  restart = () => this.call<void>('restart');
  compact = () => this.call<{ before: number; after: number }>('compact');
  installGpu = () => this.call<void>('installGpu');
  restartWsl = () => this.call<void>('restartWsl');
  reset = (confirm: string) => this.call<void>('reset', confirm);
  configure = (patch: Partial<EngineConfig>) => this.call<EngineState>('configure', patch);
  cancel = () => void this.call('cancel').catch(() => undefined);
  adopt = () => this.call<void>('adopt');
  setupWsl = () => this.call<void>('setupWsl');
  log = () => this.call<string>('log');
  setContext = (use: boolean) => this.call<EngineState>('setContext', use);
  installCli = () => this.call<void>('installCli');
  setPath = (on: boolean) => this.call<EngineState>('setPath', on);
  dispose = () => this.client.close();
}
