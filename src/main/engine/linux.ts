import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { userInfo } from 'node:os';
import type { EngineConfig, EngineGpu } from '@shared/types';
import { Cancelled } from '../download';
import { runAsRootLinux, shq } from '../linuxadmin';
import { LINUX_SOCKET } from '../paths';
import { store } from '../store';
import { lastLine, run } from '../proc';
import type { Backend, BackendStatus, StepReporter } from './backend';

/**
 * Linux (DoCatz #101, user 2026-11-09): no VM — DoCatz's engine is the system's Docker Engine (apt docker.io + Compose
 * v2, or dnf moby-engine), started by systemd, the same daemon DevCatz installs (DevCatz docker.ts linuxDockerEngine).
 * One daemon per computer: bridge.json's engineEndpoint is its socket, so DevCatz does not offer it twice.
 * Start installs it when missing and starts it when stopped, through one password prompt (pkexec); the user joins the
 * docker group, and since that applies from the next login the socket gets an ACL for them at once.
 * CPU / memory / disk are the computer's own (no settings), and Reset is not DoCatz's to do: the data is the system's.
 */

/** On-demand Docker's permission (TODO #106): this user may stop docker.service without a password (the idle stop). */
const POLKIT_RULE = '/etc/polkit-1/rules.d/50-docatz-docker-idle.rules';
const onDemand = (): boolean => store.extra<{ onDemand?: boolean }>('engine')?.onDemand === true;

const DOCKERD = ['/usr/bin/dockerd', '/usr/sbin/dockerd', '/usr/local/bin/dockerd', '/snap/bin/dockerd'];

async function systemctl(...args: string[]): Promise<string> {
  return (await run('systemctl', args, { timeout: 15_000 })).stdout.trim();
}

/** Nothing listens on the socket file (connection refused, or it is gone); permission errors count as someone there. */
function refused(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ path });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(2000, () => done(false));
    s.once('connect', () => done(false));
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED' || e.code === 'ENOENT'));
  });
}

/** Can this user talk to the socket (docker group or the ACL)? */
async function socketOpen(): Promise<boolean> {
  return (await run('/bin/sh', ['-c', `[ -r ${shq(LINUX_SOCKET)} ] && [ -w ${shq(LINUX_SOCKET)} ]`], { timeout: 5000 })).code === 0;
}

/** PCI display devices by vendor (0x10de NVIDIA, 0x1002 AMD), read from /sys. */
function pciVendors(): Set<string> {
  const out = new Set<string>();
  try {
    for (const d of readdirSync('/sys/bus/pci/devices')) {
      try {
        if (!readFileSync(`/sys/bus/pci/devices/${d}/class`, 'utf8').startsWith('0x03')) continue; // display controllers
        out.add(readFileSync(`/sys/bus/pci/devices/${d}/vendor`, 'utf8').trim());
      } catch {
        /* a device without those files */
      }
    }
  } catch {
    /* no /sys (a container) */
  }
  return out;
}
const onPath = (bin: string) => (process.env.PATH ?? '/usr/bin:/bin').split(':').some((d) => existsSync(`${d}/${bin}`)) || existsSync(`/usr/bin/${bin}`);
const cdiSpec = (name: string) => ['/etc/cdi', '/var/run/cdi'].some((d) => { try { return readdirSync(d).some((f) => f.startsWith(name)); } catch { return false; } });

