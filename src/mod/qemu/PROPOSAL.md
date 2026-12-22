# VM Manager for ArozOS: proposal

Status, 2026-12-22: the root path of phase 1 is verified on Debian 12
(privilege drop, KVM, scopes, a service restart and a clean power-off on a
host reboot), and the test fixed a start race; see "Verified here" below.

Status, 2026-11-29: phases 1 to 4 are built (details below); phases 3
and 4 have been tested against the real QEMU and through the ArozOS API,
not yet clicked through in a browser. Phases 5 to 8 are planned in
section 8: bridged networking, USB and sound, shared clipboard and folders,
and VMs on cluster nodes.

Status, 2026-11-28: **stage 1 done** (this proposal,
[`installer/install-qemu.sh`](../../../installer/install-qemu.sh) and
[`installer/uninstall-qemu.sh`](../../../installer/uninstall-qemu.sh)) and
**phase 1 (engine) built**: this package, wired in
[`src/qemu.go`](../../qemu.go), and **phase 2 (web app) built** in
[`src/web/VMManager/`](../../web/VMManager/): main window, new VM wizard,
settings dialog, readiness checklist, VM screen (noVNC 1.7.0 vendored under
`script/novnc/`) and six languages. The "VM Manager" desktop module is
registered for admins on Linux x86_64 / ARM64. Phase 2 has not yet been
clicked through in a real browser (see the session notes); the API under it
is tested.

### Where phase 1 differs from the plan below

