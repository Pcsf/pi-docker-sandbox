# PI Docker Sandbox

A sandboxed Docker environment for the [PI coding agent](https://github.com/badlogic/pi-mono).

## Features

- **Filesystem isolation** — PI can only access explicitly mounted directories
- **Minimal toolset** — `git`, `jq`, `node`, `npm`, `ripgrep`, `octave`, `poppler` (`pdftotext`) and `tesseract` (reads scanned pages in English, Portuguese and Dutch) preinstalled
- **Non-root execution** — runs as unprivileged `pi` user
- **Security hardening** — dropped capabilities, no-new-privileges, read-only rootfs
- **OAuth login support** — use your Anthropic/GitHub/Google subscription
- **Local LLM support** — connect to Ollama/LM Studio on the host
- **Host tool mounting** — expose simple host binaries (python, ghdl, emacs, …) to the container via `--tools`
- **Unrestricted mode** — run with host-like access when you do not want Docker to be a sandbox
- **FPGA toolchain jobs** - run Vivado/Quartus jobs in their own containers via `--fpga`, without exposing the Docker socket ([broker/README.md](broker/README.md))
- **Local image generation** - pass the GPU render devices and the `h3-image` command via `--gpu`
- **Egress allow-list** - no network except the `host:port` and `local:PORT` entries of a list kept on the host, via `--egress-allowlist`
- **Extension development** — mount your extensions directory for seamless dev
- **Arch-based base image** — matches the glibc/ABI of an Arch host, so mounted host binaries load without version skew

## Quick Start

### 1. Build the image

```bash
cd pi-sandbox
./pi-docker --build   # builds, then starts PI (exit with ctrl+c twice)
```

`pi-docker` uses a rootless Docker daemon whenever one is running, and `--build` builds on that same daemon. Do not build with `sudo docker build`: that puts the image on the root daemon, which `pi-docker` never reads, so it keeps running the old image. To run `docker` commands by hand against the rootless daemon, point the CLI at it once:

```bash
docker context create rootless --docker "host=unix://$XDG_RUNTIME_DIR/docker.sock"
docker context use rootless
```

### 2. First-time OAuth login

```bash
./pi-docker --login
# Inside PI, run /login and select your provider
# Open the displayed URL in your host browser
# After login completes, exit PI (ctrl+c twice)
```

### 3. Run PI in a project

```bash
cd ~/my-project
pi-docker
```

## Usage

```bash
pi-docker                              # Run in current directory
pi-docker ~/extra-repo                 # Mount additional repo under /repos/extra-repo
pi-docker ~/repo1 ~/repo2              # Mount multiple extra directories
pi-docker --login                      # OAuth login mode
pi-docker --build                      # Rebuild image, then run
pi-docker --update                     # Move to the newest Pi, checked first
pi-docker --tools python,ghdl          # Mount individual host tools
pi-docker --tools emacs ~/extra-repo   # Combine with other options
pi-docker --host-apps                  # Full host application access (write jail)
pi-docker --host-apps --local          # Host apps + local LLMs
pi-docker --unrestricted               # Host-like access, no Docker sandboxing
pi-docker --git                        # Clone, pull, commit and push as you
pi-docker --git --gh                   # ...plus the GitHub API (pull requests, issues)
pi-docker --forgejo                    # Git over HTTPS and the API of a Forgejo/Gitea server
pi-docker --host-apps --fpga           # + FPGA toolchain jobs through fpga-run
pi-docker --host-apps --local --gpu    # + the GPUs and the h3-image command
pi-docker --host-apps --solidcraft     # + SolidCraft with its plugins, for the solidcraft skill
pi-docker --lan                        # Also reach the local network (blocked by default)
pi-docker --egress-allowlist --git     # No network but the allow-list (git over SSH included)
pi-docker --egress-allowlist --egress-add npm   # ...plus the list's [npm] group
pi-docker -- --provider anthropic      # Pass flags to PI after --
```

## Setup

### Prerequisites

- Docker installed and running
- `bun` on the host, for `--fpga` and `--egress-allowlist` (it runs their per-session helpers)
- `iptables` and `ip6tables` in the image (the Dockerfile installs them), for the default network's firewall
- `~/.pi/agent/` directory exists (created by previous PI installation)

### Skills

Skills are mounted from the `my-skills/skills` clone next to this repository, or from `~/.pi/agent/skills` when there is no such clone. Set a custom path:

```bash
# Add to your .zshrc / .bashrc:
export PI_SKILLS_DIR=~/path/to/your/skills
```

On the host, `~/.pi/agent/skills` is a folder with one link per skill, because Omarchy adds its own skill links there and fails when the folder is itself a symlink. Those links do not resolve in the container, so the clone is bind-mounted directly. It is read-only: skills are instructions other agents load too, so a session cannot rewrite them unless it was started with `--skills-write`.

### LifeOS package

When `~/.pi/agent/pi-lifeos.json` exists, `pi-docker` automatically mounts the
host-owned package, LifeOS runtime, skill library, and USER directory at their
real absolute paths. They are read-only in the normal restricted sandbox;
LifeOS adapter state remains writable under the mounted Pi config directory.

Install/configure it from the host repository once:

```bash
~/Documents/10-repos/11-gitRepo/pi-lifeos/scripts/install.sh --auto
pi-docker
# Inside Pi: /lifeos doctor
```

Use `--local` if Pulse on host port 31337 must be reachable. Unrestricted mode
also works but is no longer required merely to load LifeOS.

### Extensions

Set the extensions directory (default is `~/pi-extensions`):

```bash
# Add to your .zshrc / .bashrc:
export PI_EXTENSIONS_DIR=~/path/to/your/extensions
```

### Global instructions

List Markdown files in `PI_AGENT_RULES`, separated by colons, and pi-docker
concatenates them into `~/.pi/agent/AGENTS.md` before every launch. Pi loads
that file as user instructions in every session, so it always matches its
sources. An `AGENTS.md` that pi-docker did not write is never replaced, and a
source that cannot be read stops the launch.

```bash
export PI_AGENT_RULES=~/rules/agent.md:~/rules/style.md
```

### Host Tools

Mount host-installed tools into the container so the LLM can run them (e.g. to test code):

```bash
pi-docker --tools python,ghdl,octave
```

Each tool is auto-discovered via `which`, its shared-library dependencies are resolved via `ldd`, and sibling binaries / RPATH directories are pulled in automatically. Everything is mounted read-only into an isolated `/opt/host-tools/` tree. The entrypoint generates wrapper scripts that invoke the host's dynamic linker with `--library-path`, and exports `LD_LIBRARY_PATH` so child processes launched by `exec` (common in multi-binary tools like Octave) also find the right libs.

**How it works:**
- Tool binary → `/opt/host-tools/real/<name>` (read-only), wrapped by a script in `/opt/host-tools/bin/<name>` that's put on `PATH`.
- **Sibling binaries** (same directory, shared prefix — e.g. `octave-cli-11.1.0`, `octave-config-*`) → bind-mounted at their literal host paths so hardcoded `execve("/usr/bin/<sibling>")` calls resolve.
- **Non-glibc shared libs** → `/opt/host-tools/lib/<SONAME>` (e.g. `libfreetype.so.6`), exposed to child processes via `LD_LIBRARY_PATH`. Glibc family (`libc`, `libm`, `libpthread`, …) is intentionally excluded from this dir to avoid mixing host/container glibc.
- **Tool-specific lib subdirs** (anything that isn't a system lib dir like `/usr/lib`) → bind-mounted at their literal paths so `RPATH`/`RUNPATH` lookups succeed. `RPATH` is also read directly via `readelf` when available.
- **Runtime data** (`fonts`, `icons`, locale files, Octave's `.m` scripts, Python stdlib, …) → the host's `/usr/{bin,sbin,lib,lib32,lib64,libexec,share,include}` are bind-mounted at `/opt/host-tools/host-usr/*` (read-only). `XDG_DATA_DIRS` and `PATH` in the wrapper point at these. `/usr/local` and `/usr/src` are **not** mounted, to avoid exposing user-installed scripts that may embed secrets.

**Limitations:**
- Tool names must match what `which` finds on the host.
- If a tool expects writable config under `/usr/local` or spawns an unrelated binary via absolute path (outside its own sibling prefix), you may need to add it to `--tools` explicitly.
- Binaries from a host with *newer* glibc than the container's will fail with `GLIBC_x.xx not found`. The default Arch base image matches an Arch host's glibc, but if your host runs something newer, rebuild the image (`pi-docker --build`) so the container picks up the latest `archlinux:latest`.

**When *not* to use `--tools`:**

For applications that carry their own runtime ecosystem — package managers, plugin systems, autoload scripts, version-coupled data files — mounting the host binary is fragile. Octave is the canonical example: its `PKG_ADD` bootstrap calls builtins that only resolve under the full installed environment, which the mount-and-wrap approach can't recreate.

**For such apps, either install them directly in the container's `Dockerfile` (`octave` is preinstalled for this reason), or use `--host-apps` (see below) which exposes every host-installed app at once.**

Rule of thumb:
- **Standalone binaries** (`jq`, `ghdl`, small Python CLIs): `--tools` is fine.
- **Apps with their own package/plugin system**: add to `Dockerfile`, or use `--host-apps`.

### Host Apps Mode (`--host-apps`)

A looser sandbox that gives the container **full read access to every host-installed application**, while keeping writes confined. The sandbox becomes a *write jail* rather than a filesystem sandbox — similar to `distrobox` or Fedora's `toolbox`.

```bash
pi-docker --host-apps            # any host binary just works
pi-docker --host-apps --local    # + local LLMs
```

**What it mounts (read-only, at literal paths, overlaying the container):**
- `/usr/bin`, `/usr/sbin`, `/usr/lib`, `/usr/lib32`, `/usr/lib64`, `/usr/libexec`, `/usr/share`, `/usr/include`

**Not mounted** (kept container-local or excluded):
- `/usr/local`, `/usr/src` — may contain user-installed scripts with hardcoded secrets
- `/etc`, `/opt`, `/var`, `/home/<you>` — container has its own
- `$HOME/.ssh`, `$HOME/.aws`, etc. — never exposed unless you explicitly mount them as an extra path

**What stays writable:**
- `/workspace`, `/home/pi/.pi/`, `/tmp` (tmpfs)

**What stays enforced (same as default mode):**
- `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--read-only` rootfs
- Non-root `pi` user (UID 1000)
- Bridge network (or host network only with `--local`/`--login`)

**Tradeoffs:**
- **+** Every host app works out of the box: `octave`, `ghdl`, `vivado`, `matlab` (if in `/usr`), etc.
- **+** No `--tools` maintenance, no wrapper scripts, no library dance
- **−** The agent can *read* anything under host `/usr`. Most of `/usr/share` is package data, but still worth being aware of.
- **−** Writes are still blocked, but reads could go out via network (use with `--local` scoped to localhost services if you care).

**Requires:** host must have `node` somewhere on `/usr/bin` (the container's PI agent at `/opt/pi-agent/bin/pi` has a `#!/usr/bin/env node` shebang). Every Arch machine with `nodejs` installed satisfies this.

**When to prefer `--host-apps` over `--tools` + Dockerfile installs:**
- You have many host tools you'd otherwise have to enumerate in `--tools`
- You trust the agent's scope for the session and want frictionless access
- Tools depend on host-side config under `/usr/share` (fonts, themes, plugin packs)

**When to prefer the default sandbox:**
- You're running a task you don't fully trust
- You want the tightest possible read surface
- You're debugging and want reproducible, image-pinned tool versions

### Unrestricted Mode (`--unrestricted`, `--no-sandbox`)

Use this when you want PI to behave as closely as possible to a host install, with Docker no longer acting as the security boundary:

```bash
pi-docker --unrestricted
pi-docker --no-sandbox                 # alias
```

**What changes:**
- Runs with `--privileged`
- Runs as your host UID/GID and supplementary groups
- Uses your host `HOME`, `USER`, and `LOGNAME`
- Uses host networking
- Disables `--cap-drop=ALL`, `no-new-privileges`, read-only rootfs, and tmpfs write jails
- Keeps PI extension npm packages in isolated Docker volumes at `/pi-npm-global` and `/pi-npm-cache`
- Exposes the bundled PI packages to extensions through `NODE_PATH`
- Mounts host `/etc`, `/home`, `/media`, `/mnt`, `/root`, `/run`, `/srv`, `/tmp`, `/usr`, and `/var` read-write at their normal paths
- Mounts host `/` read-write at `/host`
- Starts in the real host path for your current directory instead of `/workspace`

`--unrestricted` supersedes `--tools` and `--host-apps`.

**Important:** host `/opt` is available at `/host/opt`, not mounted over `/opt`, because the container's PI agent is installed under `/opt/pi-agent`. Mounting host `/opt` at `/opt` would hide the bundled PI executable before it can start.

### Git, GitHub and Forgejo access (`--git`, `--gh`, `--forgejo`)

All three are off by default. The sandbox exists to contain an agent that can be
talked into things, and an agent that can push is an agent that can rewrite your
repositories, so credentials are opted into per session rather than inherited
from whatever the invoking shell happens to hold.

```bash
eval "$(ssh-agent -s)"          # if your session has no agent yet
ssh-add -c ~/.ssh/id_ed25519    # -c prompts on the host for every use

pi-docker --git                 # clone, pull, commit, push
```

`--git` forwards the **agent socket**, never a key file. The private key never
enters the container, and the container can ask the host agent for signatures
only while the session is alive, so nothing usable survives it. Your `user.name`
and `user.email` are passed in as well, so commits are authored correctly, and
`known_hosts` is mounted read-only with `StrictHostKeyChecking=yes` so a
tampered DNS answer cannot redirect a push.

Two ways to narrow what a session can reach:

- **A dedicated key.** Register a second SSH key on your forge, load it into its
  own agent, and point `PI_SSH_AUTH_SOCK` at that agent's socket. The session
  then reaches only the repositories that key is authorised for, and the key can
  be revoked without touching your everyday one.
- **Per-use confirmation.** `ssh-add -c` makes each signature raise a prompt on
  the host, so no push happens without you seeing it.

`--gh` additionally exposes a GitHub API token (`PI_GH_TOKEN`, otherwise the one
`gh auth token` returns) for pull requests and issues. It is a **separate flag
because a token is a different kind of secret**: it sits in the container's
environment where the agent can read and copy it, which is exactly what agent
forwarding avoids. Only pass it when the session needs the API, and prefer a
fine-grained token scoped to the repositories in play over a personal one. The
token is handed to Docker by name rather than by value, so it does not appear in
the command line that other processes on the host can read.

`--forgejo` does the same for a Forgejo or Gitea server reached over HTTPS, which
is the only way in when the server has SSH switched off:

```bash
export PI_FORGEJO_URL=https://git.example.com
pi-docker --forgejo             # clone, pull, push and call the API
```

The credential is `PI_FORGEJO_USER` and `PI_FORGEJO_TOKEN` when both are set,
otherwise whatever the host's git has stored for that server (`git credential
fill`). Inside the container it arrives as `FORGEJO_URL`, `FORGEJO_USER` and
`FORGEJO_TOKEN`, and git is given a credential helper that answers for that
server only, so the secret is never offered to another host. The API takes it as
basic auth: `curl -u "$FORGEJO_USER:$FORGEJO_TOKEN" "$FORGEJO_URL/api/v1/user"`.

Like `--gh`, the secret is readable by the agent. If the host's stored credential
is your account password, the session gets the whole account, so create an
access token limited to the scopes the session needs (Settings -> Applications)
and pass that instead.

### FPGA toolchain jobs (`--fpga`)

Starts a per-session broker on the host and mounts its socket plus the
`fpga-run` client. Inside the session, `fpga-run vivado -- make impl` runs the
job through the launcher configured for that profile, in the current directory,
and streams the log back. The broker refuses directories this session did not
mount and options its config does not list; the Docker socket itself never
enters the container. Setup and the config format: [broker/README.md](broker/README.md).

### Local network (`--lan`)

A session on the default network reaches the internet but not the local
network. Private and reserved addresses are refused: this machine's own LAN and
VPN addresses, the router, other devices at home, link-local addresses. Names
still resolve: the resolvers Docker hands the container stay reachable on port
53 only, since a home resolver is usually the router.

Over IPv6 the devices of a LAN hold public addresses, so pi-docker also passes
the IPv6 prefixes the host is directly on (`ip -6 route`), and those are
refused together with the reserved IPv6 ranges; other public IPv6 addresses
pass. An internal IPv6 network that is reached through a router is not known to
the host this way and is not refused.

pi-docker starts one small container per session (`pi-sandbox-net-<pid>`, from
the same image) that sets these rules with `lan/block.sh` and holds the only
capability that can change them (`NET_ADMIN`). The session joins that
container's network and keeps all capabilities dropped, so it cannot lift the
rules, as root either. Both containers end with the session; one left behind by
a launcher that was killed outright is removed at the next start. If the rules
cannot be set, the session does not start.

`--lan` skips all of this and gives the session the plain bridge network, with
the local network reachable. `--local`, `--login` and `--unrestricted` use the
host's network and `--egress-allowlist` has none, so the firewall does not
apply to them.

Tests: `cd lan && bun test` (needs Docker with IPv6 networks, the image and a
LAN address on the host; it makes and removes an IPv6 network of its own).

### Egress allow-list (`--egress-allowlist`)

For a session that holds private data and reads untrusted content. The
container gets no network (`--network none`, loopback only), so a subverted
session cannot send anything anywhere except to the places you listed.

pi-docker starts one proxy per session on the host (`egress/proxy.ts`) that
listens on a unix socket in a private per-session directory, mounted at
`/run/pi-egress`. Inside the container a relay (`egress/relay.ts`), started by
the wrapper entrypoint `egress/entrypoint.sh` before it runs the image's own
entrypoint, listens on loopback ports and passes each connection to that
socket. Every decision is made by the proxy, on the host:

- `HTTP_PROXY` and `HTTPS_PROXY` (and their lowercase forms) point at
  `http://127.0.0.1:3128`; plain HTTP requests and `CONNECT host:port` tunnels
  through it reach listed `host:port` entries, so HTTPS and SSH work too.
  `NO_PROXY` covers loopback, and `NODE_USE_ENV_PROXY=1` makes Node's built-in
  `fetch` use the proxy.
- A `local:PORT` entry makes the host's `127.0.0.1:PORT` appear at
  `127.0.0.1:PORT` and `[::1]:PORT` in the container, so a model provider set to
  `http://localhost:8094/v1` works unchanged.
- ssh tunnels every connection through the proxy
  (`/etc/ssh/ssh_config.d/50-pi-egress.conf`), so git over SSH works for a
  listed `github.com:22`; with `--git` the forwarded agent is used as before.

The list is `~/.config/pi-sandbox/egress-allow.txt` (override with
`PI_EGRESS_ALLOW`). It stays on the host and is never mounted into the
container. pi-docker never creates it: copy `egress/egress-allow.example.txt`
and edit it.

```
# One entry per line; # starts a comment.
local:8094               # the host's 127.0.0.1:8094
forge.example.org:443    # host:port (your git server)
github.com:22
[2001:db8::10]:443       # an IPv6 address

[npm]                    # a named group, used only with --egress-add npm
registry.npmjs.org:443
```

- Entries before any `[group]` header, or under `[default]`, always apply. A
  named group applies only when the session asks for it:
  `pi-docker --egress-allowlist --egress-add npm,pypi`. An unknown group or a
  malformed line stops the launch and names the line.
- Matching is exact on host and port, case-insensitive on the host: no
  wildcards and no subdomains. `github.com:22` allows neither
  `api.github.com:22` nor `github.com:443`.
- A name that is not listed is refused without being looked up, so it cannot
  carry data out through DNS either.
- A listed name must resolve to a public address, and the proxy connects to the
  address it checked. A name that resolves to a loopback, link-local, private or
  shared (100.64.0.0/10) address is refused, so DNS cannot turn an entry into a
  way to reach services on this machine or the LAN. To reach such a service,
  list its address literally (`192.168.1.20:443`), `localhost:PORT`, or use
  `local:PORT`.

Every decision is logged on the host, one line each, in
`~/.local/state/pi-sandbox/egress.log`:

```
2026-11-22T08:39:28.496Z egress pi-sandbox-3293866: denied CONNECT example.com:443: not in the allow-list
2026-11-22T08:39:28.710Z egress pi-sandbox-3293866: allowed CONNECT github.com:22 -> 140.82.121.3
```

What stops working: web search and page fetches, package installs unless the
registry is listed or its group added, cloud model providers unless their API
host is listed, and anything else not on the list. A program that ignores the
proxy variables gets no network at all.

`--egress-allowlist` cannot be combined with `--local` or `--login`, which use
the host network; `--unrestricted` ignores it. The proxy stops with the
session, also when the session is killed outright. If a `local:` entry needs
port 3128, set `PI_EGRESS_PROXY_PORT` to move the proxy.

Dependencies: `bun` on the host (runs `egress/proxy.ts`); the image's own bun
runs the relay. Tests: `cd egress && bun test`.

### GPUs and local image generation (`--gpu`)

Passes the host's render devices (`/dev/dri/renderD*`, not the card nodes, so
the session cannot drive a display) and mounts the local image generator
read-only: the `h3-image` command at `/usr/local/bin/h3-image`, its `sd-cli`
and its model folder under `/opt/h3-image/`. Inside the session `h3-image
--check` reports which GPU can take a run, and images land in `./h3-image` of
the working directory. It needs `--host-apps`, because the Vulkan drivers come
from the host's `/usr`. With `--local`, the host's `/sys` is also mounted
read-only: a rootless container on the host network gets an empty `/sys`, and
Vulkan finds no device without it. That makes hardware identifiers readable
(drive and USB serials, MAC addresses), as in any container on the bridge
network; the host's service tree under `/sys/fs/cgroup` is hidden. `PI_H3_IMAGE`, `PI_H3_SD_DIR` and
`PI_H3_MODELS` override where the three parts are found; when they are missing
only the devices are passed.

Dependencies: the `h3-image` command, a Vulkan build of stable-diffusion.cpp
and the MiniMax-H3-Image model files on the host.

### SolidCraft (`--solidcraft`)

Lets a session design parts with the `solidcraft` skill, without a window and
without MCP. It mounts read-only `solidcraft-cli` at
`/usr/local/bin/solidcraft-cli` and the installed plugins at
`/opt/solidcraft/plugins`. Each folder the user approved for a plugin in
SolidCraft (`.grants/*.json` in the plugin folder) is mounted at its own host
path, writable only when the approval allows writing. The session cannot change
the approvals or the plugins. It needs `--host-apps`, because the skill's
script runs on the host's `python3`. The program is looked up at every start, so
a SolidCraft update needs nothing here; `PI_SOLIDCRAFT_CLI` and
`PI_SOLIDCRAFT_PLUGINS` name other places. Where SolidCraft is not installed, the
session says so and starts without it.

A session cannot see whether SolidCraft's window is open on the host. Do not
have the same design open in both.

Dependencies: SolidCraft (proven with 0.71.0) and `jq` on the host.

### Local LLMs (Ollama / LM Studio)

Use the `--local` flag to enable host networking so the container can reach local LLM servers. This is required because servers like LM Studio typically bind to `127.0.0.1` only, which is unreachable from Docker's default bridge network.

```bash
pi-docker --local                      # local LLMs only
pi-docker --local --tools python       # local LLMs + host tools
```

Configure `~/.pi/agent/models.json` with `localhost` URLs as usual:

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [
        { "id": "llama3.1:8b" }
      ]
    },
    "lm-studio": {
      "baseUrl": "http://localhost:1234/v1",
      "api": "openai-completions",
      "apiKey": "lm-studio",
      "models": [
        { "id": "your-model-name" }
      ]
    }
  }
}
```

### Installation (symlink to PATH)

```bash
ln -s "$(pwd)/pi-docker" ~/.local/bin/pi-docker
```

## Container Paths

| Host Path | Container Path | Mode | Type |
|---|---|---|---|
| Current directory | `/workspace` | read-write | bind mount |
| `~/.pi/agent/` | `/home/pi/.pi/agent/` | read-write | bind mount |
| LifeOS package/runtime/skills/USER (from `pi-lifeos.json`) | same host absolute paths | read-only | bind mounts |
| Skills dir | `/home/pi/.pi/agent/skills/` | read-only (read-write with `--skills-write`) | bind mount |
| Extensions dir | `/home/pi/.pi/agent/extensions/` | read-write | bind mount |
| Extra paths | `/repos/<dirname>` | read-write | bind mount |
| Extra paths — `--unrestricted` | same absolute path | read-write | bind mount |
| npm packages | `/home/pi/.npm-global/` | read-write | named volume |
| npm cache | `/home/pi/.npm/` | read-write | named volume |
| Host tools (binary) — `--tools` | `/opt/host-tools/real/<name>` | read-only | bind mount |
| Host tools (non-glibc libs) — `--tools` | `/opt/host-tools/lib/` | read-only | bind mount |
| Host tools (siblings, RPATH dirs) — `--tools` | original host path | read-only | bind mount |
| Host `/usr/{bin,lib,…}` — `--tools` | `/opt/host-tools/host-usr/` | read-only | bind mount |
| Host tools (wrappers) — `--tools` | `/opt/host-tools/bin/` | read-write | tmpfs |
| Host `/usr/{bin,sbin,lib,lib32,lib64,libexec,share,include}` — `--host-apps` | same path | read-only | bind mount |
| Host `/etc`, `/home`, `/media`, `/mnt`, `/root`, `/run`, `/srv`, `/tmp`, `/usr`, `/var` — `--unrestricted` | same path | read-write | bind mount |
| Host `/` — `--unrestricted` | `/host` | read-write | bind mount |
| npm packages — `--unrestricted` | `/pi-npm-global/` | read-write | named volume |
| npm cache — `--unrestricted` | `/pi-npm-cache/` | read-write | named volume |
| Broker socket directory - `--fpga` | `/run/pi-broker/` | read-write | bind mount |
| `broker/fpga-run.ts` - `--fpga` | `/usr/local/bin/fpga-run` | read-only | bind mount |
| `/dev/dri/renderD*` - `--gpu` | same path | device | device |
| `h3-image`, `sd-cli` folder, model folder - `--gpu` | `/usr/local/bin/h3-image`, `/opt/h3-image/bin`, `/opt/h3-image/models` | read-only | bind mount |
| `solidcraft-cli`, plugin folder - `--solidcraft` | `/usr/local/bin/solidcraft-cli`, `/opt/solidcraft/plugins` | read-only | bind mount |
| Folders approved for a SolidCraft plugin - `--solidcraft` | same path | as approved | bind mount |
| Host `/sys` - `--gpu` with `--local` | `/sys` | read-only | bind mount |
| Egress socket directory - `--egress-allowlist` | `/run/pi-egress/` | read-write | bind mount |
| `egress/entrypoint.sh`, `egress/relay.ts` - `--egress-allowlist` | `/opt/pi-egress/entrypoint.sh`, `/opt/pi-egress/relay.ts` | read-only | bind mount |
| `egress/ssh_config` - `--egress-allowlist` | `/etc/ssh/ssh_config.d/50-pi-egress.conf` | read-only | bind mount |
| `/tmp` | `/tmp` | read-write | tmpfs |
| `~/.cache` | `/home/pi/.cache/` | read-write | tmpfs |

Named volumes (`pi-sandbox-npm-global`, `pi-sandbox-npm-cache`) persist between runs so extensions only install once.

## Updating PI

```bash
pi-docker --update
```

It looks up the newest Pi on npm, builds it as `pi-sandbox:candidate`, checks that this image reports the new version, and runs one test turn in it: Pi has to use its bash tool, answer, and exit cleanly. Only then does the new image become `pi-sandbox` and `ARG PI_VERSION` in the `Dockerfile` change. When a step fails, your image and the `Dockerfile` stay as they were. It needs `curl` and `jq` on the host.

The test turn uses your default model and extensions, with host networking. To test another setup, give its options: `pi-docker --host-apps --egress-allowlist --update`. `PI_UPDATE_TURN=false` skips the turn, for example when no model is running, and `PI_UPDATE_TIMEOUT` sets its limit in seconds (180).

To go back, run `docker tag pi-sandbox:previous pi-sandbox` and restore the `Dockerfile`.

`ARG BUN_VERSION` is the separate bun runtime, with its own version numbers; `--update` leaves it alone. Change it by hand and run `pi-docker --build`.

After an update, clear cached extensions if you use `--unrestricted`: `docker volume rm pi-sandbox-npm-global pi-sandbox-npm-cache` (on the rootless daemon, if you use one). The next run reinstalls them.

Because the base image is `archlinux:latest` (rolling), a rebuild also refreshes the container's glibc and system libs. If a host binary starts failing with `GLIBC_x.xx not found` after a host system update, rerun `pi-docker --build` to resync.

## Uninstalling Host PI

After verifying the container works:

```bash
npm uninstall -g @mariozechner/pi-coding-agent @earendil-works/pi-coding-agent
npm uninstall -g @aliou/pi-extension-dev @plannotator/pi-extension @tmustier/pi-skill-creator pi-planning-with-files pi-subagents
```

Keep `~/.pi/agent/auth.json` and `models.json` — the container uses them.

## Security

- Runs as non-root user (`pi`, UID 1000)
- All Linux capabilities dropped (`--cap-drop=ALL`)
- No privilege escalation (`--security-opt=no-new-privileges`)
- Read-only root filesystem (`--read-only`)
- tmpfs for `/tmp` (no persistent writes outside mounts)
- No `--network host` in normal mode (only in `--login` mode)
- No route to the local network in normal mode: private and reserved addresses are refused unless `--lan` is passed
- No network at all under `--egress-allowlist`, except what its host-side allow-list names
- No git, GitHub or Forgejo credentials unless `--git` / `--gh` / `--forgejo` is passed, and `--git`
  forwards an agent socket rather than any key material
