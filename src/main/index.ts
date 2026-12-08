import { app, clipboard, dialog, ipcMain, Notification, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { binDir } from './paths';
import { isLinux, isWin } from './platform';
import { runInLinuxTerminal } from './linuxterm';
import { offerAppImageInstall, relaunchAppImage } from './appimage';
import { messageBox, openDialog, saveDialog } from './dialogs';
import { createWriteStream, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Duplex } from 'node:stream';
import { API_METHODS, type DcContainer, type DcRun, type DoCatzApi, type SiblingApp, type TaskProgress } from '@shared/types';
import { AskAi } from './ai';
import { buildDetail, buildLogs, listBuilds, removeBuild } from './builds';
import { composeEnvironmentKeys, envCreate, ownServices, envRead, envRemove, envSetLocked, envState, envWrite, expectedEnv } from './envs';
import { MCATZP_TARGETS } from '@catzoid/mcatzp-host';
import { Mcatzp } from './mcatzp';
import * as mcatzpSetup from './mcatzp/install';
import { listDatabases } from './dbservices';
import { migrate, migrateInventory, migrateSources } from './migrate';
import { exportImages, importImages, readImageArchive } from './imagefile';
import { exportVolume, importVolume, readArchive, volumeWriters } from './volumefile';
import { apiSource, serviceSpec } from './apisource';
import { dialcatzMocks } from './dialcatz';
import { socketLinkOf } from './sockets';
import { removeContext, setPath as setCliPath } from './cli';
import { findCatzoidApp, installCatzoidApp, installedVersion, installSteps, openCatzoidApp, platformId, siteAsset } from './companion';
import { DockerError } from './docker/client';
import * as ops from './docker/ops';
import { EngineHost } from './enginehost';
import { engineConfig } from './engine';
import { setWslMemory, wslMemory } from './engine/wslconfig';
import { liteThirdParty } from './engine/lite';
import { mainLog, startMainLog } from './mainlog';
import { HelperClient } from './helperproto';
import { ensureHelper, LOGIN_FLAG, removeHelper, RemoteEngine, startHelperFromLogin } from './helperctl';
import { bridgeWrittenByHelper, forwardBridgeMcatzp, writeBridge } from './bridge';
import { devcatzGateways } from './gateways';
import { Reporter } from './reporter';
import { run } from './proc';
import { projects, Runs } from './runs';
import { projectPrefs, setProjectPrefs } from './prefs';
import { applySettings, migrateToShared, setAiKey, setSettings, settings } from './settings';
import { browsersState, openWeb, refreshBrowsers } from './browsers';
import { siteBase } from './shared';
import { DocatzTray } from './tray';
import { uninstallPlan, uninstallRun } from './uninstall';
import { installId, Updater } from './updater';
import { Reviews } from './reviews';
import { HeardFrom } from './heardfrom';
import { K8s } from './k8s';
import { appMenuPopup, applyMenu, mainWindow, menuKey, menuShortcuts, onWindowClosed, openWindow, setQuitHandler, setUpdateLabel } from './window';

/**
 * DoCatz — a fast, light Docker engine and container manager, the fourth Catzoid app. Standalone; next to DevCatz,
 * DBCatz and DialCatz it shares the theme, the AI connection, the site address and the domains, and publishes its
 * containers in bridge.json. Links:
 *   docatz://open[?site=<DevCatz site id>]               the window (Containers)
 *   docatz://container/<name>                            a container's page
 *   docatz://compose?path=<file>[&site=<DevCatz site>]   that compose project: its containers when it runs, and the
 *                                                        compose file ready to Up / rebuild (never run by the link)
 *   docatz://gateways?kind=<k> / docatz://services?kind=<k>  a DevCatz service in its group
 *   docatz://engine[?action=start]                       the Engine page; `start` starts a stopped engine (for DevCatz)
 *   docatz://mocks?workspace=<id>&collection=<id>        a DialCatz mock of a project: its API container's page
 */

// The engine, the proxy, the list and bridge.json (#107): in this process, or — "Keep the engine running after
// DoCatz quits" — in the engine helper, which this process then only asks (RemoteEngine) and listens to.
const helperMode = engineConfig().keepRunning;
// With the helper on, the helper alone writes bridge.json (this process forwards its MCatzP entry once connected).
if (helperMode) bridgeWrittenByHelper();
const helper = helperMode ? new HelperClient() : null;
const remote = helper ? new RemoteEngine(helper) : null;
const host = new EngineHost(remote ? { engine: remote, serving: false } : {});
const engine = host.engine;
const domains = host.domains;
const runs = new Runs();
const updater = new Updater();
const reviews = new Reviews();
const heard = new HeardFrom();
const k8s = new K8s();
k8s.naming = () => domains.naming();
// LoadBalancer Services follow the cluster onto 127.0.0.1 (k8s.ts); only while a cluster runs.
/** Nothing about the cluster may touch the socket of a sleeping engine (it would wake it). */
// Asleep, or on its way to sleep (the host's own word: the backend still says running then): nothing may touch Docker.
const engineAsleep = async () => host.dozing() || (await host.engine.backend.sleeping?.().catch(() => false)) === true;
setInterval(() => void engineAsleep().then((a) => (a ? undefined : k8s.syncPublished())).catch(() => undefined), 10_000);
k8s.onChange = () => void engineAsleep().then((a) => k8s.state(a)).then((s) => send('app:k8s', s)).catch(() => undefined);
const reporter = new Reporter();
const tray = new DocatzTray({
  open: (route) => openWindow(route),
  start: () => void engine.start().catch((e) => console.warn('engine start:', (e as Error).message)),
  stop: () => void engine.stop().catch((e) => console.warn('engine stop:', (e as Error).message)),
  quit: () => void quitFromUser(),
});
let containers: DcContainer[] = [];
const ai = new AskAi({ containers: () => ops.listContainers(domains.urlFor), container: (id) => ops.containerDetail(id, domains.urlFor), engine: () => engine.state() });

const send = (channel: string, payload: unknown) => mainWindow()?.webContents.send(channel, payload);

// ---------------------------------------------------------------- the list, kept fresh by engine events

const refresh = () => host.refresh();
host.projects = () => projects();
host.onList = (list) => {
  containers = list;
  send('app:changed', null);
  void engine.state().then((s) => tray.update(s, containers)).catch(() => tray.update(null, containers));
};
let engineWas = '';
host.onEngine = (s) => {
  // The engine just came up: the cluster follows where Docker could not start it itself (k8s.resume).
  if (s.status === 'running' && engineWas !== 'running') void k8s.resume().catch((e) => console.warn('kubernetes resume:', (e as Error).message));
  engineWas = s.status;
  send('app:engine', s);
  tray.update(s, containers);
};
host.onDomains = (d) => send('app:domains', d);
/** The latest compose runs and pulls, for MCatzP's list_runs. */
const recentRuns = new Map<string, DcRun>();
runs.onChange = (r) => {
  recentRuns.delete(r.token);
  recentRuns.set(r.token, r);
  if (recentRuns.size > 20) recentRuns.delete(recentRuns.keys().next().value!);
  send('app:run', r);
};

// ---------------------------------------------------------------- logs and terminals

const follows = new Map<string, () => void>();
const terms = new Map<string, { socket: Duplex; exec: string }>();
let termSeq = 0;

// ---------------------------------------------------------------- links

function handleLink(raw: string): void {
  try {
    const u = new URL(raw);
    if (u.hostname === 'container') {
      const name = decodeURIComponent(u.pathname.replace(/^\//, ''));
      if (!/^[\w.-]{1,200}$/.test(name)) throw new Error('bad container name');
      return openWindow(`containers/${name}`);
    }
    // DevCatz's "Open in DoCatz" for one of its services: docatz://gateways?kind=<kind> (a gateway) or
    // docatz://services?kind=<kind> (Typesense, Sonic, Sockudo, #62) — the DevCatz Services group in Containers.
    if (u.hostname === 'gateways' || u.hostname === 'services') {
      const kind = u.searchParams.get('kind') ?? u.pathname.replace(/^\//, '');
      if (kind && !/^[a-z0-9-]{1,30}$/.test(kind)) throw new Error('bad service kind');
      return openWindow(kind ? `${u.hostname}/${kind}` : u.hostname);
    }
    // DevCatz starting the engine it runs its gateways on: docatz://engine?action=start brings DoCatz's Engine page up
    // and starts it when stopped (launching DoCatz.exe again did nothing while it ran; DevCatz, 2026-11-10). Starting is
    // all a link can do — stop / restart / reset stay in the window.
    if (u.hostname === 'engine') {
      const action = u.searchParams.get('action');
      if (action && action !== 'start') throw new Error('unknown engine action');
      openWindow('engine');
      // Only a stopped engine: never an install (WSL, Docker Engine, its download) from a link — the window offers that.
      if (action === 'start')
        void engine
          .state()
          .then((s) => (s.status === 'stopped' || s.status === 'error' ? engine.start() : undefined))
          .catch((e) => console.warn('engine start from a link:', (e as Error).message));
      return;
    }
    // DialCatz's "Open in DoCatz" for one of its mocks: docatz://mocks?workspace=<id>&collection=<id> — the API
    // container's page, where the mock is listed (src/main/dialcatz.ts).
    if (u.hostname === 'mocks') {
      const ws = u.searchParams.get('workspace') ?? '';
      const col = u.searchParams.get('collection') ?? '';
      if (!/^[\w-]{1,64}$/.test(ws) || !/^[\w-]{1,64}$/.test(col)) throw new Error('bad mock ids');
      return openWindow(`mocks/${ws}/${col}`);
    }
    if (u.hostname === 'compose') {
      const path = u.searchParams.get('path') ?? '';
      if (!/\.(ya?ml)$/i.test(path) || path.length > 1000 || /[\u0000-\u001f]/.test(path)) throw new Error('bad compose path');
      return openWindow(`compose/${encodeURIComponent(path)}`);
    }
    openWindow('containers');
  } catch (e) {
    console.warn(`docatz link ignored: ${raw} (${(e as Error).message})`);
    openWindow();
  }
}

// exit, not quit: quit() lets this second process reach whenReady and flash a window of its own before it ends (on Linux
// a docatz:// link starts one; found by DBCatz, 2026-11-10). The running DoCatz gets the link through second-instance.
// Windows' login item (#107): DoCatz.exe --docatz-engine-helper starts the engine helper and leaves at once — no lock,
// no window. With the helper switched off since, it does nothing (the entry is removed when it is switched off).
// Chromium's HTTP cache (userData/Cache) has no useful size limit of its own; downloads that still pass through it,
// such as electron-updater's, are held to 64 MB.
app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
if (process.argv.includes(LOGIN_FLAG)) {
  if (helperMode) startHelperFromLogin();
  app.exit(0);
} else if (!app.requestSingleInstanceLock()) app.exit(0);
else startMainLog(app);
app.on('second-instance', (_e, argv) => {
  const link = argv.find((a) => a.startsWith('docatz://'));
  if (link) handleLink(link);
  else openWindow();
});
app.on('open-url', (e, url) => {
  e.preventDefault();
  if (app.isReady()) handleLink(url);
  else app.once('ready', () => handleLink(url));
});
app.on('activate', () => openWindow());
// The engine and the menu bar stay when the window closes; Quit ends DoCatz (macOS keeps the VM running).
app.on('window-all-closed', () => undefined);
/**
 * Restarts DoCatz (the helper switched, Standard ⇄ Lite). An AppImage runs from a /tmp mount that goes with this process:
 * relaunching that path brought nothing back (Linux VM, 2026-11-18) — the AppImage file itself is started instead.
 */
/**
 * DoCatz's own Quit (the ☰ menu's Exit / Ctrl+Q, the tray): a Linux .deb update that was downloaded installs first (one
 * password). Never from 'before-quit': Electron turns a SIGTERM (logout, shutdown) into one on Linux.
 */
async function quitFromUser(): Promise<void> {
  await updater.installOnQuitDeb();
  app.quit();
}

/**
 * Third-party licences (Catzoid #66): the app's own list; with the Lite engine in use on a Mac its guest's list follows
 * (Alpine packages, the kernel and where its source is, Docker — #106), in one file written next to DoCatz's data.
 */
function licencesFile(): string {
  const own = app.isPackaged ? join(process.resourcesPath, 'third-party-licenses.txt') : join(app.getAppPath(), 'resources', 'third-party-licenses.txt');
  const guest = process.platform === 'darwin' && engineConfig().kind === 'lite' ? liteThirdParty() : null;
  if (!guest) return own;
  try {
    const file = join(app.getPath('userData'), 'third-party-licenses.txt');
    const rule = '='.repeat(100);
    writeFileSync(file, `${readFileSync(own, 'utf8').trimEnd()}\n\n\n${rule}\nThe Lite engine's Linux guest (DoCatz Engine, downloaded when Lite is in use)\n${rule}\n\n${readFileSync(guest, 'utf8').trim()}\n`);
    return file;
  } catch {
    return own;
  }
}

function relaunchDoCatz(extra: string[] = []): void {
  if (process.env.APPIMAGE) relaunchAppImage(process.env.APPIMAGE);
  else app.relaunch(extra.length ? { args: [...process.argv.slice(1).filter((a) => !extra.includes(a)), ...extra] } : undefined);
}

/** DoCatz is quitting or installing an update: the helper is not started again when its channel closes. */
let leaving = false;
app.on('before-quit', () => {
  leaving = true;
  if (updater.get().status === 'downloaded') mainLog(`update ${updater.get().version ?? ''} downloaded: it installs as DoCatz quits`);
  mcatzp?.quit();
  for (const stop of follows.values()) stop();
  for (const t of terms.values()) t.socket.destroy();
  host.stopWatching();
  domains.stop();
  // Windows, "Install when I quit": the installer that runs now replaces DoCatz.exe, which the helper runs too.
  if (process.platform === 'win32' && helper?.connected && updater.get().status === 'downloaded') void helper.call('helper.quit', false).catch(() => undefined);
  // With the helper the engine, the proxy and bridge.json stay (#107); RemoteEngine only closes the channel.
  engine.dispose();
  // Windows without the helper: dockerd and the engine's pipe end with DoCatz — bridge.json says so, rather than
  // `engine: running` for an engine nobody answers for (DevCatz, MARK-7, 2026-12-03).
  if (process.platform === 'win32' && !helper) writeBridge([], 'stopped', { httpsPort: domains.httpsPort, httpPort: domains.httpPort });
  tray.destroy();
});

/**
 * "Keep the engine running after DoCatz quits" turned on or off (#107, beta): the engine's side moves between this
 * process and the helper, so DoCatz restarts once. On: this process lets go of the proxy and ports, the helper starts
 * and takes them (on macOS the VM itself keeps running; on Windows dockerd starts again inside the helper). Off: the
 * helper goes (the engine keeps running on macOS) and DoCatz runs it again itself.
 */
async function switchHelper(on: boolean): Promise<void> {
  const r = await messageBox(mainWindow(), {
    type: 'info',
    buttons: ['Restart DoCatz', 'Later'],
    defaultId: 0,
    cancelId: 1,
    message: on ? 'The engine will keep running after DoCatz quits' : 'The engine will run inside DoCatz again',
    detail: on
      ? 'DoCatz restarts once to hand the engine, its domains and ports to a small background helper. Containers keep running.'
      : 'DoCatz restarts once to take the engine back from the background helper. Quitting DoCatz then stops the domains and ports again.',
  });
  if (r.response !== 0) return;
  if (on) {
    host.stopWatching();
    domains.stop();
    // Windows: dockerd is DoCatz's child — it ends here and starts again in the helper.
    if (process.platform === 'win32') engine.dispose();
    await ensureHelper(new HelperClient()).catch((e) => console.warn('engine helper:', (e as Error).message));
  } else {
    await removeHelper(false);
  }
  relaunchDoCatz();
  app.exit(0);
}

/**
 * Standard ⇄ Lite (#106, beta). Each engine keeps its own disk (its containers, images, volumes): the one in use stops,
 * the choice is saved and DoCatz restarts on the other (with the helper on, the helper restarts too). Move from another
 * Docker (#11) brings images and volumes across afterwards.
 */
async function switchEngine(kind: 'standard' | 'lite'): Promise<void> {
  const r = await messageBox(mainWindow(), {
    type: kind === 'lite' ? 'warning' : 'info',
    buttons: [kind === 'lite' ? 'Switch to Lite' : 'Switch to Standard', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: kind === 'lite' ? 'Switch to the Lite engine (beta)?' : 'Switch back to the Standard engine?',
    detail:
      // Windows Lite (#106) is the same WSL distro and disk, only put to sleep when idle.
      process.platform === 'win32'
        ? kind === 'lite'
          ? 'Lite keeps the same engine, containers, images and volumes, and puts it to sleep after 15 minutes with nothing running: WSL then gives its memory back to Windows, and the first docker command wakes it in a few seconds. Still in beta. DoCatz restarts once.'
          : 'Standard keeps the engine running while DoCatz runs, with the same containers, images and volumes. DoCatz restarts once.'
        : kind === 'lite'
          ? 'Lighter and faster to wake, still in beta: some Docker features may not work yet; you can switch back to Standard any time.\n\nThe Standard engine stops and keeps its containers, images and volumes for when you switch back. Lite starts with an empty disk — Move from another Docker can bring images and volumes over. DoCatz restarts once.'
          : 'The Lite engine stops and keeps its disk for later. The Standard engine starts with its own containers, images and volumes again. DoCatz restarts once.',
  });
  if (r.response !== 0) return;
  await engine.stop().catch((e) => console.warn('engine stop:', (e as Error).message));
  await engine.configure({ kind });
  if (helper) await helper.call('helper.quit', false).catch(() => undefined);
  relaunchDoCatz();
  app.exit(0);
}

/** Connects to the engine helper (starting it when needed) and follows its events; reconnects if it restarts. */
async function attachHelper(): Promise<void> {
  if (!helper || !remote) return;
  helper.onEvent = (e) => {
    if (e.event === 'engine') remote.changed(e.data as Awaited<ReturnType<typeof engine.state>>);
    else if (e.event === 'domains') {
      send('app:domains', e.data);
      void syncNaming().then(() => refresh());
    } else if (e.event === 'list') void syncNaming().then(() => refresh());
  };
  // Not while DoCatz leaves or an update installs: reattaching there started a helper from the old DoCatz.exe next to the
  // installer (Windows PC, 2026-11-18), which kept the old copy running and bridge.json naming it.
  helper.onClose = () => setTimeout(() => !leaving && void attachHelper().catch((e) => console.warn('engine helper:', (e as Error).message)), 2000);
  await ensureHelper(helper);
  await syncNaming();
  // The MCatzP entry in bridge.json goes through the helper: one process writes the file.
  forwardBridgeMcatzp((entry) => void helper.call('bridge.mcatzp', entry).catch(() => undefined));
  remote.changed(await engine.state());
  void refresh();
}

/** How the helper names URLs (HTTPS with its CA, names without a port once :443 reaches it): the window's URLs follow. */
async function syncNaming(): Promise<void> {
  if (!helper?.connected) return;
  const n = await helper.call<ReturnType<typeof domains.naming>>('domains.naming').catch(() => null);
  if (n) domains.external = n;
}

/** The domains' settings changed in the window: the helper's proxy starts again with them. */
const domainsChanged = async <T>(r: T): Promise<T> => {
  if (helper?.connected) {
    await helper.call('domains.reload').catch((e) => console.warn('domains reload:', (e as Error).message));
    await syncNaming();
    void refresh();
  }
  return r;
};

/** Plain words for the engine being off. */
function needEngine<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((e) => {
    if (e instanceof DockerError && e.status === 0) throw new Error('The engine is not running — start it first');
    throw e;
  });
}

const siblingInfo: Record<SiblingApp, [string, string, string]> = {
  devcatz: ['DevCatz', 'devcatz', 'com.mrcatz.devcatz'],
  dbcatz: ['DBCatz', 'dbcatz', 'com.mrcatz.dbcatz'],
  dialcatz: ['DialCatz', 'dialcatz', 'com.mrcatz.dialcatz'],
};

/** Where each sibling's releases are (Download & Install), and the one install that may run at a time. */
const SIBLING_REPO: Record<SiblingApp, string> = { devcatz: 'catzoidhub/DevCatz', dbcatz: 'catzoidhub/DBCatz', dialcatz: 'catzoidhub/DialCatz' };
let siblingTask: TaskProgress | null = null;
let migrateAbort: AbortController | null = null;
let migrateTask: TaskProgress | null = null;
/**
 * A task's progress to the window at most every 150 ms (a copy reports every 64 KB chunk: thousands of IPC events for a
 * 200 MB volume, found on Windows 2026-11-11). A new step, the end or an error goes at once; the last line is never lost.
 */
function throttledTask(channel: string, keep: (t: TaskProgress) => void): (t: TaskProgress) => void {
  let last = 0;
  let step = -1;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: TaskProgress | null = null;
  const flush = () => {
    timer = null;
    if (!pending) return;
    last = Date.now();
    send(channel, pending);
    pending = null;
  };
  return (t) => {
    keep(t);
    pending = t;
    const urgent = t.step !== step || t.done || !!t.error;
    step = t.step;
    if (urgent || Date.now() - last >= 150) {
      if (timer) clearTimeout(timer);
      flush();
    } else if (!timer) timer = setTimeout(flush, 150 - (Date.now() - last));
  };
}
/** Exporting or importing a volume or images (#102, #104): one at a time. */
let fileAbort: AbortController | null = null;
let fileTask: TaskProgress | null = null;
/** Archives the user picked: an import reads only these. */
const pickedArchives = new Set<string>();
/** Runs an export or import with its steps on 'app:file-job'; `weights` say how much of the job each step is. */
async function fileJob<T>(title: string, steps: string[], weights: number[], work: (set: (p: Partial<TaskProgress>) => void, signal: AbortSignal) => Promise<T>): Promise<T> {
  if (fileAbort) throw new Error('An export or import is already running');
  const abort = (fileAbort = new AbortController());
  let task: TaskProgress = { kind: 'file', title, steps, weights, step: 0 };
  const out = throttledTask('app:file-job', (t) => (fileTask = t));
  const set = (p: Partial<TaskProgress>) => out((task = { ...task, ...p }));
  set({});
  try {
    const r = await needEngine(() => work(set, abort.signal));
    set({ step: steps.length, done: true, detail: '', fraction: undefined });
    return r;
  } catch (e) {
    set({ done: true, cancelled: abort.signal.aborted, error: abort.signal.aborted ? 'Cancelled' : (e as Error).message });
    throw e;
  } finally {
    fileAbort = null;
  }
}
let siblingLatest: { at: number; latest: Record<SiblingApp, string | null> } | null = null;
let siblingAbort: AbortController | null = null;
let mcatzp: Mcatzp;
let mcatzpInstalling: AbortController | null = null;
/** Settings' MCatzP badge: asked once a day while the switch is on, and whenever the page or an install has news. */
const MCATZP_UPDATE_EVERY_MS = 24 * 3600_000;
let mcatzpUpdate: string | null = null;
async function checkMcatzpUpdate(): Promise<void> {
  const next = settings().mcatzp.on ? await mcatzpSetup.availableUpdate().catch(() => mcatzpUpdate) : null;
  if (next === mcatzpUpdate) return;
  mcatzpUpdate = next;
  send('app:mcatzpUpdate', next);
}
const mcatzpClient = (id: unknown) => {
  const known = MCATZP_TARGETS.find((t) => t === id);
  if (!known) throw new Error('Unknown client');
  return known;
};

function api(): DoCatzApi {
  const win = () => mainWindow() ?? undefined;
  return {
    appInfo: async () => {
      const found = await Promise.all((Object.keys(siblingInfo) as SiblingApp[]).map(async (k) => [k, await findCatzoidApp(...siblingInfo[k]).catch(() => null)] as const));
      return { version: app.getVersion(), site: siteBase(), platform: platformId() ?? '', siblings: Object.fromEntries(found) as Record<SiblingApp, string | null> };
    },
    aboutInfo: async () => ({ version: app.getVersion(), arch: process.arch, macos: process.getSystemVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, site: siteBase(), dataDir: app.getPath('userData') }),
    updateState: async () => updater.get(),
    updateCheck: async () => updater.check(true),
    updateNotes: async () => (await updater.refreshNotes(), updater.get()),
    updateDownload: async () => updater.download(),
    updateCancel: async () => updater.cancel(),
    updateSkip: async (version) => updater.skip(version),
    updateInstall: async (now) => updater.install(now),
    updateConfigure: async (patch) => updater.configure(patch),
    ratingRefresh: async () => reviews.refresh(),
    ratingSend: async (rating, text) => reviews.send(Number(rating), typeof text === 'string' ? text : null),
    heardSources: async () => heard.sources(),
    heardPreview: async (source, detail) => JSON.stringify(heard.body(String(source ?? ''), typeof detail === 'string' && detail.trim() ? detail.trim() : null), null, 2),
    heardSend: async (source, detail) => heard.send(String(source ?? ''), typeof detail === 'string' ? detail : null),
    reportPreview: async (kind, message, email, shots) => reporter.preview(kind, message, email, Number(shots) || 0),
    reportSend: (kind, message, email, shots) => reporter.feedback(kind, message, email, Array.isArray(shots) ? shots : []),
    captureWindow: async () => {
      const w = win();
      // capturePage never answers on some Linux setups (a VM without a GPU, Wayland; DevCatz 2bb764f): the report goes
      // without the picture after 10 s.
      return w && !w.isDestroyed() ? Promise.race([w.webContents.capturePage().then((img) => img.toPNG().toString('base64')), new Promise<string>((r) => setTimeout(() => r(''), 10_000))]) : '';
    },
    reportError: async (message, stack) => reporter.error('renderer', Object.assign(new Error(message), { stack })),
    reportSettings: async () => reporter.settings(),
    reportConfigure: async (crash) => reporter.configure(crash),
    uninstallPlan: () => uninstallPlan(),
    uninstallRun: (confirm, shared) =>
      uninstallRun(confirm, shared, async (withShared) => {
        updater.stop();
        reviews.stop();
        heard.stop();
        reporter.stop();
        for (const t of terms.values()) t.socket.destroy();
        host.stopWatching();
        await engine.reset('reset').catch((e) => console.warn('uninstall: VM not removed:', (e as Error).message));
        removeContext();
        await setCliPath(false).catch(() => undefined);
        await mcatzp.set(false).catch(() => undefined);
        await domains.uninstall(withShared);
        domains.stop();
        await removeHelper(true).catch(() => undefined);
      }),
    settings: async () => settings(),
    setSettings: async (patch) => {
      const next = setSettings(patch);
      if (patch.mcatzp) {
        if (patch.mcatzp.on !== undefined) {
          await mcatzp.set(next.mcatzp.on);
          void checkMcatzpUpdate();
        }
        mcatzp.scopesChanged();
      }
      return next;
    },
    mcatzpActivity: async () => mcatzp.activity.list(),
    mcatzpClearActivity: async () => mcatzp.activity.clear(),
    mcatzpRevoke: (name) => mcatzp.revoke(String(name)),
    mcatzpSetup: async (askSite) => {
      if (askSite !== false) void checkMcatzpUpdate();
      return mcatzpSetup.setupState(askSite !== false);
    },
    mcatzpUpdate: async () => mcatzpUpdate,
    mcatzpInstall: async () => {
      if (mcatzpInstalling) throw new Error('MCatzP is being installed');
      mcatzpInstalling = new AbortController();
      const report = (p: Parameters<Parameters<typeof mcatzpSetup.install>[0]>[0] | null) => send('app:mcatzpInstalling', p);
      let movedAside = false;
      try {
        report({ phase: 'download', received: 0, total: 0 });
        movedAside = await mcatzpSetup.install(report, mcatzpInstalling.signal);
      } catch (e) {
        // Cancel is an answer, not a failure.
        if (!mcatzpInstalling?.signal.aborted) throw e;
      } finally {
        mcatzpInstalling = null;
        report(null);
      }
      void checkMcatzpUpdate();
      return { ...(await mcatzpSetup.setupState()), movedAside };
    },
    mcatzpUninstall: async () => {
      if (mcatzpInstalling) throw new Error('MCatzP is being installed');
      // The channel closes first: assistants connected now lose it rather than a missing program.
      if (settings().mcatzp.on) {
        setSettings({ mcatzp: { on: false } });
        await mcatzp.set(false);
      }
      const r = await mcatzpSetup.uninstall();
      mcatzpUpdate = null;
      send('app:mcatzpUpdate', null);
      return r;
    },
    mcatzpInstallCancel: async () => mcatzpInstalling?.abort(),
    mcatzpApprovals: () => mcatzpSetup.approvals(),
    mcatzpTargets: () => mcatzpSetup.targets(),
    mcatzpAddToClient: async (id) => {
      await mcatzpSetup.addToClient(mcatzpClient(id));
      return mcatzpSetup.targets();
    },
    mcatzpRemoveFromClient: async (id) => {
      await mcatzpSetup.removeFromClient(mcatzpClient(id));
      return mcatzpSetup.targets();
    },
    mcatzpPending: async () => mcatzp.pending(),
    mcatzpAnswer: async (id, answer, typed) => mcatzp.answer(String(id), answer === 'once' || answer === 'session' ? answer : 'deny', typeof typed === 'string' ? typed : undefined),
    copyText: async (text) => clipboard.writeText(String(text)),
    setAiKey: async (provider, key) => setAiKey(provider, key),
    aiModels: (provider) => ai.models(provider),
    aiProbe: (provider, models) => ai.probe(provider, models),
    aiTest: () => ai.test(),
    aiCancel: async (token) => ai.cancel(token),
    aiAsk: (req, token) => ai.ask(req, token),
    aiPreviewAsk: (req) => ai.previewAsk(req),
    aiExplainLog: (req, token) => ai.explainLog(req, token),
    aiPreviewLog: (req) => ai.previewLog(req),
    aiFile: (req, token) => ai.file(req, token),
    aiPreviewFile: async (req) => ai.previewFile(req),
    openUrl: async (url) => {
      if (url === 'app:licenses') await shell.openPath(licencesFile());
      else if (/^https?:\/\//i.test(url)) await openWeb(url, settings().browser);
    },
    browsers: async () => {
      await refreshBrowsers();
      return browsersState();
    },
    reveal: async (path) => shell.showItemInFolder(path),
    runInTerminal: async (command) => {
      if (typeof command !== 'string' || command.length > 2000 || /[\u0000-\u0008\n\r]/.test(command)) throw new Error('Not a command DoCatz runs');
      // DoCatz's own docker first on PATH and the docatz context, so a command never lands on another engine.
      if (isWin) {
        const ps = `$env:DOCKER_CONTEXT='docatz'; $env:Path='${binDir().replace(/'/g, "''")};' + $env:Path; ${command}`;
        spawn('cmd.exe', ['/c', 'start', 'powershell.exe', '-NoExit', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
        return;
      }
      const sh = `export PATH="${binDir()}:$PATH" DOCKER_CONTEXT=docatz; ${command}`;
      if (isLinux) {
        if (!(await runInLinuxTerminal(sh))) throw new Error('No terminal app was found (GNOME Terminal, Konsole …)');
        return;
      }
      const as = sh.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      await new Promise<void>((resolve, reject) => execFile('/usr/bin/osascript', ['-e', `tell application "Terminal" to do script "${as}"`, '-e', 'tell application "Terminal" to activate'], (e) => (e ? reject(new Error('Terminal did not open')) : resolve())));
    },
    openSibling: async (which, link) => {
      const info = siblingInfo[which];
      if (!info || !link.startsWith(`${info[1]}://`)) throw new Error('Unknown app or link');
      const path = await findCatzoidApp(...info);
      if (!path) return false;
      await openCatzoidApp(path, link);
      return true;
    },

    dialcatzMocks: async () => dialcatzMocks(domains.naming()),
    socketLink: async (id) => {
      const c = (await ops.listContainers(domains.urlFor).catch(() => [] as DcContainer[])).find((x) => x.id === id || x.name === id);
      if (!c || c.state !== 'running') return null;
      return socketLinkOf(c, await ops.containerEnv(c.id).catch(() => ({})));
    },
    apiSource: async (project, service) => {
      const list = containers.filter((c) => c.project === project);
      const dir = list.find((c) => c.workingDir)?.workingDir ?? null;
      const own = serviceSpec(dir, service ?? null);
      if (own) return { how: 'file', detail: own, own: true };
      return apiSource(dir, list.flatMap((c) => [c.framework?.framework, c.framework?.library]).filter((f): f is NonNullable<typeof f> => !!f));
    },
    migrateSources: () => migrateSources(),
    migrateInventory: (source) => needEngine(() => migrateInventory(source)),
    migrateRun: async (source, images, volumes) => {
      if (migrateAbort) throw new Error('A move is already running');
      migrateAbort = new AbortController();
      const items = [...images.map((i) => `Image ${i}`), ...volumes.map((v) => `Volume ${v}`)];
      let task: TaskProgress = { kind: 'migrate', title: 'Moving to DoCatz', steps: items, step: 0 };
      const out = throttledTask('app:migrate', (t) => (migrateTask = t));
      const set = (p: Partial<TaskProgress>) => out((task = { ...task, ...p }));
      set({});
      try {
        const failed = await needEngine(() => migrate(source, images, volumes, set, migrateAbort!.signal));
        set({ step: items.length, done: true, error: failed.length ? `${failed.length} could not be moved:\n${failed.join('\n')}` : undefined });
        void refresh();
        return failed;
      } catch (e) {
        const cancelled = migrateAbort.signal.aborted;
        set({ done: true, cancelled, error: cancelled ? 'Cancelled' : (e as Error).message });
        throw e;
      } finally {
        migrateAbort = null;
      }
    },
    migrateCancel: async () => migrateAbort?.abort(),
    siblingVersions: async () => {
      // the site's answer is kept 10 minutes (About opens often; a release does not land that often)
      if (!siblingLatest || Date.now() - siblingLatest.at > 600_000) {
        const latest = await Promise.all((Object.keys(siblingInfo) as SiblingApp[]).map(async (k) => [k, await siteAsset(k, siteBase()).then((a) => a.version).catch(() => null)] as const));
        siblingLatest = { at: Date.now(), latest: Object.fromEntries(latest) as Record<SiblingApp, string | null> };
      }
      const known = siblingLatest.latest;
      const out = await Promise.all(
        (Object.keys(siblingInfo) as SiblingApp[]).map(async (k) => {
          const path = await findCatzoidApp(...siblingInfo[k]).catch(() => null);
          return [k, { installed: path ? await installedVersion(path) : null, latest: known[k] }] as const;
        }),
      );
      return Object.fromEntries(out) as Record<SiblingApp, { installed: string | null; latest: string | null }>;
    },
    devcatzGateways: async () => devcatzGateways(),
    databases: async () => listDatabases().map(({ password: _password, ...d }) => d),
    siblingInstall: async (which, link) => {
      const info = siblingInfo[which];
      if (!info || !link.startsWith(`${info[1]}://`)) throw new Error('Unknown app or link');
      if (siblingTask && !siblingTask.done && !siblingTask.error) return;
      siblingAbort = new AbortController();
      siblingTask = { kind: 'install', title: `Installing ${info[0]}`, steps: installSteps(info[0]), step: 0 };
      const set = (p: Partial<TaskProgress>) => {
        siblingTask = { ...siblingTask!, ...p };
        send('app:siblingTask', siblingTask);
      };
      set({});
      try {
        await installCatzoidApp(info[0], SIBLING_REPO[which], link, set, siblingAbort.signal, siteBase());
        set({ step: siblingTask.steps.length, done: true, detail: '' });
      } catch (e) {
        const cancelled = siblingAbort.signal.aborted;
        set({ error: cancelled ? 'Cancelled' : (e as Error).message, cancelled, done: true });
      } finally {
        siblingAbort = null;
      }
    },
    siblingInstallCancel: async () => siblingAbort?.abort(),

    engineState: () => engine.state(),
    engineStart: () => engine.start(),
    // First set-up (#106, user 2026-11-21: a new user never learnt Lite existed and set up Standard): the engine chosen
    // in the welcome / Engine page. Windows' Lite is the same distro, only a saved choice — it starts at once; on a Mac
    // the backend is picked when DoCatz starts, so DoCatz restarts once and sets the chosen engine up then.
    // The Mac's CPUs, memory and disk chosen with it (user, 2026-11-21) go to that engine — after the restart when the
    // backend changes, so the sizes land on the chosen engine, never on the other.
    engineSetUp: async (kind, sizes) => {
      const res = process.platform === 'darwin' && sizes ? { cpus: sizes.cpus, memoryGiB: sizes.memoryGiB, diskGiB: sizes.diskGiB } : null;
      if (kind === engineConfig().kind) {
        if (res) await engine.configure(res);
        return engine.start();
      }
      await engine.configure({ kind });
      if (process.platform === 'win32' && !helper) return engine.start();
      if (helper) await helper.call('helper.quit', false).catch(() => undefined);
      relaunchDoCatz(['--docatz-set-up', ...(res ? [`--docatz-set-up-sizes=${res.cpus},${res.memoryGiB},${res.diskGiB}`] : [])]);
      app.exit(0);
    },
    engineStop: () => engine.stop(),
    engineRestart: () => engine.restart(),
    engineCompact: () => engine.compact(),
    // WSL stopped answering (PR #1): `wsl --shutdown` is WSL-wide, so asked first, like "Use less memory for WSL".
    engineRestartWsl: async () => {
      if (process.platform !== 'win32') return false;
      const r = await messageBox(win(), {
        type: 'question',
        buttons: ['Restart WSL', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: 'Restart WSL?',
        detail: 'WSL is not answering, so Docker requests get no answer. Restarting it stops every WSL distro on this PC — anything open in Ubuntu or another distro closes, and Docker Desktop’s engine too if it runs — then DoCatz starts its engine again and your containers that restart by themselves come back.',
      });
      if (r.response !== 0) return false;
      await engine.restartWsl();
      return true;
    },
    engineGpuInstall: () => engine.installGpu(),
    engineReset: async (confirm) => {
      await engine.reset(confirm);
      void refresh();
    },
    engineConfigure: async (patch) => {
      const before = engineConfig();
      // Standard ⇄ Lite (#106): asked first, the current engine stopped, then DoCatz restarts on the other one.
      if ((patch.kind === 'lite' || patch.kind === 'standard') && patch.kind !== before.kind) {
        const { kind, ...rest } = patch;
        if (Object.keys(rest).length) await engine.configure(rest);
        // Nothing set up yet (the Settings tab before the first start, user 2026-11-21): only the choice is saved, with no
        // question — Windows' Lite is the same distro; a Mac restarts once on the other backend.
        if ((await engine.state()).status === 'missing') {
          const r = await engine.configure({ kind });
          if (process.platform === 'win32' && !helper) return r;
          if (helper) await helper.call('helper.quit', false).catch(() => undefined);
          relaunchDoCatz();
          app.exit(0);
          return r;
        }
        await switchEngine(kind);
        return engine.state();
      }
      const turned = typeof patch.keepRunning === 'boolean' && patch.keepRunning !== before.keepRunning ? patch.keepRunning : null;
      const r = await engine.configure(patch);
      if (turned !== null) await switchHelper(turned);
      return r;
    },
    engineCancel: async () => engine.cancel(),
    engineSetupWsl: () => engine.setupWsl(),
    restartComputer: async () => {
      const r = await messageBox(win(), { type: 'question', buttons: ['Restart Now', 'Later'], defaultId: 0, cancelId: 1, message: 'Restart Windows now?', detail: 'Save your work in other apps first. Windows finishes installing WSL while it restarts; open DoCatz again afterwards to start the engine.' });
      if (r.response !== 0) return false;
      await run('shutdown.exe', ['/r', '/t', '5', '/c', 'DoCatz: restarting to finish installing WSL'], { timeout: 15_000 });
      return true;
    },
    wslMemory: async () => (process.platform === 'win32' ? wslMemory() : null),
    // "Use less memory for WSL" (#106): WSL-wide, so asked first; WSL restarts for it to hold (every distro on the PC).
    wslMemorySet: async (on) => {
      if (process.platform !== 'win32') return null;
      const r = await messageBox(win(), {
        type: 'question',
        buttons: [on ? 'Change and Restart WSL' : 'Undo and Restart WSL', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: on ? 'Use less memory for WSL?' : 'Go back to WSL’s own memory settings?',
        detail: on
          ? `DoCatz writes two settings into ${wslMemory().file}, for every WSL distro on this PC:\n\n• guiApplications=false — Linux apps with windows (WSLg) no longer open from WSL.\n• autoMemoryReclaim=dropcache — memory Linux no longer uses goes back to Windows.\n\nOn DoCatz’s test PC the engine’s memory went from about 1.4 GB to about 650 MB. WSL restarts now: running containers stop and start again, and any other WSL distro you have open closes.`
          : `DoCatz removes its two settings from ${wslMemory().file}; the rest of the file stays. WSL restarts now: running containers stop and start again, and any other WSL distro you have open closes.`,
      });
      if (r.response !== 0) return wslMemory();
      const next = setWslMemory(on === true);
      const was = await engine.state();
      const up = was.status === 'running' || was.status === 'sleeping';
      if (up) await engine.stop().catch((e) => console.warn('engine stop:', (e as Error).message));
      await run('wsl.exe', ['--shutdown'], { timeout: 60_000 });
      // WSL reads .wslconfig when its VM starts, a few seconds after it has gone.
      await new Promise((res) => setTimeout(res, 8000));
      if (up) void engine.start().catch((e) => console.warn('engine start:', (e as Error).message));
      return next;
    },
    engineLog: () => engine.log(),
    contextSet: (use) => engine.setContext(use),
    cliInstall: () => engine.installCli(),
    cliPath: (on) => engine.setPath(on),
    diskUsage: () => needEngine(() => ops.diskUsage()),

    // Asleep (Lite, #106): the window's list does not wake the engine; opening a container or Start does.
    containers: async () => ((await engine.backend.sleeping?.().catch(() => false)) ? [] : needEngine(() => ops.listContainers(domains.urlFor))),
    container: (id) => needEngine(() => ops.containerDetail(id, domains.urlFor)),
    containerEnv: (id) => needEngine(() => ops.containerEnv(id)),
    containerAction: (id, action) => needEngine(() => ops.containerAction(id, action)),
    containerRemove: (id, volumes) => needEngine(() => ops.containerRemove(id, volumes)),
    stats: (ids) => ops.stats(ids.slice(0, 60)),
    logsFollow: async (id, tail, token) => {
      follows.get(token)?.();
      const stop = await needEngine(() => ops.followLogs(id, Math.min(Math.max(tail, 0), 10_000), token, (c) => send('app:logs', c)));
      follows.set(token, stop);
    },
    logsStop: async (token) => {
      follows.get(token)?.();
      follows.delete(token);
    },
    termOpen: async (id, cols, rows) => {
      const { exec, socket } = await needEngine(() => ops.execTerminal(id, cols, rows));
      const session = `t${++termSeq}`;
      terms.set(session, { socket, exec });
      socket.on('data', (d: Buffer) => send('app:term', { session, data: d.toString('base64') }));
      socket.on('close', () => {
        terms.delete(session);
        send('app:term', { session, data: '', exited: true });
      });
      socket.on('error', () => socket.destroy());
      return session;
    },
    k8sState: async () => k8s.state(await engineAsleep()),
    k8sStart: async () => (await needEngine(() => k8s.start()), k8s.state()),
    k8sStop: async () => (await k8s.stop(), k8s.state()),
    k8sRemove: async (confirm) => (await k8s.remove(confirm), k8s.state()),
    k8sWorkloads: () => needEngine(() => k8s.workloads()),
    k8sDeletePod: (namespace, name) => k8s.deletePod(namespace, name),
    k8sPodLogs: (namespace, name) => k8s.podLogs(namespace, name),
    k8sInstallKubectl: async () => (await k8s.installKubectl(), k8s.state()),
    activeJobs: async () => ({ runs: [...recentRuns.values()].filter((r) => !r.done), sibling: siblingTask && !siblingTask.done && !siblingTask.error ? siblingTask : null }),
    termInput: async (session, data) => {
      terms.get(session)?.socket.write(data);
    },
    termResize: async (session, cols, rows) => {
      const t = terms.get(session);
      if (t) await ops.execResize(t.exec, cols, rows).catch(() => undefined);
    },
    termClose: async (session) => {
      terms.get(session)?.socket.destroy();
      terms.delete(session);
    },
    files: (id, path) => needEngine(() => ops.listFiles(id, path)),
    fileSave: async (id, path) => {
      const r = await saveDialog(win(), { defaultPath: join(app.getPath('downloads'), `${basename(path) || 'root'}.tar`), filters: [{ name: 'Tar archive', extensions: ['tar'] }] });
      if (r.canceled || !r.filePath) return null;
      await pipeline(await ops.archive(id, path), createWriteStream(r.filePath));
      return r.filePath;
    },
    projects: () => needEngine(() => projects()),
    composePick: async () => {
      const r = await openDialog(win(), { title: 'Open a compose file', properties: ['openFile'], filters: [{ name: 'Compose file', extensions: ['yml', 'yaml'] }] });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    composeRun: (file, action, token) => runs.compose([file], null, action, token),
    composeProject: async (project, action, token) => {
      const p = (await projects()).find((x) => x.name === project);
      if (!p) throw new Error(`No compose project called ${project}`);
      if (!p.files.length) throw new Error(`${project} was not started from a compose file DoCatz can find`);
      await runs.compose(p.files, project, action, token);
    },
    runCancel: async (token) => runs.cancel(token),
    readText: async (path) => {
      if (statSync(path).size > 2_000_000) throw new Error('That file is too large to edit here');
      return readFileSync(path, 'utf8');
    },
    writeText: async (path, text) => {
      if (!/(^|[\\/])(Dockerfile[^\\/]*|[^\\/]+\.ya?ml|\.dockerignore|\.env[^\\/]*)$/i.test(path)) throw new Error('DoCatz only saves compose files, Dockerfiles and .env files');
      writeFileSync(path, text);
    },

    images: () => needEngine(() => ops.listImages()),
    imageRemove: (id, force) => needEngine(() => ops.imageRemove(id, force)),
    imagePull: (ref, token) => needEngine(() => runs.pull(ref, token)),
    volumes: () => needEngine(() => ops.listVolumes()),
    volumeRemove: (name) => needEngine(() => ops.volumeRemove(name)),
    volumeWriters: (name) => needEngine(() => volumeWriters(name)),
    volumeExport: async (name) => {
      if (fileAbort) throw new Error('An export or import is already running');
      if (!(await needEngine(() => ops.listVolumes())).some((v) => v.name === name)) throw new Error(`No volume ${name}`);
      const day = new Date().toISOString().slice(0, 10);
      const r = await saveDialog(win(), { title: `Export ${name}`, defaultPath: join(app.getPath('downloads'), `${name}-${day}.tar.gz`), filters: [{ name: 'Volume archive', extensions: ['tar.gz', 'tgz'] }] });
      if (r.canceled || !r.filePath) return null;
      const file = /\.(tar\.gz|tgz)$/i.test(r.filePath) ? r.filePath : `${r.filePath}.tar.gz`;
      await fileJob(`Exporting ${name}`, ['Getting ready', `Copying ${name}`, 'Writing the manifest'], [1, 18, 1], (set, signal) => exportVolume(name, file, app.getVersion(), set, signal));
      return basename(file);
    },
    volumeImportPick: async () => {
      const r = await openDialog(win(), { title: 'Import a volume', properties: ['openFile'], filters: [{ name: 'Volume archive', extensions: ['gz', 'tgz', 'tar'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      pickedArchives.add(r.filePaths[0]);
      return needEngine(() => readArchive(r.filePaths[0]));
    },
    volumeImport: async (file, name, replace, confirm) => {
      if (!pickedArchives.has(file)) throw new Error('Pick the archive first');
      if (replace && confirm !== name) throw new Error(`Type ${name} to replace its contents`);
      await fileJob(`Importing ${name}`, ['Getting ready', replace ? `Replacing ${name}’s files` : `Filling ${name}`, 'Finishing'], [1, 18, 1], (set, signal) => importVolume(file, name, replace, set, signal));
      void refresh();
    },
    volumeCancel: async () => fileAbort?.abort(),
    imageExport: async (refs) => {
      if (fileAbort) throw new Error('An export or import is already running');
      if (!refs.length) throw new Error('Pick at least one image');
      const day = new Date().toISOString().slice(0, 10);
      const first = (refs[0].split('/').pop() ?? 'image').replace(/[:@]/g, '-').replace(/[^\w.-]+/g, '-');
      const r = await saveDialog(win(), { title: refs.length === 1 ? `Export ${refs[0]}` : `Export ${refs.length} images`, defaultPath: join(app.getPath('downloads'), `${refs.length === 1 ? first : `images-${refs.length}`}-${day}.tar.gz`), filters: [{ name: 'Image archive', extensions: ['tar.gz', 'tgz'] }] });
      if (r.canceled || !r.filePath) return null;
      const file = /\.(tar\.gz|tgz)$/i.test(r.filePath) ? r.filePath : `${r.filePath}.tar.gz`;
      await fileJob(refs.length === 1 ? `Exporting ${refs[0]}` : `Exporting ${refs.length} images`, [refs.length === 1 ? `Saving ${refs[0]}` : `Saving ${refs.length} images`], [1], (set, signal) => exportImages(refs, file, set, signal));
      return basename(file);
    },
    imageImportPick: async () => {
      const r = await openDialog(win(), { title: 'Import images', properties: ['openFile'], filters: [{ name: 'Image archive', extensions: ['gz', 'tgz', 'tar'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      pickedArchives.add(r.filePaths[0]);
      return readImageArchive(r.filePaths[0]);
    },
    imageImport: async (file) => {
      if (!pickedArchives.has(file)) throw new Error('Pick the archive first');
      const loaded = await fileJob(`Importing ${basename(file)}`, [`Loading ${basename(file)}`], [1], (set, signal) => importImages(file, set, signal));
      void refresh();
      return loaded;
    },
    networks: () => needEngine(() => ops.listNetworks()),
    networkRemove: (id) => needEngine(() => ops.networkRemove(id)),
    prunePreview: (kind) => needEngine(() => ops.prunePreview(kind)),
    prune: (kind) =>
      needEngine(async () => {
        const r = await ops.prune(kind);
        // The space goes back to the computer at once; the answer does not wait for it.
        void engine.backend.trim?.().catch((e) => console.warn('trim:', (e as Error).message));
        return r;
      }),

    projectPrefs: async () => projectPrefs(),
    setProjectPrefs: async (p) => setProjectPrefs(p),
    envState: async (project, dir) => envState(project, dir),
    envRead: async (project) => envRead(project),
    envWrite: async (project, content, mtime) => envWrite(project, content, mtime),
    envCreate: async (project, dir, from) => {
      // the stack's own database / cache / mail catcher, so a copied .env points at them rather than at the computer
      const files = (await projects().catch(() => [])).find((p) => p.name === project)?.files ?? [];
      return envCreate(project, dir, from, await ownServices(files, project).catch(() => new Map()));
    },
    envLock: async (project, on) => {
      envSetLocked(project, on);
      return envState(project, null);
    },
    envRemove: async (project) => envRemove(project),
    envDrift: async (project) => {
      const files = (await projects().catch(() => [])).find((p) => p.name === project)?.files ?? [];
      const want = expectedEnv(project, await ownServices(files, project).catch(() => new Map()));
      if (!Object.keys(want).length) return [];
      const list = (await ops.listContainers(domains.urlFor)).filter((c) => c.project === project && c.state === 'running');
      const fixed = await composeEnvironmentKeys(files, project).catch(() => ({}) as Record<string, Set<string>>);
      const out: { container: string; service: string; keys: string[] }[] = [];
      for (const c of list) {
        const have = await ops.containerEnv(c.id).catch(() => null);
        if (!have) continue;
        // A key the compose file sets under environment: is the compose file's to decide, not drift.
        const keys = Object.keys(want).filter((k) => have[k] !== want[k] && !fixed[c.service ?? '']?.has(k));
        if (keys.length) out.push({ container: c.name, service: c.service ?? c.name, keys });
      }
      return out;
    },
    setDomainName: async (key, name) => domainsChanged(domains.setName(key, name)),

    builds: () => needEngine(() => listBuilds()),
    build: (ref) => needEngine(() => buildDetail(ref)),
    buildLogs: (ref) => needEngine(() => buildLogs(ref)),
    buildRemove: (ref) => needEngine(() => removeBuild(ref)),

    domains: () => domains.refresh(),
    setDomains: async (patch) => domainsChanged(await domains.set(patch)),
    caTrust: async (on) => domainsChanged(await domains.trust(on)),
    cleanUrls: async (on) => domainsChanged(await domains.cleanUrls(on)),
    resolver: async (on) => domainsChanged(await domains.resolver(on)),

    appMenu: async (x, y) => appMenuPopup(x, y),
    menuShortcuts: async () => menuShortcuts(),
    menuKey: async (key) => menuKey(key),
  };
}

app.whenReady().then(async () => {
  // Linux AppImage run from Downloads: the install window first (it restarts DoCatz from ~/Applications; Catzoid #93).
  if (await offerAppImageInstall(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'))) return;
  if (app.isPackaged) app.setAsDefaultProtocolClient('docatz');
  // Support Catzoid (Catzoid #94): the corner card counts its 7 days from the first run that knows about it.
  if (!settings().supportSince) setSettings({ supportSince: Date.now() });
  const impl = api() as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const m of API_METHODS) ipcMain.handle(`docatz:${m}`, async (_e, ...args) => impl[m](...args));
  updater.onChange = (s) => {
    send('app:update', s);
    setUpdateLabel(s.status === 'available' || s.status === 'downloaded' ? 'Update Available…' : 'Check for Updates…');
  };
  // Windows: the installer cannot replace DoCatz.exe while the engine helper runs it; the new DoCatz starts it again.
  updater.beforeInstall = async () => {
    leaving = true;
    if (process.platform === 'win32' && helper?.connected) {
      await helper.call('helper.quit', false).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1500));
    }
  };
  // A .deb installed by Restart now: start again, through the usual quit steps.
  updater.relaunch = () => {
    relaunchDoCatz();
    app.quit();
  };
  setQuitHandler(() => void quitFromUser());
  updater.onOpen = () => {
    openWindow();
    send('app:updateOpen', null);
  };
  // The window in front opens What's New by itself (Catzoid #97): no notification on top of it.
  updater.inFront = () => {
    const w = mainWindow();
    return !!w && w.isVisible() && w.isFocused();
  };
  reviews.onChange = () => send('app:settings', settings());
  heard.onChange = () => send('app:settings', settings());
  // The renderer is gone with its window (Catzoid #95): the log views and terminals it had open end too; the engine,
  // compose runs, builds and installs live here and keep going.
  onWindowClosed(() => {
    for (const stop of follows.values()) stop();
    follows.clear();
    for (const t of terms.values()) t.socket.destroy();
    terms.clear();
  });
  reviews.installId = installId;
  heard.installId = installId;
  reporter.onAsk = () => send('app:reportsAsk', null);
  reporter.start();
  updater.start();
  reviews.start();
  heard.start();
  applySettings((s) => send('app:settings', s));
  mcatzp = new Mcatzp(
    api(),
    {
      show: (ask) => {
        if (ask) openWindow();
        send('app:mcatzpAsk', ask);
      },
      settingsChanged: () => send('app:settings', settings()),
      open: (route) => openWindow(route),
      refresh: () => void refresh(),
    },
    { databasePasswords: () => listDatabases().map((d) => d.password), logsTail: (id, tail) => ops.logsTail(id, tail), run: (token) => recentRuns.get(token) ?? null, runs: () => [...recentRuns.values()].reverse(), tasks: () => ({ migrate: migrateTask, sibling: siblingTask, file: fileTask }) },
  );
  void mcatzp.set(settings().mcatzp.on).catch(() => undefined);
  setTimeout(() => void checkMcatzpUpdate(), 30_000);
  setInterval(() => void checkMcatzpUpdate(), MCATZP_UPDATE_EVERY_MS);
  void migrateToShared().catch((e) => console.warn('Shared settings migration:', (e as Error).message));
  applyMenu();
  tray.start();
  if (!helper) await domains.start().catch((e) => console.warn('DoCatz proxy:', (e as Error).message));
  const link = process.argv.find((a) => a.startsWith('docatz://'));
  if (link) handleLink(link);
  else openWindow();
  // The engine helper keeps the engine (#107): it starts it at login / with itself, and adopts one found running.
  if (helper) {
    await attachHelper().catch((e) => {
      console.warn('engine helper:', (e as Error).message);
      dialog.showErrorBox('The engine helper did not start', `${(e as Error).message}\n\nTurn off "Keep the engine running after DoCatz quits" in Engine to run the engine inside DoCatz again.`);
    });
  }
  // Found running (DoCatz was quit, the VM was not), or set to start with DoCatz.
  else if (await engine.up()) {
    engine.onUp();
    void engine.adopt();
  } else {
    const s = await engine.state();
    // Linux (#101, user 2026-11-10): no Docker Engine on this computer — say so outside the window too, with the way in.
    if (s.backend === 'system' && s.status === 'missing' && Notification.isSupported()) {
      const n = new Notification({ title: 'Docker Engine is not installed', body: 'DoCatz can install it for you: open Engine → Install Docker Engine (one password prompt).' });
      n.on('click', () => openWindow('engine'));
      n.show();
    }
    // Restarted by the first set-up on the engine chosen (engineSetUp): its sizes are saved and it is set up now.
    const setUp = s.status === 'missing' && process.argv.includes('--docatz-set-up');
    const sizes = process.argv.find((a) => a.startsWith('--docatz-set-up-sizes='))?.split('=')[1]?.split(',').map(Number);
    if (setUp && sizes?.length === 3 && sizes.every((n) => Number.isFinite(n) && n > 0)) await engine.configure({ cpus: sizes[0], memoryGiB: sizes[1], diskGiB: sizes[2] }).catch((e) => console.warn('engine sizes:', (e as Error).message));
    if ((s.status === 'stopped' && s.config.autoStart) || setUp) void engine.start().catch((e) => console.warn('engine autostart:', (e as Error).message));
    else tray.update(s, []);
  }
  // A light poll while nothing else tells us (the VM stopped from outside, stats of the tray), with the :443 probe that
  // decides names without a port: a first probe that failed (DevCatz's front starting, the engine restarting) is not
  // kept until the Domains page opens. With the helper, the helper probes and DoCatz follows its naming.
  setInterval(() => void (helper ? Promise.resolve() : domains.state().catch(() => undefined)).then(() => refresh()), 30_000);
});