async function findGpu(): Promise<EngineGpu | null> {
  const vendors = pciVendors();
  if (vendors.has('0x10de') || onPath('nvidia-smi')) {
    const smi = onPath('nvidia-smi') ? await run('nvidia-smi', ['-L'], { timeout: 8000 }).catch(() => null) : null;
    const name = smi?.code === 0 ? smi.stdout.split('\n').find((l) => l.startsWith('GPU '))?.replace(/^GPU \d+: /, '').replace(/ \(UUID.*$/, '').trim() : undefined;
    if (!name) return { vendor: 'nvidia', name: 'NVIDIA GPU', ready: false, note: "NVIDIA's driver is not installed or not loaded: install it from your distribution (Additional Drivers on Ubuntu), restart, then come back here.", canInstall: false };
    // Docker's `nvidia` driver exists only when the toolkit's hook is on the PATH, and reaches the GPU through its CDI spec or the runtime hook.
    const ready = (onPath('nvidia-cdi-hook') && cdiSpec('nvidia')) || onPath('nvidia-container-runtime-hook');
    const apt = existsSync('/usr/bin/apt-get') || existsSync('/usr/bin/dnf');
    return { vendor: 'nvidia', name, ready, note: ready ? null : `Containers cannot use it yet: NVIDIA's container toolkit is not set up.${apt ? '' : ' Install nvidia-container-toolkit from NVIDIA, then restart Docker Engine.'}`, canInstall: !ready && apt };
  }
  if (vendors.has('0x1002') && existsSync('/dev/kfd')) {
    const ready = cdiSpec('amd');
    return { vendor: 'amd', name: 'AMD GPU (ROCm)', ready, note: ready ? null : "Containers cannot use it yet: set up AMD's container toolkit (amd-ctk cdi generate), then restart Docker Engine.", canInstall: false };
  }
  return null;
}

export class LinuxBackend implements Backend {
  readonly id = 'system' as const;
  /** What a start shows: installing when Docker Engine is missing (user, 2026-11-10: a notice and a button for it). */
  get steps(): string[] {
    return this.installed()
      ? ['Start Docker Engine — your password', 'Connect to Docker']
      : ['Install Docker Engine and Docker Compose — your password, then a few minutes', 'Connect to Docker'];
  }

  /** The socket is a leftover nothing listens on (apt purge docker.io keeps /var/run/docker.sock until a reboot). */
  private deadSocket = false;

  private installed(): boolean {
    // DOCATZ_FAKE_NO_DOCKER: tests the "not installed" notice and Install on a computer that has it (the install
    // script then only adds what is missing).
    if (process.env.DOCATZ_FAKE_NO_DOCKER) return false;
    // A live socket counts too (Docker installed some other way): never install docker.io over it. A dead one with no
    // dockerd does not (found in the x64 VM, 2026-11-10: after a purge DoCatz offered Start instead of Install).
    return DOCKERD.some(existsSync) || (existsSync(LINUX_SOCKET) && !this.deadSocket);
  }

  /** Looks again whether a socket without dockerd is a leftover; installed() reads the answer. */
  private async probeSocket(): Promise<void> {
    this.deadSocket = !DOCKERD.some(existsSync) && existsSync(LINUX_SOCKET) && (await refused(LINUX_SOCKET));
  }

  private async version(): Promise<string> {
    const bin = DOCKERD.find(existsSync);
    if (!bin) return '';
    const m = /version ([\d.]+)/.exec((await run(bin, ['--version'], { timeout: 10_000 })).stdout);
    return m ? `Docker Engine ${m[1]}` : 'Docker Engine';
  }

  async status(): Promise<BackendStatus> {
    await this.probeSocket();
    const base = { manager: await this.version(), dir: this.installed() ? '/var/lib/docker' : '', running: null, gpu: await this.gpu() };
    if (!this.installed()) return { ...base, status: 'missing', message: 'DoCatz runs your containers on Docker Engine, which is not on this computer yet. DoCatz can install it from your package manager (docker.io and Docker Compose): one password prompt, then a few minutes.' };
    if (await this.sleeping()) return { ...base, status: 'sleeping', message: 'Docker Engine is off until something uses it; it starts in about a second.' };
    const active = await systemctl('is-active', 'docker');
    if (active === 'activating') return { ...base, status: 'starting', message: '' };
    if (active === 'deactivating') return { ...base, status: 'stopping', message: '' };
    if (active !== 'active') return { ...base, status: 'stopped', message: active === 'failed' ? 'Docker Engine failed to start: see the engine log.' : '' };
    if (!(await socketOpen())) return { ...base, status: 'stopped', message: 'Docker Engine runs, but this user cannot reach it yet: Start gives you access (one password prompt).' };
    return { ...base, status: 'running', message: '' };
  }

  async start(_config: EngineConfig, r: StepReporter): Promise<void> {
    // On-demand and asleep: one connection to the socket starts it — no password.
    if (await this.sleeping()) {
      r.step(0, 'Starting Docker Engine');
      await new Promise<void>((res) => {
        const s = createConnection({ path: LINUX_SOCKET });
        const done = () => (s.destroy(), res());
        s.setTimeout(5000, done);
        s.once('connect', done);
        s.once('error', done);
      });
      for (let i = 0; i < 60 && (await systemctl('is-active', 'docker.service')) !== 'active'; i++) await new Promise((res) => setTimeout(res, 500));
      return r.step(1);
    }
    await this.probeSocket();
    r.step(0, this.installed() ? 'Waiting for your password' : 'Waiting for your password, then installing (a few minutes)');
    const user = shq(userInfo().username);
    const sock = shq(LINUX_SOCKET);
    const install = this.installed()
      ? ''
      : `if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get install -y -qq docker.io >/dev/null 2>&1 || { apt-get update -qq >/dev/null && apt-get install -y -qq docker.io >/dev/null; }
  for p in docker-compose-v2 docker-compose-plugin; do apt-get install -y -qq "$p" >/dev/null 2>&1 && break; done
  apt-get install -y -qq acl >/dev/null 2>&1 || true
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y -q moby-engine docker-compose acl >/dev/null
else
  echo "No apt-get or dnf here: install Docker Engine from docs.docker.com/engine/install" >&2; exit 1
fi
`;
    // Enabled and started apart: `enable --now` answers 0 when the start fails, and DoCatz then waited 90 s for Docker
    // (Ubuntu x64 VM, 2026-11-25). reset-failed first: systemd refuses a 4th start within a minute.
    const res = await runAsRootLinux(
      `${install}groupadd -f docker
usermod -aG docker ${user}
systemctl reset-failed docker.socket docker.service 2>/dev/null || true
${onDemand() ? '' : 'systemctl enable docker'}
systemctl start ${onDemand() ? 'docker.socket docker.service' : 'docker'} || { echo "it did not start ($(systemctl show -p Result --value docker.service)): see the engine log" >&2; exit 1; }
for i in $(seq 1 30); do [ -S ${sock} ] && break; sleep 1; done
command -v setfacl >/dev/null 2>&1 && setfacl -m u:${user}:rw ${sock} || true`,
      r.signal,
    );
    if (r.signal.aborted) throw new Cancelled();
    if (!res.ok) throw new Error(res.cancelled ? 'Cancelled at the password prompt' : `Docker Engine: ${lastLine(res.message)}`);
    r.step(1);
  }

  /**
   * On-demand Docker (TODO #106, Linux's lighter option): asleep = docker.service down while docker.socket listens, so
   * the next connection starts it. Asked from systemd, never by touching the socket (that would start it).
   */
  async sleeping(): Promise<boolean> {
    if (!onDemand()) return false;
    const [service, socket] = await Promise.all([systemctl('is-active', 'docker.service'), systemctl('is-active', 'docker.socket')]);
    return socket === 'active' && !['active', 'activating', 'reloading'].includes(service);
  }

  canSleep(): boolean {
    return onDemand();
  }

  /** The idle stop: docker.service goes, docker.socket stays and starts it again on the next use (polkit rule, no password). */
  async sleep(): Promise<void> {
    const r = await run('systemctl', ['stop', '--no-ask-password', 'docker.service'], { timeout: 60_000 });
    if (r.code !== 0) throw new Error(`Docker Engine did not stop for idle: ${lastLine(r.stderr)}`);
  }

  /** Turns on-demand Docker on (socket activation, not at boot, the idle stop's polkit rule) or back off — one password. */
  /**
   * The computer's GPU for containers (user, 2026-12-04: as on Windows). Linux's Docker reaches it through the vendor's
   * container toolkit: NVIDIA's (nvidia-container-toolkit: its CDI spec and hook make Docker's `nvidia` driver, so
   * `--gpus all` and compose `driver: nvidia` work), AMD's (amd-ctk's CDI spec). Looked at once a minute at most.
   */
  async gpu(): Promise<EngineGpu | null> {
    if (this.gpuSeen && Date.now() - this.gpuSeen.at < 60_000) return this.gpuSeen.v;
    const v = await findGpu().catch(() => null);
    this.gpuSeen = { at: Date.now(), v };
    return v;
  }
  private gpuSeen: { at: number; v: EngineGpu | null } | null = null;

  /**
   * NVIDIA's container toolkit from NVIDIA's own repository (apt or dnf), its CDI spec, then Docker Engine restarts so
   * its `nvidia` driver appears: one password. The driver itself stays the distribution's (Additional Drivers).
   */
  async installGpu(): Promise<void> {
    const apt = existsSync('/usr/bin/apt-get');
    if (!apt && !existsSync('/usr/bin/dnf')) throw new Error('DoCatz sets up the GPU on Ubuntu / Debian (apt) and Fedora (dnf): install nvidia-container-toolkit from NVIDIA, then restart Docker Engine.');
    const repo = 'https://nvidia.github.io/libnvidia-container';
    const add = apt
      ? [
          `curl -fsSL ${repo}/gpgkey | gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg`,
          `curl -fsSL ${repo}/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' > /etc/apt/sources.list.d/nvidia-container-toolkit.list`,
          'apt-get update -o Dpkg::Lock::Timeout=180',
          'apt-get install -y nvidia-container-toolkit',
        ]
      : [`curl -fsSL ${repo}/stable/rpm/nvidia-container-toolkit.repo > /etc/yum.repos.d/nvidia-container-toolkit.repo`, 'dnf install -y nvidia-container-toolkit'];
    const script = [...add, 'mkdir -p /etc/cdi', 'nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml', 'systemctl is-active --quiet docker && systemctl restart docker || true'].join('\n');
    const r = await runAsRootLinux(script);
    this.gpuSeen = null;
    if (r.cancelled) throw new Error('Cancelled');
    if (!r.ok) throw new Error(`The GPU could not be set up: ${lastLine(r.message)}`);
  }

  async setOnDemand(on: boolean): Promise<void> {
    const user = shq(userInfo().username);
    const rule = `polkit.addRule(function (action, subject) {
  if (action.id == "org.freedesktop.systemd1.manage-units" && action.lookup("unit") == "docker.service" &&
      action.lookup("verb") == "stop" && subject.user == ${JSON.stringify(userInfo().username)}) return polkit.Result.YES;
});`;
    const script = on
      ? `systemctl enable docker.socket
systemctl disable docker.service
systemctl start docker.socket
mkdir -p /etc/polkit-1/rules.d
cat > ${shq(POLKIT_RULE)} <<'DOCATZ_RULE'
// DoCatz (on-demand Docker): ${user} may stop docker.service when nothing runs; docker.socket starts it again.
${rule}
DOCATZ_RULE
chmod 644 ${shq(POLKIT_RULE)}`
      : `rm -f ${shq(POLKIT_RULE)}
systemctl enable --now docker.service`;
    const res = await runAsRootLinux(script);
    if (!res.ok) throw new Error(res.cancelled ? 'Cancelled at the password prompt' : `Docker Engine could not be changed: ${lastLine(res.message)}`);
  }

  async stop(): Promise<void> {
    const res = await runAsRootLinux('systemctl stop docker.socket docker.service');
    if (!res.ok && !res.cancelled) throw new Error(`Docker Engine did not stop: ${lastLine(res.message)}`);
  }

  async reset(): Promise<void> {
    throw new Error('On Linux the engine is the system’s Docker Engine: DoCatz does not delete its data. Remove what you no longer need under Images, Volumes and Containers, or with docker system prune.');
  }

  async configure(): Promise<void> {
    // The computer's own CPUs, memory and disk: nothing to set.
  }

  async log(): Promise<string> {
    const r = await run('journalctl', ['-u', 'docker', '--no-pager', '-n', '300'], { timeout: 15_000 });
    return r.stdout.trim() || r.stderr.trim() || 'journalctl showed nothing (reading the system journal may need the adm group).';
  }

  dispose(): void {
    // Nothing of DoCatz's own runs for the engine.
  }
}
