<p align="center"><img src="resources/icon.png" width="128" height="128" alt="DoCatz"></p>

<h1 align="center">DoCatz</h1>
<p align="center"><em>If it fits, it ships.</em></p>
<p align="center">
  <a href="https://catzoid.com/docatz">Website</a> ·
  <a href="https://catzoid.com/docatz/download">Download</a> ·
  <a href="https://catzoid.com/docs">Docs</a> ·
  <a href="https://catzoid.com/community">Community</a>
</p>
<p align="center">If DoCatz helps you, a ⭐ on GitHub helps others find it.</p>

A free Docker engine and desktop for macOS, Windows and Linux: Docker runs in a small Linux VM on a Mac (Apple
silicon or Intel), in WSL 2 on Windows 10 / 11 and as the system's own Docker Engine on Linux. Your containers are
grouped by compose project with their logs, a terminal, their files and stats, and every container gets its own
HTTPS name without publishing a port — `https://web.shop.docatz.localhost`.

Part of [Catzoid](https://catzoid.com) — free, open-source developer tools with nine lives. All cats, no catch: no
account, no Pro tier, nothing locked behind a payment.

## What it does

- **The engine** — Standard or Lite. Standard is a Linux VM on Apple's Virtualization framework (through
  [Lima](https://lima-vm.io)) with fast file sharing and Rosetta for Intel images; WSL 2 on Windows; on Linux the
  system's Docker Engine, installed for you with one password if it is missing. CPUs, memory and disk are yours to
  set, per engine. Everything it downloads is pinned to a known checksum.
- **Lite, beta** — on a Mac, a small VM of our own ([DoCatz Engine](https://github.com/catzoidhub/DoCatz-Engine)):
  about 430 MB of memory when idle against Standard's 2.8 GB, as measured on our machine; after 15 minutes with
  nothing running it sleeps and gives the memory back, and the next docker command wakes it in about a second. On
  Windows, Lite puts the same WSL engine to sleep when idle.
- **Lighter when you want** — *Use less memory for WSL* on Windows; *Start Docker only when it is used* on Linux;
  *Keep the engine running after DoCatz quits* (beta), so containers and their names stay up with the window closed.
- **Your docker keeps working** — DoCatz brings docker, compose and buildx and adds a `docatz` context; nothing
  switches until you choose *Use DoCatz as the default*, so another Docker can stay side by side. *Move from another
  Docker* copies its images and volumes across and leaves the other one as it was.
- **Containers** — grouped by compose project; start, stop, restart, remove; live logs with search, a terminal
  inside, a file browser, CPU and memory. Compose files and a project's own `.env` open and edit in place, and every
  Up, Down, Pull or Build shows its run in the project's Output tab.
- **Images, volumes, networks** — sizes, who uses what, export and import, and clean-up that lists exactly what goes
  first.
- **Kubernetes, beta** — a local k3s cluster in one click on the same engine, so a docker-built image runs without a
  registry; a `LoadBalancer` Service opens on `localhost` and at `<name>.<namespace>.k8s.docatz.localhost`.
- **The family** — database containers open in [DBCatz](https://github.com/catzoidhub/DBCatz); API services, sockets
  and mock servers open in [DialCatz](https://github.com/catzoidhub/DialCatz); [DevCatz](https://github.com/catzoidhub/DevCatz)
  services show up next to your projects, and the domain, HTTPS certificate and URLs without a port are shared with it.
- **AI, optional** — Ask DoCatz in plain words, Explain with AI on a failing container's logs, write or fix a compose
  file. Off until you turn it on; container names and states go out, never environment values or secrets.
- **MCatzP** — 105 tools for your AI assistant through [MCatzP](https://github.com/catzoidhub/MCatzP), the one MCP
  server for every Catzoid app; anything that changes something waits for you to confirm in DoCatz.

## Install

Download the DMG from [catzoid.com/docatz/download](https://catzoid.com/docatz/download) — it picks the right
build for your Mac (Apple silicon or Intel, macOS 13 or later). Or with Homebrew — it asks you to trust a tap
that is not its own the first time:

```bash
brew tap catzoidhub/catz && brew trust catzoidhub/catz
brew install --cask docatz
```

The app is signed and notarized by Apple and updates itself (Settings → About → Check for Updates).

Windows 10 / 11 (x64): `DoCatz-Setup-<version>.exe` from the same page or the
[latest release](https://github.com/catzoidhub/DoCatz/releases/latest). It installs for your account only, no
administrator rights needed, and offers to install WSL 2 if it is missing. It is not code-signed yet (see Code signing below).

Linux (x64 and ARM64): `DoCatz-<version>-<arch>.AppImage` or `DoCatz-<version>-<arch>.deb` from the same page or the
[latest release](https://github.com/catzoidhub/DoCatz/releases/latest). The AppImage offers to install itself into
`~/Applications` with a menu entry on its first run; the `.deb` suits Ubuntu and Debian. Neither is signed yet.

## Build from source

```bash
bun install
bun run dev          # run it in development
bun run typecheck
bun run package      # a signed DMG in dist/ (notarized when a notarytool profile is set up)
```

Found a bug? Use **Help → Report a Bug…** in the app, or [open an issue](https://github.com/catzoidhub/DoCatz/issues).

## Code signing

macOS builds are signed with a Developer ID and notarized by Apple. **The Windows installer is not code-signed yet**:
the SignPath Foundation, which signs open-source projects for free, asks for a project with more history and public
use than DoCatz has today, and paid certificates are out of reach for now. Windows SmartScreen therefore warns when you
open the installer: choose **More info → Run anyway**. The installer is built by GitHub Actions from this repository,
so what you run is this source. Linux packages are built by GitHub Actions from this repository too, and are not signed either. Stars, issues and pull requests help DoCatz qualify for free signing later. Policy:
[catzoid.com/legal/code-signing](https://catzoid.com/legal/code-signing).

## How it is made

DoCatz is made by one person, with two others helping, and its code is written together with
[Claude by Anthropic](https://www.anthropic.com/claude), an AI assistant. They decide what the cat does, designs
it, tries every feature on a real computer and reviews every change before it ships — Claude writes and explains the
code with them. Every commit Claude helped with says so (`Co-Authored-By: Claude`), so you can read, test or question
any of it. Found something that looks wrong? Open an issue — a person reads every report.

Catzoid is an independent project; it is not made, sponsored or endorsed by Anthropic.

## Licence

DoCatz is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License
as published by the Free Software Foundation, version 3. It comes with no warranty. See [`LICENSE`](LICENSE).

The names Catzoid and DoCatz and the Catzoid cat are trademarks and are **not** covered by the licence: a fork must
use its own name and icon. See [`TRADEMARKS.md`](TRADEMARKS.md).

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md). Before your first pull request is merged you
sign the [contributor licence agreement](CLA.md) through the CLA check on the pull request — you keep the copyright of
your work. Questions and bug reports: [`SUPPORT.md`](SUPPORT.md); security problems, privately: [`SECURITY.md`](SECURITY.md).

Copyright © 2026 Mahryan Rakhmatullah