- **No `-daemonize`.** QEMU runs in the foreground inside its systemd scope
  (`systemd-run --scope` execs it, so the pid is QEMU's own), or in its own
  session without systemd. `-daemonize` forks, which the seccomp `spawn=deny`
  policy forbids.
- **Sandbox and privilege drop.** `elevateprivileges=deny` is only set when
  QEMU does not switch user: `-runas` / `-run-with user=` need `setuid`, and
  once QEMU runs as `arozos-vm` it cannot regain root anyway.
- **ISOs are opened by path, not passed as descriptors.** QEMU opens every
  command-line file before it drops to `arozos-vm`, so starting from an ISO on
  a user drive works without fd passing. Descriptor passing is still needed
  for changing the disc of a running VM (phase 3).
- **As root, sockets live in `/run/arozos-vm/<id>`**, owned by `arozos-vm`,
  not in `system/vm/run/`. QEMU writes screenshots there after dropping
  privileges, and the ArozOS folder is often behind a private home folder
  (`/home/<user>` is `0700` on Debian 12). For the same reason swtpm only
  drops to `arozos-vm` when that account can reach the VM folder, and
  otherwise stays root and says so in the log. Re-adoption looks in every
  possible run folder.
- **Port forwards change live** (pulled forward from phase 3): saving the
  settings of a running VM applies only the difference through QEMU's
  `hostfwd_add` / `hostfwd_remove` monitor commands and undoes the steps
  already taken if one fails. Host ports below 1024 can only be added while
  the VM is off when QEMU runs as `arozos-vm`.
- **One screen window per VM:** the screen is `console.html#<vm id>` and
  calls `ao_module_makeSingleInstance(true)`, a new opt-in mode of the
  ao_module function that matches path and hash and brings the existing
  window forward.
- **Phase 3 as built:**
  - Shut down uses the QEMU guest agent when one answers (`qga.go`,
    `guest-shutdown`), else the ACPI power button; the agent also gives the
    guest's OS name and addresses.
  - Discs change while the VM runs: ArozOS opens the file and passes the
    descriptor (`add-fd`, `/dev/fdset/N`). Driver discs live in
    `system/vm/drivers` as `vmdrivers:/<name>.iso`.
  - Disks can be added, grown (live with `block_resize`), removed, and
    imported from qcow2 / raw / VMDK / VDI / VHDX / VHD with progress.
    Imports of images that name other files (backing file, data file, split
    VMDK) are refused so a crafted image cannot pull host files in.
  - The wizard can start from an existing image, and offers VirtIO with the
    driver disc for Windows. The screen window has a Disc menu.
- **Phase 4 as built:**
  - Snapshots live inside the qcow2 images (disks and UEFI variables) as
    internal snapshots, so a VM stays one folder. Off: `qemu-img snapshot`.
    Running: QMP `snapshot-save` / `snapshot-load` / `snapshot-delete` jobs,
    with the memory in the first disk; the TPM state is copied beside them.
    Restoring a live snapshot of a powered off VM marks it to continue from
    there: the next start begins paused (`-S`) and loads the snapshot over
    QMP, because `-loadvm` looks for the memory in the first image, which is
    the UEFI variables. Memory is only loaded into unchanged hardware.
  - Clones are full copies (`qemu-img convert`, no snapshots) with a new id,
    UUID and MAC and no port forwards. Clones and imports are written into a
    `.partial-<id>` folder; a failed one stays listed with its error until
    deleted.
  - Export writes an `.arozvm` bundle (a tar of the VM folder, snapshots and
    TPM included) or an `.ova` (OVF 1.0 plus streamOptimized VMDK, readable
    by VirtualBox and VMware; UEFI as the VMware `firmware` key). Import
    takes both, checks every name and image (no links, no files outside the
    expected names, no images naming other files) and fits CPUs and memory to
    this host.
  - "Publish as app" sits next to each TCP forward in the details pane and
    opens Container Apps with `#target=127.0.0.1:<port>&name=...`.
  - System Settings > Virtual Machines > VM Engine (`src/web/SystemAO/vm/`)
    shows the engine, sets shutdown behaviour, the memory reserve and the
    autostart delay (`system/vm/engine.json`), and manages libraries.
  - R7: the File Manager refuses to move, rename or delete the folder of a VM
    in use and any added library folder. WebDAV, SFTP and SMB do not ask yet.
- **Libraries live in `system/vm/libraries.json`**, not in the system
  database, so a VM setup is one folder to back up.
- **Machine types are pinned at creation** (`q35` becomes `pc-q35-7.2`), so a
  QEMU upgrade does not change the hardware Windows sees.
- **Verified here:** unit tests with a fake QEMU (the full lifecycle, with
  the race detector), an opt-in integration test against the real QEMU 7.2
  (`AROZOS_QEMU_IT=1 go test ./mod/qemu/ -run Integration -v`: BIOS VM, and
  UEFI with Secure Boot, qcow2 NVRAM and swtpm), and the real ArozOS binary
  driven with curl (create from an ISO on `user:/`, start, stats, screenshot,
  VNC WebSocket, ArozOS restart with the VM picked up again, power off,
  delete).
- **Root path verified on 2026-12-22** (Debian 12, QEMU 7.2, a Debian 13
  guest with the guest agent, ArozOS as a root systemd service):
  - QEMU runs as `arozos-vm` with KVM in its own scope
    `arozos-vm-<id>.scope` in `system.slice`, ordered
    `Before=shutdown.target <ArozOS unit>`.
  - `systemctl restart` of the service leaves the VM running: same QEMU
    process, picked up again with its uptime and guest agent.
  - On a host reboot ArozOS saw `stopping`, shut the VM down through the
    guest agent (`guest-shutdown`) and let go 1.6 s after systemd began
    stopping it. systemd never stopped the scope itself: it ended when the
    guest was off, and only then did the host go down.
  - The test found a race: right after a fork the kernel shows an empty
    command line until the new program is loaded, which takes milliseconds
    when `systemd-run` or QEMU is not in the page cache. The start check
    asked for the marker, so the first start after every boot failed and
    QEMU then found its run folder removed. The start check now only asks
    whether the process runs (`TestStartWhileCommandLineBlank`, `TestAlive`).
    It failed 3 of 3 cold starts before the fix and passed 5 of 5 after.
- **Not verified yet:** ARM64 hosts, Ubuntu 24.04.
- **Known limit:** a non-root ArozOS run by a systemd service has no scope of
  its own to put QEMU in, so restarting that service stops its VMs.

ArozOS can already run containers (Docker Manager). This proposal adds
**virtual machines**: an admin picks an installation disc (a Linux or Windows
ISO) from their drives, answers a few plain questions, and gets a running VM
whose screen opens in the browser. The app should feel like VirtualBox: a list
of machines on the left, the selected machine's details and a live preview on
the right, a wizard for new machines and a settings dialog with safe defaults.

## 1. Decisions taken

| Question | Decision |
|---|---|
| Who can use VMs | **Admins only**, like Docker Manager. VMs for other users are not planned for now (every VM still records its creator). |
| Host platforms | **Linux on x86_64 and ARM64** (PCs, servers, Raspberry Pi 4/5 with a 64-bit OS), with KVM acceleration. Other hosts build fine and show "not supported". |
| Networking | **NAT with port forwarding.** The VM reaches the internet and the LAN; services inside it (SSH, RDP, a web server) are exposed through forwarded host ports. |
| Lifetime | **VMs keep running when ArozOS stops or restarts** (OTA update, `systemctl restart`). ArozOS finds them again when it comes back. |
| Engine | **QEMU driven directly**, no libvirt (section 3.1). |

Not in the first release, and planned as phases 5 to 8 (section 8): bridged
networking (own LAN IP), USB passthrough, guest sound, shared clipboard and
folders, placing VMs on cluster nodes. Not planned for now: VMs for users who
are not admins, and an AGI library for VMs. Out of scope: PCI passthrough,
Windows or macOS hosts, emulating another CPU architecture (an x86 VM on a
Raspberry Pi), live migration.

## 2. What the admin sees

### 2.1 Main window

```
+------------------------------------------------------------------------------+
| [New] [Settings] [Start] [Pause] [Reset] [Shut down v] [Open screen]         |
+-----------------------+------------------------------------------------------+
| [W] Windows 11        |  Windows 11                    Running   1:42:13     |
|     Running           |  +----------------------+   CPU   34 %  (4 cores)    |
| [L] Ubuntu 24.04      |  |                      |   RAM   3.1 / 4.0 GB       |
|     Powered off       |  |  live screen preview |   Disk  read 2.1 MB/s      |
| [L] Debian test       |  |  (click to open)     |         write 0.4 MB/s     |
|     Paused            |  +----------------------+   Accel KVM                |
|                       |                                                      |
|                       |  General  Windows 11 (64-bit), folder vm-3f9a1c02    |
|                       |  System   4 CPUs, 4 GB RAM, UEFI + Secure Boot, TPM  |
|                       |  Display  Standard VGA, opens in the browser         |
|                       |  Storage  SATA disk 64 GB (12.3 GB used)             |
|                       |           CD  Win11_24H2_English_x64.iso  [Change]   |
|                       |  Network  NAT. RDP: host port 3390 -> guest 3389     |
+-----------------------+------------------------------------------------------+
| Host: 12 threads, 31 GB RAM, KVM on.  Running VMs: 1 (4 GB RAM in use)       |
+------------------------------------------------------------------------------+
```

- **States** shown with a coloured badge: Powered off, Starting, Running,
  Paused, Shutting down, Stopped unexpectedly (with a link to the log), and
  "Paused: host disk full" (QEMU pauses on a write error instead of corrupting
  the disk).
- **Live preview** refreshes every 2 s while the window is visible, and the
  last frame is kept when the VM powers off.
- Toolbar buttons enable and disable themselves by state. **Shut down** sends
  the ACPI power button. If the guest is still on after 60 s, a dialog offers
  **Power off**, which explains that unsaved work in the VM is lost.
- The status bar warns before the running VMs plus the one being started
  would take more than the host's RAM minus a 1 GB reserve.

### 2.2 New VM wizard (four steps)

1. **Name and installation disc.** "Choose an ISO from my files" opens the
   ArozOS file selector. The OS type is guessed from the ISO volume label and
   file name ("CCCOMA_X64FRE..." is Windows, "Ubuntu 24.04 LTS amd64" is
   Ubuntu). The guess is shown as an editable dropdown with an icon, and an
   ARM ISO on an x86 host (or the reverse) gets a clear warning.
2. **Hardware.** A memory slider and a CPU slider, each with green / amber /
   red zones worked out from the host (green up to half the RAM and threads)
   and the OS's minimum marked. Firmware, Secure Boot and TPM are chosen by
   the OS preset and stay under "Show advanced".
3. **Hard disk.** Create a new disk (size slider, with "grows as files are
   written, X GB free in this location"), use an existing image (`.qcow2`,
   `.img`/`.raw`, `.vmdk`, `.vdi`, `.vhdx`, copied or converted into the VM
   folder, so VirtualBox and VMware disks can be brought over), or no disk.
4. **Summary** in plain words, with "Start the VM now" and "Open its screen"
   ticked by default.

### 2.3 Settings dialog

| Tab | Contents | While running |
|---|---|---|
| General | Name, OS type, description, "Start with ArozOS" | Name and description only |
| System | Memory, CPUs, firmware (BIOS / UEFI), Secure Boot, TPM, boot order | Locked |
| Display | Graphics adapter | Locked |
| Storage | Disks and CD drives: add, resize, remove (keep or delete the file), change or eject the ISO | ISO change and eject only |
| Network | Adapter on/off, model, MAC, port forwarding table with presets (SSH 22, RDP 3389, HTTP 80, HTTPS 443) | Port forwards can be added and removed |
| Advanced | Machine type, CPU model, and the generated QEMU command line (read only, for learning and bug reports) | Read only |

Locked fields stay visible with the hint "Power off the VM to change this".
No field accepts free-form QEMU arguments (section 5).

### 2.4 Screen (console) window

A noVNC canvas in its own ArozOS float window, scaled to fit. Toolbar: Send
Ctrl+Alt+Del, other key combos (Ctrl+Alt+F1..F7, Win key), "Type text"
(sends clipboard text as keystrokes, handy for passwords), change CD,
screenshot (saved to the admin's drive), full screen, power menu. A USB
tablet device keeps the guest pointer under the browser pointer, so there is
no "mouse capture" to explain to beginners. noVNC sends raw key codes (QEMU's
extended key event), so the keyboard layout set inside the guest is the one
that counts.

### 2.5 Readiness page

The app is registered for admins on every Linux x86_64 / ARM64 host, even
when QEMU is missing. (Docker Manager hides itself instead.) A beginner who
opens it on an unprepared host gets a checklist instead of an empty list:
QEMU found (version), KVM usable, UEFI firmware, Secure Boot keys (needed by
Windows 11), TPM emulator, free space where VMs are stored. Each red line
says what to do, which is usually to run one command:

```bash
sudo bash installer/install-qemu.sh
```

Admins who do not want the app can switch it off in Add & Remove Module or
start ArozOS with `-enable_vm=false`.

## 3. Architecture

```
 Browser (VM Manager, noVNC)
    |  HTTPS: /system/vm/*  (admin-only prout router)
    |  WebSocket: /system/vm/console/vnc?id=   (VNC bytes, session-authenticated)
    v
 ArozOS core -- mod/qemu ---------------------------------------------------+
    |  VM store (vm.json per VM)   argv builder   QMP client   VNC bridge     |
    |  host detection              launcher       stats        presets        |
    +-----+------------------------+-------------------------+----------------+
          | unix socket: QMP       | unix socket: VNC        | starts
          v                        v                         v
 qemu-system-x86_64 / qemu-system-aarch64   (one process per VM, own systemd scope)
          | unix socket
          v
 swtpm (only for VMs with a TPM)
```

### 3.1 Why QEMU directly, not libvirt

- **Fewer moving parts.** Only the QEMU binaries are needed, with no daemon,
  no XML and no extra network or storage objects for beginners to break.
  This matches how Docker Manager drives the `docker` CLI.
- **Pure Go control.** QMP (QEMU's JSON control protocol) over a unix socket
  takes a couple of hundred lines. The `go-libvirt` style bindings are either
  CGO or a second protocol to maintain. **No new Go module is needed**:
  `gorilla/websocket` and `creack/pty` are already in `go.mod`.
- **ArozOS owns the VM definition**, so it can describe each setting in plain
  language and validate it, and the folder of a VM is self-contained and
  portable.

The cost is that ArozOS has to do what libvirt would: keep processes alive,
find them again after a restart, and handle firmware and TPM. Sections 3.4 to
3.8 cover each.

### 3.2 Code layout

Mirrors Docker: a library package, a thin wiring file, a web app.

| Path | Purpose |
|---|---|
| `src/mod/qemu/detect.go` | Find `qemu-system-<arch>` and `qemu-img`, read their versions, accelerators (`-accel help`), devices (`-device help`), firmware descriptors, `swtpm`, `/dev/kvm` access |
| `src/mod/qemu/config.go` | `VMConfig` (the `vm.json` shape), defaults and validation |
| `src/mod/qemu/presets.go` | OS presets (section 3.9) and ISO-label guessing |
| `src/mod/qemu/argv.go` | Pure function `BuildArgs(cfg, host) []string`, golden-tested, with QEMU comma escaping |
| `src/mod/qemu/qmp.go` | Minimal QMP client: greeting, capabilities, commands, events, fd passing |
| `src/mod/qemu/launch_linux.go` / `launch_other.go` | Start under a systemd scope or as a daemon, privilege drop; stub elsewhere |
| `src/mod/qemu/store.go` | VM libraries on disk, scan at boot, re-adopt running VMs |
| `src/mod/qemu/stats.go` (+ `_linux`) | CPU and RSS from `/proc/<pid>`, block stats from QMP |
| `src/mod/qemu/vnc.go` | WebSocket to VNC unix-socket bridge |
| `src/mod/qemu/disk.go` | `qemu-img` create, info, resize, convert (with progress), snapshots |
| `src/mod/qemu/handlers.go` | HTTP handlers |
| `src/qemu.go` | `QemuServiceInit()`: flag check, manager, admin router, module registration; called from `startup.go` after `DockerServiceInit` |
| `src/flags.go` | `-enable_vm` (default true), `vmManager` |
| `src/web/VMManager/` | The web app: `index.html`, `console.html`, `script/vmmanager.js`, vendored noVNC in `script/novnc/`, icons in `img/`, `locale/` (zh-tw, zh-hk, zh-cn, en-us, ja-jp, ko-kr, same as Docker Manager) |

`mod/qemu` rather than `mod/vm`, because "VM" already means the Otto
JavaScript VM in the AGI code. The desktop module is **"VM Manager"** in group
`Development` (next to Docker Manager). Every endpoint uses a prout router with
`AdminOnly: true`, so granting the module to a group does not open it to
non-admins in this release.

### 3.3 VM definition and files

A **VM library** is a folder that holds VMs. The default is
`./system/vm/machines/`. An admin can add libraries on any local, writable
drive picked with the file selector, which matters on a Raspberry Pi where the
system folder is on the SD card (the wizard warns when a library sits on the
boot medium). Libraries are stored in `system/vm/libraries.json`. At boot
every library is scanned for `*/vm.json`.

```
<library>/vm-3f9a1c02/
  vm.json           definition (below)
  disk0.qcow2       virtual disks (thin, qcow2)
  nvram.qcow2       UEFI variables (copied from the firmware's template)
  tpm/              swtpm state
  logs/qemu.log     QEMU's own log (-D), rotated
  screen.png        last preview frame
```

```json
{
  "id": "3f9a1c02",
  "name": "Windows 11",
  "osType": "windows11",
  "arch": "x86_64",
  "createdBy": "admin",
  "machine": "q35",
  "cpu": { "cores": 4, "model": "host" },
  "memoryMiB": 4096,
  "firmware": "uefi",
  "secureBoot": true,
  "tpm": true,
  "display": { "adapter": "std" },
  "disks": [ { "file": "disk0.qcow2", "bus": "sata", "boot": 2 } ],
  "cdroms": [ { "vpath": "user:/ISO/Win11_24H2_English_x64.iso", "owner": "admin", "boot": 1 },
              { "vpath": "", "owner": "" } ],
  "network": { "enabled": true, "mode": "nat", "model": "e1000e", "mac": "52:54:00:3f:9a:1c",
               "forwards": [ { "proto": "tcp", "bind": "0.0.0.0", "hostPort": 3390, "guestPort": 3389 } ] },
  "autostart": false
}
```

- **Disk files are names inside the VM folder only.** `..`, separators and
  absolute paths are rejected.
- **ISOs are virtual paths plus the user who attached them.** They are
  resolved through that user's file system handlers on every start and every
  change, with `CanRead` asked each time, as the drive access rules require.
  Network drives (WebDAV, SMB, S3, `share:/`, `cluster:/`) are refused for
  ISOs and libraries, because QEMU needs a local file it can seek in.

### 3.4 Process model and surviving restarts

- **Launch.** On Linux with systemd, each VM starts as
  `systemd-run --scope --unit=arozos-vm-<id> --collect -- qemu-system-... -pidfile ...`.
  The scope moves QEMU out of ArozOS's own cgroup, so `systemctl restart
  arozos` (and the launcher's OTA restart) does not kill it. Without systemd,
  QEMU gets its own session (`setsid`) and is adopted by init when ArozOS
  exits. This lives in `platform_linux.go`.
- **Runtime folder.** QMP socket, VNC socket, guest-agent socket, swtpm socket
  and pid file go in `./system/vm/run/<id>/`. Unix socket paths are limited to
  107 bytes. When the ArozOS folder is deep enough to break that, the runtime
  folder moves under `os.TempDir()`.
- **Re-adopt at boot.** For every VM, ArozOS reads the pid file, checks that
  the process is alive and that its command line carries `arozos-vm-<id>`
  (`-name ...,process=arozos-vm-<id>`), then connects to QMP. Only then is it
  shown as running. Stale sockets and pid files are cleaned up.
- **Autostart.** VMs marked "Start with ArozOS" start after re-adoption, ten
  seconds apart.
- **Host shutdown.** Leaving VMs alone on an ArozOS restart must not mean
  pulling their plug on a host reboot. ArozOS's stop handler asks systemd
  whether the host is shutting down (`systemctl is-system-running` reports
  `stopping`). If it is, ArozOS sends every VM the ACPI power button and
  waits up to 90 s (configurable). The VM scopes are ordered to stop after
  ArozOS's unit so they are not killed first. Proven on Debian 12 on
  2026-12-22 (risk R3). In the build ArozOS uses the guest agent when it
  answers, else ACPI, and waits 75 s by default.
- **Privileges.** ArozOS normally runs as root (`sudo ./arozos`). In that case
  QEMU drops to the unprivileged `arozos-vm` account (created by the install
  script, member of `kvm`) right before the guest starts: `-run-with
  user=arozos-vm` on QEMU 9.1+, `-runas arozos-vm` before that. swtpm gets
  `--runas` too. QEMU opens the command-line files before dropping
  privileges. For later ISO changes ArozOS opens the file itself and passes
  the descriptor over QMP (`add-fd` plus `/dev/fdset/N`), so `arozos-vm`
  never needs read access to users' drives. The runtime folder and `tpm/`
  belong to `arozos-vm`. A non-root ArozOS runs QEMU as itself and needs to
  be in `kvm`, which the script arranges. QEMU always gets
  `-sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny`.

### 3.5 Control (QMP)

| Need | QMP |
|---|---|
| Power state | `query-status`, events `STOP`, `RESUME`, `SHUTDOWN`, `RESET`, `POWERDOWN`, `GUEST_PANICKED`, `BLOCK_IO_ERROR` |
| Shut down / power off / reset | `system_powerdown` / `quit` / `system_reset` |
| Pause / resume | `stop` / `cont` |
| Preview | `screendump` (PNG on QEMU 7.1+, else PPM converted and scaled in Go) |
| Change / eject ISO | `add-fd`, `blockdev-change-medium`, `eject` |
| Disk activity | `query-blockstats` |
| Port forward while running | `human-monitor-command` `hostfwd_add` / `hostfwd_remove` |
| Keys | `send-key` (Ctrl+Alt+Del), `input-send-event` ("Type text") |
| Console clients | `query-vnc` |

A second socket talks to the **QEMU guest agent** when the guest runs it
(`qemu-guest-agent` on Linux, the VirtIO guest tools on Windows). That gives
a clean shutdown even when ACPI is ignored, the guest's own IP addresses and
OS name, and a "Guest tools installed" badge, like VirtualBox's Guest
Additions.

### 3.6 Display

QEMU listens for VNC on a **unix socket only** (`-vnc unix:<run>/vnc.sock`),
never on a TCP port. The endpoint `/system/vm/console/vnc?id=` upgrades an
authenticated admin session to a WebSocket and copies bytes both ways, the
same shape as Docker Manager's exec console. The browser runs **noVNC**
(MPL-2.0, vendored, with its licence file). Nothing else can reach a VM's
screen, and the login is ArozOS's own. VNC with its own password on the LAN
can be an advanced option later.

### 3.7 Networking

`-netdev user` (QEMU's built-in NAT, slirp): no root, no host changes. The
guest gets 10.0.2.15 and reaches whatever the host can reach. Port forwards
become `hostfwd=` rules. Each forward chooses **"This server only"**
(127.0.0.1) or **"Whole network"** (0.0.0.0, the default for RDP and SSH
presets, with a one-line warning). Before a VM starts, ArozOS refuses host
ports that are taken by ArozOS itself (HTTP, HTTPS, WebDAV, SFTP, FTP, SMB),
by another VM or by any open listener, and says which.

Adapter models: **Intel e1000e** (works in every OS without drivers),
**VirtIO** (fastest, Windows needs drivers), **Realtek RTL8139** (very old
guests). Bridged and direct adapters, and several adapters per VM, are
planned for phase 5 (section 8.1).

### 3.8 Storage, firmware and TPM

- **Disks:** qcow2, thin, `discard=unmap` so trimming in the guest gives space
  back, and `werror=stop` / `rerror=stop` so a full host disk pauses the VM.
  Buses: **SATA** (works everywhere), **VirtIO** (fastest; Windows needs
  drivers), **IDE** (very old systems). Import and convert run
  `qemu-img convert -p`, with progress reported to the UI.
- **Firmware:** found through QEMU's firmware descriptors (the JSON files
  that OVMF, AAVMF and SeaBIOS packages install, located from `qemu -L help`
  and the standard firmware folders), not through a hard-coded list of file
  names. Each new UEFI VM gets its own NVRAM copied from the descriptor's
  template. Secure Boot VMs take the template with Microsoft keys enrolled.
  NVRAM is stored as qcow2 so VM snapshots stay possible later.
- **TPM 2.0:** a per-VM `swtpm socket --tpm2 --terminate` started right before
  QEMU, state in `tpm/`.
- **Windows drivers:** when `virtio-win.iso` is in a VM library's `drivers/`
  folder (the install script can fetch it), Windows presets offer "Faster
  disk and network (VirtIO)". Choosing it attaches the driver disc as a second
  CD and shows a short "Load driver" tip for Windows setup.

### 3.9 OS presets

| Preset | Host | Firmware | CPUs / RAM / disk | Disk / NIC / display | Extras |
|---|---|---|---|---|---|
| Windows 11 | x86_64 | UEFI + Secure Boot | 4 / 4 GB / 64 GB (Microsoft's minimums enforced) | SATA / e1000e / std VGA | TPM 2.0, Hyper-V enlightenments, RTC in local time |
| Windows 10 | x86_64 | UEFI | 2 / 4 GB / 50 GB | SATA / e1000e / std VGA | Hyper-V enlightenments, local-time RTC, TPM optional |
| Ubuntu, Debian, Fedora, Mint, other Linux | x86_64 | UEFI | 2 / 4 GB / 25 GB | VirtIO / VirtIO / std VGA | Guest agent channel |
| Other / unknown | x86_64 | BIOS | 1 / 2 GB / 20 GB | SATA / e1000e / std VGA | |
| Linux (ARM64) | aarch64 | UEFI (AAVMF) | 2 / 2 GB / 20 GB | VirtIO / VirtIO / virtio-gpu | `virt` machine with `gic-version=host`, USB keyboard and tablet |

Every preset adds `qemu-xhci` with a USB tablet and runs with `-cpu host`
under KVM. Without KVM a VM still starts (TCG, `-cpu max`), but the UI marks
it "No acceleration, very slow" and the wizard says why KVM is missing.
Windows on ARM is out of scope for now.

## 4. API (all admin only, under `/system/vm/`)

| Endpoint | Purpose |
|---|---|
| `host/info` | Readiness checklist, QEMU version, accelerator, host CPU and RAM, libraries with free space |
| `presets` | OS presets for this host |
| `iso/inspect?vpath=` | Volume label, guessed OS and architecture |
| `list` | All VMs with state and live stats (polled every 2 s while visible) |
| `get?id=` / `create` / `update?id=` / `delete?id=&keepDisks=` | Definition CRUD. `update` refuses locked fields while running |
| `power?id=&action=` | `start`, `shutdown`, `poweroff`, `reset`, `pause`, `resume` |
| `screenshot?id=&w=` | Preview image |
| `console/vnc?id=` | WebSocket VNC bridge |
| `media/change` / `media/eject` | ISO in a CD drive |
| `disk/create` / `resize` / `import` / `attach` / `detach` / `progress` | Disk work |
| `net/forward/add` / `remove` | Port forwards (live when running) |
| `log?id=` | Tail of `logs/qemu.log` |
| `library/list` / `add` / `remove` | VM libraries |

## 5. Security

- Admin only: every endpoint goes through `prout` with `AdminOnly: true`.
- QEMU is started with `exec` and an argv slice, never through a shell. There
  is **no free-form argument field**: QEMU options such as
  `-drive file=/etc/shadow` would read host files even without a shell. Every
  value is validated (names, numbers, enums, MAC format, ports 1-65535) and
  every string that lands inside a QEMU option is comma-escaped (`,` becomes
  `,,`).
- Files: disks only inside the VM folder; ISOs only through virtual paths with
  `CanRead`; libraries only on local drives the admin can write to.
- VNC, QMP and the guest agent are unix sockets in a folder only ArozOS and
  `arozos-vm` can enter.
- When ArozOS is root, QEMU drops to `arozos-vm` and runs under seccomp.
- A forward to "Whole network" is shown with a warning, and ArozOS's own ports
  cannot be taken.

## 6. Install script (delivered in stage 1)

[`installer/install-qemu.sh`](../../../installer/install-qemu.sh) prepares the
host. It asks once before changing anything, or not at all with `-y`.

1. Checks the host is Linux on x86_64 or ARM64 with a 64-bit userland.
2. Installs from the distribution's own repositories:
   - Debian, Ubuntu, Raspberry Pi OS: `qemu-system-x86` or `qemu-system-arm`,
     `qemu-utils`, `ovmf` or `qemu-efi-aarch64`, `ipxe-qemu`, `swtpm`,
     `swtpm-tools`, with `--no-install-recommends` so a headless server does
     not pull in GTK.
   - Fedora / RHEL (dnf), Arch (pacman) and openSUSE (zypper) get matching
     packages on a best-effort basis.
3. Loads the KVM module when `/dev/kvm` is missing and the CPU supports it.
4. Gives the account that runs ArozOS access to KVM: if ArozOS runs as root it
   creates `arozos-vm`, otherwise it adds that account to `kvm`.
5. Optionally downloads `virtio-win.iso` (`--virtio-win DIR`).
6. Verifies the result: QEMU and qemu-img versions, KVM in `-accel help`, the
   devices the presets need in `-device help`, UEFI and Secure Boot
   descriptors, swtpm, `/dev/kvm` permissions. It ends with a real smoke test,
   starting a paused VM with NAT networking, a USB tablet and KVM, then
   quitting it over QMP.

`--check` only reports and needs no root, so the readiness page can show the
same checks. `--dry-run` prints what would be done.

Every change the script makes (packages it installed, the account, group
memberships, downloads) is recorded in `/var/lib/arozos-vm/installer.state`.
[`installer/uninstall-qemu.sh`](../../../installer/uninstall-qemu.sh) undoes
exactly that. Without the record, which is the case for installs made before
it existed, it uses the default package list and asks first. It:

- refuses while ArozOS VMs run (`--stop-vms` powers them off);
- checks with apt's simulation that no other package (libvirt, GNOME Boxes)
  would be removed with QEMU, unless `--force` is given;
- deletes the `arozos-vm` account and takes recorded accounts out of `kvm`;
- never touches VM disks: it only says where they are.

Options: `--purge`, `--autoremove`, `--keep-packages`, `--dry-run`, `-y`.

## 7. Phases

| Phase | Delivers | Done when |
|---|---|---|
| **Stage 1** (done) | This proposal, `installer/install-qemu.sh`, `installer/uninstall-qemu.sh` | The script passes `--check` and a real install on Debian 12 / Ubuntu 24.04 / Raspberry Pi OS 64-bit |
| **1. Engine** (built, root path verified on Debian 12) | `mod/qemu` detection, store, argv builder, QMP, launcher (scope, privilege drop), re-adoption, power actions, list and stats, preview, VNC bridge, `src/qemu.go`, `-enable_vm`, tests | A VM created with `curl` from an ISO boots, is seen in `list` with live stats, survives `systemctl restart arozos`, and powers down cleanly on a host reboot |
| **2. App** (built, browser test pending) | VM Manager main window, new VM wizard with presets and ISO guessing, console window (noVNC), settings dialog, readiness page, locales | A beginner installs Ubuntu and Windows 11 from ISOs using only the app |
| **3. Disks, media, network** (built) | Disk create, resize, attach and import with progress, live ISO change, port-forward editing and conflict checks, VirtIO driver disc, guest agent, autostart, log viewer | All settings in section 2.3 work |
| **4. Comfort** (built; browser test pending) | Snapshots (offline and online), clone, export / import (VM folder bundle, OVA), "Publish as app" for a forwarded web port through Container Apps, System Settings "VM Engine" tab | |
| **5. Bridged networking** (planned, 8.1) | Up to four adapters per VM, attached to NAT, a host bridge or a wired host adapter (macvtap); taps made by ArozOS; `--bridge` and `--bridge-helper` in the install script | A guest on a bridged adapter gets a LAN address and answers SSH from another computer, through an ArozOS restart |
| **6. USB and sound** (planned, 8.2) | USB passthrough with live attach and remembered devices; guest sound in the screen window | A USB stick attached live works in the guest and comes back when detached; Windows and Linux guests play sound in the browser |
| **7. Clipboard and folders** (planned, 8.3) | Shared clipboard through `qemu-vdagent`; ArozOS folders shared through virtiofs | Text copies both ways; a Linux guest mounts a shared folder and its writes show in the File Manager |
| **8. Cluster placement** (planned, 8.4) | All members' VMs in one list, automatic node choice, control and screen of VMs on other nodes, moving a powered off VM | A VM placed automatically on another node runs and opens there, and a cold move keeps its snapshots |

Phases 5 to 7 can be built in any order. VMs for non-admin users and an AGI
library are not planned for now (section 8).

## 8. Later phases (planned)

Phases 5 to 8 are planned, not built. Each section says what the admin sees,
how it works, and how it fits the built phases (snapshots, clone, export, the
File Manager check). Phases 5 to 7 don't depend on each other. Phase 8 comes
last, because it has to carry everything before it from one node to another.

**Not planned for now:** VMs for users who are not admins (and group quotas),
and an AGI library for controlling VMs from scripts. **Still out of scope:**
PCI and GPU passthrough, Windows or macOS hosts, emulating another CPU
architecture (an x86 VM on a Raspberry Pi), and live migration between nodes.

Checked on this host's QEMU 7.2 (Debian 12) while planning: `usb-host` has the
`hostdevice` property, `-vnc` takes `audiodev=`, the `qemu-vdagent` chardev
and `vhost-user-fs-pci` exist, virtiofsd ships as `/usr/lib/qemu/virtiofsd`
(the C version, in `qemu-system-common`), `/dev/net/tun` is open to everyone
and `/dev/vhost-net` to `kvm`, and `qemu-bridge-helper` is not setuid.

### 8.1 Phase 5: bridged networking

Today every VM sits behind QEMU's NAT and is reached through port forwards. A
bridged VM is a full computer on the LAN: it gets its own address from the
router's DHCP, and every device on the network can reach it without forwards.

**What the admin sees**

- The Network tab holds up to four adapters, like VirtualBox. Each one is
  **attached to**:
  - **NAT**, with its port forwards, as today;
  - **Bridged**: a bridge on the host, such as `br0`;
  - **Direct**: a wired adapter of the host, such as `eth0`, with no setup
    needed;
  - **nothing**: cable unplugged.

  Adapter 1 stays NAT by default, so existing VMs don't change.
- The host list shows wired adapters that are up, and bridges that hold one
  (so Docker's own bridges are not offered). Wi-Fi adapters are greyed out
  with "Wi-Fi cannot be bridged; use NAT", because a Wi-Fi client may only
  send its own MAC address. This applies to a Raspberry Pi on Wi-Fi too.
- **Direct** has one limit, which the dialog states plainly: the host and the
  VM cannot reach each other through it (a macvtap limit). ArozOS therefore
  cannot open the VM's pages by its LAN address. A NAT adapter beside it fixes
  that.
- The details pane shows each adapter's address from the guest agent, or
  "address from your network (install the guest agent to show it here)". A
  tip suggests a DHCP reservation for the VM's MAC address when the VM serves
  something.
- "Cable connected" changes while the VM runs. Everything else needs it
  powered off.
- A bridged VM is outside ArozOS's port checks. The warning says the VM is as
  reachable as any computer on the network, so its own firewall now matters.

**How it works**

- **ArozOS never changes the host's network itself.** Making `br0` moves the
  host's own connection onto the bridge, which can cut off a server managed
  through that same cable. It is therefore an install script option:
  - `install-qemu.sh --bridge eth0` writes the bridge for the network stack in
    use (NetworkManager, systemd-networkd or ifupdown) and applies it.
  - It rolls the change back after 120 seconds unless the admin confirms it
    from a new connection.
  - The change is recorded in `installer.state`, and `uninstall-qemu.sh`
    removes it.
- **Bridged, with ArozOS as root.** ArozOS makes one persistent tap per
  adapter, named `avm<id>n<k>` (13 characters, within the limit of 15), owned
  by `arozos-vm`. It adds the tap to the bridge and brings it up over
  rtnetlink. QEMU gets `-netdev tap,ifname=...,script=no,downscript=no`, plus
  `vhost=on` when `/dev/vhost-net` is usable. The tap outlives an ArozOS
  restart along with the VM. ArozOS deletes it when the VM stops, and at boot
  removes `avm*` taps that no running VM owns.
- **Direct.** ArozOS makes a macvtap in bridge mode on the chosen adapter,
  with the VM's MAC address. It opens the macvtap's `/dev/tap<index>` and
  hands the descriptor to QEMU at start (`-netdev tap,fd=3`).
- **Without root.** Bridged uses `-netdev bridge,br=br0` through
  `qemu-bridge-helper`. That only works when the helper is setuid and
  `/etc/qemu/bridge.conf` allows the bridge. `install-qemu.sh --bridge-helper`
  sets up both, recorded and undone like the rest. Direct needs root.
- **No new Go module.** rtnetlink and the tap ioctls go through
  `golang.org/x/sys/unix`, which is already in `go.mod`. The code lives in a
  new `netif_linux.go` behind the `platform` interface, with stubs elsewhere.
- **Readiness** gains an optional line: bridges found, `/dev/net/tun`,
  vhost-net.

**vm.json.** `network` stays adapter 1, with two new fields (`host`,
`linkDown`). Adapters 2 to 4 go in `extraNetworks`:

```json
"network": { "enabled": true, "mode": "nat", "model": "e1000e", "mac": "52:54:00:3f:9a:1c", "forwards": [] },
"extraNetworks": [
  { "enabled": true, "mode": "bridge", "host": "br0", "model": "virtio", "mac": "52:54:00:3f:9a:2c" },
  { "enabled": true, "mode": "direct", "host": "eno1", "model": "virtio", "mac": "52:54:00:3f:9a:3c", "linkDown": true }
]
```

- `mode` is `nat`, `bridge`, `direct` or `none`.
- `host` must name an existing bridge or wired adapter. It is checked again at
  every start, so an adapter renamed on the host gives a clear error.
- Forwards are only allowed on NAT adapters.
- MAC addresses are unique among this server's VMs.

**With the built phases**

- The snapshot hardware key includes the number and models of the adapters,
  not what they are attached to: the guest sees the same card either way.
- Clones keep the attachments, with new MAC addresses.
- OVA export writes `bridged` as the connection. On import, an adapter whose
  bridge or host adapter doesn't exist here is set to "not attached", with a
  warning.
- Publish as app needs a NAT adapter, as today. A Bridged VM (not a Direct
  one) can also be published by its LAN address.

**Done when:**

- a Debian guest on a Bridged adapter gets a LAN address, answers SSH from
  another computer, and keeps both through an ArozOS restart;
- Direct works on a wired Raspberry Pi;
- a Wi-Fi adapter is refused with the message above.

### 8.2 Phase 6: USB passthrough and sound

**USB: what the admin sees**

- A USB tab in Settings lists the host's USB devices with their name (as the
  device reports it), IDs, port and speed, and a "Give to this VM" switch.
  - While the VM runs, the switch takes effect at once.
  - The screen window gets a USB menu next to the Disc menu that does the
    same.
- The choice is remembered per device (vendor, product and serial number).
  The device goes back to the VM at every start, and whenever it is plugged in
  again while the VM runs. This is VirtualBox's USB filters without the
  filter editor.
- A device belongs to at most one running VM. Other VMs show it as "in use by
  <VM>".
- Refused: hubs, and any device holding a mounted file system or a disk of a
  storage pool, so the disk ArozOS runs from can't be given away.
- Keyboards and mice get a warning that the host loses them while the VM has
  them.
- Webcams and USB sound cards (isochronous transfers) are listed but may
  stutter, and the tab says so.

**USB: how it works**

- **Opening the device.** ArozOS opens `/dev/bus/usb/<bus>/<dev>` itself and
  passes the descriptor over QMP (`add-fd`). It then attaches the device with
  `device_add usb-host,id=usb<k>,bus=xhci.0,hostdevice=/dev/fdset/<n>`. This
  is the same path as disc changes (`media.go`), so QEMU, running as
  `arozos-vm`, never needs access to `/dev/bus/usb`.
- **At start.** Devices given to the VM are attached the same way while it is
  held at `-S` (which resume already uses), so there is only one code path.
- **Detaching** is `device_del`, then waiting for `DEVICE_DELETED`.
- **Plugging and unplugging.** The events come from the kernel's uevent
  netlink socket (through `x/sys/unix`, so no new module). ArozOS listens only
  while a running VM has USB choices.
- **Controller.** Every preset already has the `qemu-xhci` controller, so USB 1
  to 3 devices work.
- **After an ArozOS restart**, the attached devices are read back from QEMU
  (`qom-list /machine/peripheral`, ids `usb<k>`).
- **New endpoints:** `usb/devices`, `usb/attach`, `usb/detach`.
- **vm.json:** each entry has a four-hex-digit vendor and product ID and a
  printable serial number:
  `"usb": [ { "vendor": "0781", "product": "5583", "serial": "4C530001230906117341", "name": "SanDisk Ultra Fit" } ]`.

**Sound: what the admin sees**

- Settings > Display gets "Sound: Off / On".
- The screen window gets a speaker button and a volume slider. Sound stays
  muted until the button is clicked, because browsers only play sound after a
  click.
- Sound goes from the VM to the browser only. A microphone is not part of
  this phase.
- A "lower quality, less data" choice for connections from outside the LAN:
  22 kHz mono (350 kbit/s) instead of 44.1 kHz stereo (1.4 Mbit/s).

**Sound: how it works**

- **QEMU gets:**
  - `-audiodev none,id=snd0`, so no host sound card or sound server is needed;
  - an HD Audio card with `hda-output,audiodev=snd0`, which Windows and Linux
    drive without extra drivers: `ich9-intel-hda` on `q35`, `intel-hda` on `pc`
    and on the ARM64 `virt` machine (still to be checked on ARM64);
  - `audiodev=snd0` on its `-vnc` option.
- **Getting the sound out.** QEMU's VNC server sends sound through QEMU's own
  RFB extension (the QEMU audio pseudo-encoding, client message 255). noVNC
  doesn't speak it, and noVNC stays unchanged. Instead:
  - ArozOS opens a second, shared VNC connection to the VM's socket that asks
    for sound only, with no screen updates.
  - It sets the sound format, and QEMU resamples to it.
  - It relays the samples on a new WebSocket, `/system/vm/console/audio?id=`,
    with the same session check as the screen.
  - The browser plays them through an AudioWorklet with about 100 ms of
    buffer.
  - No codec is involved, so no new module either.
- **vm.json:** `"sound": "hda"`, or empty for none.

**With the built phases**

- **Live snapshots.** USB devices are physical and their state can't be saved:
  - a live snapshot detaches them first and attaches them again afterwards;
  - a start that continues from a saved state attaches them after loading.
- **Exports and clones.** USB choices name this host's devices, so they are
  left out of exports. Clones keep them; only one of the two VMs can have the
  device at a time.
- **Sound card.** It is part of the hardware key. The bundle keeps it and the
  OVA leaves it out.

**Done when:**

- a USB stick attached to a running Debian guest and to a running Windows
  guest mounts there, and returns to the host when detached;
- a re-plugged device goes back to the VM;
- ArozOS's own disk is refused;
- both guests play sound in Chrome and Firefox.

### 8.3 Phase 7: shared clipboard and shared folders

**Clipboard: what the admin sees**

- A "Shared clipboard" switch in Settings > General, on by default for the
  desktop presets.
  - Text copied in the VM lands on the admin's clipboard.
  - Text copied on the admin's computer can be pasted in the VM.
  - Text only.
- **The guest needs the SPICE agent:**
  - Linux: `spice-vdagent`. It works fully in X11 sessions, but only partly on
    Wayland desktops.
  - Windows: the SPICE guest tools.

  The details pane shows whether the agent is running. "Type text" stays for
  login screens and for guests without the agent.
- **Reading the admin's clipboard** needs a secure page (HTTPS or localhost)
  and the browser's permission. On plain HTTP, the screen window shows a
  Clipboard box to paste into and copy from instead.

**Clipboard: how it works**

- **QEMU gets** `-chardev qemu-vdagent,id=vdagent0,name=vdagent,clipboard=on`
  and a `virtserialport` named `com.redhat.spice.0` on the virtio-serial bus
  the guest agent already uses (`vser0`). QEMU's VNC server joins the agent's
  clipboard to VNC cut text, including the extended UTF-8 clipboard that
  noVNC 1.7.0 speaks. No new socket or process is needed.
- **In the browser,** `console.js` writes noVNC's `clipboard` events with
  `navigator.clipboard.writeText`. When the screen gets focus, or on Ctrl+V,
  it reads the admin's clipboard with `readText()` and passes it to
  `clipboardPasteFrom`.
- **Agent status** comes from QMP's `VSERPORT_CHANGE` event.
- **QEMU builds without the agent** don't list `qemu-vdagent` in
  `-chardev help` (it needs QEMU 6.1+ built with spice-protocol). The option is
  hidden there.
- **vm.json:** `"clipboard": true`.

**Shared folders: what the admin sees**

- A "Shared folders" tab lists folders from the admin's drives, picked with
  the file selector. Each has a name for the guest and a Read only switch.
  Changes need the VM off.
- **In a Linux guest**, a folder is mounted with
  `mount -t virtiofs photos /mnt/photos`. The tab shows that command and the
  `/etc/fstab` line to copy.
- **A Windows guest** sees it as a drive letter once the VirtIO-FS service
  (from the VirtIO driver disc) and WinFsp are installed. The tab links to the
  steps. Neither is shipped with ArozOS.
- Files the VM writes appear in ArozOS at once, and the other way round.
- **For guests without virtiofs,** the tab also shows how to reach ArozOS's
  own file servers from inside the VM, when those servers are on. Through NAT
  the host is `10.0.2.2`, so the built-in SMB server (`\\10.0.2.2\`), WebDAV
  and SFTP work there, with the user's own login and drive access rules.

**Shared folders: how it works**

- **One `virtiofsd` per folder**, started right before QEMU in the same
  systemd scope, like swtpm. It outlives ArozOS and stops with the VM.
  - It is sandboxed to the folder (namespace sandbox plus seccomp), and read
    only when the folder is.
  - Its socket is `<run>/fs<k>.sock`.
  - QEMU gets `-chardev socket,id=fs<k>,path=...`,
    `-device vhost-user-fs-pci,chardev=fs<k>,tag=<name>` and shared guest
    memory: `-object memory-backend-memfd,id=mem,size=<RAM>M,share=on`
    `-machine memory-backend=mem`.
- **Two virtiofsd versions exist,** with different options:
  - the C one in QEMU 7.2 and older (`/usr/lib/qemu/virtiofsd` on Debian 12,
    `-o source=`);
  - the Rust one (the `virtiofsd` package on Ubuntu 24.04 and Debian 13,
    `--shared-dir`).

  Detection reads `--version` and picks the syntax. The install script
  installs the package where it exists.
- **Access.** A folder is a virtual path plus the user who added it, resolved
  at every start:
  - It needs that user's `CanRead`, and `CanWrite` unless the folder is read
    only. A folder the user may only read is shared read only.
  - Local drives only, because virtiofsd needs a real folder.
  - Refused: the system folder, VM libraries (a guest could write into its own
    disk folder), and any folder that holds them.
- **Privileges.**
  - When ArozOS runs as root, virtiofsd does too, because `arozos-vm` can't
    read users' drives. It then writes files as root, as ArozOS itself does.
    The namespace sandbox and seccomp limit what a misbehaving guest could
    reach.
  - A non-root ArozOS runs the Rust virtiofsd as itself in a user namespace.
    The C one needs root, so shared folders are then unavailable.
- **The File Manager check** (`vmFolderGuard`) also refuses to move, rename or
  delete a shared folder of a running VM.
- **vm.json:**
  `"shares": [ { "tag": "photos", "vpath": "user:/Photos", "owner": "admin", "readOnly": true } ]`.
  Tags are letters, digits, `-` and `_`, at most 36 bytes (the virtiofs
  limit).

**With the built phases**

- **Hardware key.** The agent port, the shared folders and the shared memory
  are all part of it.
- **Snapshots.**
  - A virtiofs device blocks QEMU's migration stream, until QEMU 8.2 with a
    virtiofsd that supports it. So while shared folders are set, snapshots
    are taken with the VM off, and the snapshot dialog says why.
  - Snapshots never include what is in the shared folders.
- **Clones and exports.** The clipboard switch is kept in both. Shared folders
  are kept on clones and left out of exports.

**Done when:**

- text copies both ways with a Debian desktop guest and a Windows guest
  running the agents, over HTTPS and through the box on HTTP;
- a Linux guest mounts a shared folder, and its writes show in the File
  Manager;
- a read only share refuses writes, and so does a folder the admin may only
  read;
- a Windows guest sees a share as a drive.

### 8.4 Phase 8: VMs on cluster nodes

In a cluster ([`src/mod/cluster/README.md`](../cluster/README.md)), each node
keeps running its own VMs exactly as today, with its own libraries, its own
QEMU and its own engine settings. Phase 8 adds one list of all VMs, a choice
of node, and moving a powered off VM.

**What the admin sees**

- The VM Manager lists the VMs of every member, grouped by node. The VMs of an
  offline node stay listed, greyed out, with "node offline"; they keep running
  there.
- The wizard gains "Run on": Automatic, or a node. Automatic shows why it
  picked a node ("nas-2: KVM, 22 GB free memory, 1.2 TB free for VMs").
- "Move to another node" for powered off VMs:
  - it copies the VM folder, snapshots and TPM included, and checks the copy;
  - then it switches over, and only then deletes the old copy;
  - a running VM has to be shut down first.
- Everything else (power, settings, snapshots, screen) works the same for a VM
  on another node. The VM Engine page gets a node choice.

**How it works**

- **The cluster store holds a directory, not state.**
  - A small record per VM (id, node, name, architecture) goes into the
    replicated metadata store through `Submit`, in a table registered with
    `membership.RegisterClusterTable`.
  - The owning node writes it on create, rename, move and delete.
  - That keeps ids unique and lets every node list every VM without asking.
  - Live state and stats are asked of the owning node only for the VMs on
    screen, and cached for a few seconds.
- **Control goes over ACN.**
  - New signed endpoints `/cluster/acn/vm/*` (`acn.Server.HandleFunc`) mirror
    `/system/vm/*`.
  - They carry the admin's signed user assertion (`X-Aroz-User`), and the
    owning node checks that this user is an admin there.
  - The local `/system/vm/*` handlers forward a request when the record names
    another node, so the web app only gains a `node` field.
- **Choosing a node.**
  - The capability manifest gains VM features (`qemu`, `kvm`, `uefi`,
    `secureboot`, `swtpm`, the QEMU version). Free memory, CPU and disk come
    from the heartbeat figures.
  - The scheduler's weighted scorer (`src/mod/cluster/scheduling/`) first
    drops nodes that can't run the VM: the ISO's architecture, KVM, the
    firmware and TPM the preset needs, memory left after that node's reserve
    and running VMs, and library space for the disk.
  - It then weighs free memory and CPU, health, network distance from the
    admin's node (screen latency), and where the ISO already is.
  - `/system/cluster/sched/explain` shows the factors.
- **Files the VM needs** (ISOs, images, driver discs) must be local to the
  node that runs it.
  - A `cluster:/` path uses that node's copy, which it pulls first if it has
    none (`storage.Service.PullCopy`).
  - Anything else, a `user:/` ISO for example, is copied to the node as a job,
    through the 4 MiB chunked, SHA-256 checked `store/*` protocol.
  - Copies are cached by hash, so an ISO used by several VMs crosses only once.
- **The screen.** ACN's tunnel carries requests and responses, not streams.
  - For a node with an advertised URL, the browser opens the VNC and sound
    WebSockets on that node directly. It uses a one-time ticket issued over
    ACN, bound to the VM and the admin and valid for 60 seconds, like the
    Container Apps hand-off.
  - For a node reached only through a tunnel, ACN gains stream frames (open,
    data, close, with a flow-control window). Until then, those screens open
    only from that node.
  - Previews go over ACN as images.
- **Moving** is a job, like a clone:
  - the source streams the folder to the target in chunks of at most 4 MB;
  - the target writes `.partial-<id>` and renames it once every chunk checks;
  - the record then switches, and the source deletes its copy;
  - until the switch, the source copy is the VM;
  - port forwards are checked for conflicts on the target;
  - bridged adapters and USB choices the target can't meet become "not
    attached", with a warning, as on an import.
- **Publish as app** publishes through the owning node's own Container Apps,
  reachable through that node's address.

**Not in this phase:**

- live migration: QEMU can do it, but copying the disks of a running VM over
  cluster links, within Cloudflare's limits and with 2-node clusters, is
  unreliable;
- automatic failover: a VM's disks live on one node, and restarting it
  elsewhere would need a recent copy;
- VMs stored on `cluster:/`: QEMU needs a local file it can seek in.

**Done when:**

- a two-node cluster, one node behind NAT, shows both nodes' VMs in one list;
- Automatic places a new VM on a node with room and the right architecture;
- the screen opens for a VM on the direct node;
- a VM with a snapshot, moved cold, boots on the target with the snapshot
  still restorable;
- VMs keep running while their node is cut off.

## 9. Testing

- **Unit (table-driven, house style):** argv golden tests for every preset
  and host architecture, comma escaping, config validation (names, sizes,
  ports, path tricks in disk names), the QMP client against a fake socket
  server (greeting, errors, interleaved events, fd passing), the ISO
  volume-label reader, the PPM to PNG conversion, socket-path fallback, and
  firmware-descriptor parsing with fixtures from Debian, Fedora and Arch.
- **Integration (opt-in with `AROZOS_QEMU_IT=1`, skipped without QEMU):** start
  a disk-less VM paused, drive it over QMP, take a screendump, complete a VNC
  handshake through the bridge, re-adopt it from a fresh manager, power off.
- **Manual matrix:** hosts Debian 12 amd64, Ubuntu 24.04 amd64, Raspberry Pi
  OS 64-bit on Pi 4 and Pi 5. Guests Ubuntu 24.04 Desktop, Debian 12 netinst,
  Windows 11 24H2, Windows 10, Ubuntu Server ARM64 on the Pi. Console in
  Chrome, Firefox and Safari (iPad).

## 10. Risks and open points

| # | Risk | Plan |
|---|---|---|
| R1 | QEMU version spread: Ubuntu 22.04 has 6.2, Debian 12 7.2, Fedora 9+. Privilege-drop flags and screendump PNG differ | Minimum 6.2. Feature checks from `--version` and `-device help`, not distribution names |
| R2 | QEMU built without slirp has no NAT (`-netdev user`) | The install script's smoke test and `host/info` check it, and the readiness page shows the fix |
| R3 | Graceful power-down on host shutdown depends on systemd stop ordering of transient scopes | Proven on Debian 12 (2026-12-22): ArozOS stops first and powers the VMs off, their scopes stop after it. Ubuntu 24.04 still to test. Fall back to documenting "shut VMs down before rebooting the host" |
| R4 | Raspberry Pi: KVM needs a 64-bit kernel. The Pi 5 default 16K-page kernel is untested with KVM guests | Covered by the script's smoke test. Test on Pi 5 in phase 1 and document the 4K kernel if needed |
| R5 | Thin disks can fill the host disk | Show free space in the wizard, pause on write error, warn in the list when a library drops under 10 % free |
| R6 | Windows without VirtIO is slower | Accepted for beginner defaults. VirtIO is offered when the driver disc is present |
| R7 | A VM folder on a drive users can see could be deleted while the VM runs | Libraries are admin-chosen. The File Manager refuses to move, rename or delete VM folders in use and library folders (phase 4); WebDAV, SFTP and SMB do not check yet |
| R8 | Handing the macvtap descriptor to QEMU through `systemd-run --scope` (phase 5) is unproven | Test first in phase 5. Fallback: QMP `getfd` and `netdev_add` while the VM is held at `-S` |
| R9 | QEMU's VNC sound capture with the `none` audio backend (phase 6) may not run in real time on every build | Test on QEMU 6.2, 7.2 and 9.x. Hide the option where it doesn't work |
| R10 | Which devices block live snapshots (`vhost-user-fs`, `usb-host`, `qemu-vdagent`) differs between QEMU versions | Detach USB around live snapshots, take snapshots with the VM off while shared folders are set, test the agent port on each version. Show QEMU's own refusal in plain words |
| R11 | The install script's bridge setup could cut off a server managed over that cable | Automatic rollback after 120 s unless confirmed from a new connection. ArozOS itself never changes the host network |
| R12 | Screens of cluster nodes reached only through a tunnel need ACN stream frames, which are new cluster work | Ship phase 8 with screens on directly reachable nodes first; streams are a separate change, reviewed with the cluster code |

## 11. Licences

- **New Go modules: none**, in the later phases too: rtnetlink, the tap
  ioctls and USB uevents go through `golang.org/x/sys/unix`, already in
  `go.mod`.
- **Front end:** noVNC core (MPL-2.0) and its bundled pako (MIT), vendored
  under `src/web/VMManager/script/novnc/` with their licence files.
- **Host packages** (installed by the script, run as separate programs, not
  linked): QEMU (GPLv2), OVMF / AAVMF (BSD-2-Clause-Patent), SeaBIOS (LGPLv3),
  iPXE (GPLv2), swtpm (BSD-3-Clause). The optional `virtio-win.iso` is
  downloaded by the admin's choice from the Fedora project and is not shipped
  with ArozOS. Phase 7 adds virtiofsd (the Rust one is Apache-2.0 and
  BSD-3-Clause; the C one is part of QEMU), also run as its own program.
- **Inside guests** (installed there by the admin, never shipped): the SPICE
  agent, the VirtIO-FS service and WinFsp.
