#!/usr/bin/env bash
#
# install-qemu.sh - prepare a Linux host for the ArozOS VM Manager
# ================================================================
#
# Installs QEMU, qemu-img, UEFI firmware (OVMF on x86_64, AAVMF on ARM64) and
# the swtpm TPM emulator from your distribution's own repositories, makes sure
# KVM acceleration works, and gives the account that runs ArozOS access to it.
# It ends by checking everything the VM Manager needs and starting a tiny test
# VM to prove it. The design is in src/mod/qemu/PROPOSAL.md.
#
# Supported hosts: Linux on x86_64 (amd64) and ARM64 (aarch64, for example a
# Raspberry Pi 4 or 5 running a 64-bit OS). Debian, Ubuntu and Raspberry Pi OS
# (apt) are the reference platforms; Fedora / RHEL (dnf), Arch (pacman) and
# openSUSE (zypper) are best effort.
#
# Usage:
#   sudo bash install-qemu.sh             install, asking once before changes
#   sudo bash install-qemu.sh -y          install without asking
#   bash install-qemu.sh --check          only report, change nothing (no root needed)
#   sudo bash install-qemu.sh --dry-run   show what would be done
#
# Run with --help for every option.

set -uo pipefail

MIN_QEMU=6.2
VM_USER=arozos-vm
VIRTIO_WIN_URL=https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso
# What this script changed, so uninstall-qemu.sh undoes exactly that and nothing more.
STATE_DIR=/var/lib/arozos-vm
STATE_FILE=$STATE_DIR/installer.state
# QEMU firmware descriptor folders; QEMU_FIRMWARE_DIRS (colon separated) overrides them.
IFS=: read -r -a FIRMWARE_DIRS <<<"${QEMU_FIRMWARE_DIRS:-/usr/share/qemu/firmware:/etc/qemu/firmware}"

ASSUME_YES=0
CHECK_ONLY=0
DRY_RUN=0
MAKE_VM_USER=1
AROZ_USER=""
AROZ_USER_FROM=""
VIRTIO_DIR=""

FAILURES=0
WARNINGS=0
RESTART_NEEDED=0
QEMU_PATH=""
DEVS=""

if [ -t 1 ]; then
	B=$'\033[1m' DIM=$'\033[2m' RED=$'\033[31m' GRN=$'\033[32m' YEL=$'\033[33m' RST=$'\033[0m'
else
	B="" DIM="" RED="" GRN="" YEL="" RST=""
fi

usage() {
	cat <<EOF
Prepare this Linux host for the ArozOS VM Manager (QEMU with KVM).

Usage: sudo bash install-qemu.sh [options]

  -y, --yes             Do not ask before installing
      --check           Only report what is installed and what is missing.
                        Changes nothing and does not need root.
      --dry-run         Print the commands that would run, without running them
      --user NAME       The account that runs ArozOS. Default: the owner of a
                        running arozos process, else the arozos systemd service
      --no-vm-user      Do not create the unprivileged '$VM_USER' account that
                        QEMU switches to when ArozOS runs as root
      --virtio-win DIR  Also download the Windows VirtIO driver disc (about
                        700 MB) to DIR/virtio-win.iso. The VM Manager offers
                        the discs in system/vm/drivers of the ArozOS folder,
                        so from there run: --virtio-win system/vm/drivers
  -h, --help            Show this help

Packages come from your distribution's repositories. What the script changes is
recorded in $STATE_FILE; uninstall-qemu.sh undoes exactly that.
EOF
}

# ---------------------------------------------------------------- helpers ---

say() { printf '%s\n' "$*"; }
step() { printf '\n%s==> %s%s\n' "$B" "$*" "$RST"; }
ok() { printf '  [%s OK %s] %s\n' "$GRN" "$RST" "$*"; }
note() { printf '  [ -- ] %s\n' "$*"; }
warn() {
	printf '  [%sWARN%s] %s\n' "$YEL" "$RST" "$*"
	WARNINGS=$((WARNINGS + 1))
}
bad() {
	printf '  [%sFAIL%s] %s\n' "$RED" "$RST" "$*"
	FAILURES=$((FAILURES + 1))
}
hint() { printf '         %s%s%s\n' "$DIM" "$*" "$RST"; }
die() {
	printf '%sError:%s %s\n' "$RED" "$RST" "$*" >&2
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }

# run CMD...: a command that changes the system. Printed, then run (skipped in --dry-run).
run() {
	local a shown=""
	for a in "$@"; do
		case "$a" in *[[:space:]]*) shown="$shown '$a'" ;; *) shown="$shown $a" ;; esac
	done
	printf '  %s$%s%s\n' "$DIM" "$shown" "$RST"
	[ "$DRY_RUN" = 1 ] && return 0
	"$@"
}

# record KIND VALUE: remember a change for uninstall-qemu.sh (package, account, group, kvm-member, download).
record() {
	[ "$DRY_RUN" = 1 ] && return 0
	mkdir -p "$STATE_DIR" && printf '%s %s\n' "$1" "$2" >>"$STATE_FILE"
}

# did MESSAGE: report a change that run made (or would have made).
did() {
	if [ "$DRY_RUN" = 1 ]; then ok "(dry run) $*"; else ok "$*"; fi
}

# confirm QUESTION: ask on the terminal, also when the script is piped into bash.
confirm() {
	[ "$ASSUME_YES" = 1 ] && return 0
	local reply=""
	if [ -t 0 ]; then
		read -r -p "$1 [Y/n] " reply || return 1
	elif (exec </dev/tty) 2>/dev/null; then
		read -r -p "$1 [Y/n] " reply </dev/tty || return 1
	else
		die "No terminal to ask on. Re-run with --yes to install without asking."
	fi
	case "$reply" in "" | [Yy] | [Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

# version_ge A B: true when version A is B or newer.
version_ge() {
	[ -n "$1" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1)" = "$2" ]
}

# first_version: the first dotted version number on the first input line.
first_version() { sed -n '1s/.*version \([0-9][0-9.]*\).*/\1/p'; }

in_group() { id -nG "$1" 2>/dev/null | tr ' ' '\n' | grep -qx "$2"; }

is_iso() { [ "$(dd if="$1" bs=1 skip=32769 count=5 2>/dev/null)" = CD001 ]; }

parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
		-y | --yes) ASSUME_YES=1 ;;
		--check) CHECK_ONLY=1 ;;
		--dry-run) DRY_RUN=1 ;;
		--no-vm-user) MAKE_VM_USER=0 ;;
		--user)
			[ $# -ge 2 ] || die "--user needs an account name"
			AROZ_USER=$2
			shift
			;;
		--user=*) AROZ_USER=${1#*=} ;;
		--virtio-win)
			[ $# -ge 2 ] || die "--virtio-win needs a folder"
			VIRTIO_DIR=$2
			shift
			;;
		--virtio-win=*) VIRTIO_DIR=${1#*=} ;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			usage >&2
			exit 2
			;;
		esac
		shift
	done
}

# --------------------------------------------------------------- the host ---

detect_platform() {
	[ "$(uname -s)" = Linux ] || die "The VM Manager supports Linux hosts only (this is $(uname -s))."
	case "$(uname -m)" in
	x86_64 | amd64) ARCH=x86_64 ;;
	aarch64 | arm64) ARCH=aarch64 ;;
	armv* | i?86)
		die "This is a 32-bit system ($(uname -m)). KVM needs a 64-bit OS; on a Raspberry Pi install Raspberry Pi OS (64-bit)."
		;;
	*) die "Unsupported CPU architecture $(uname -m). Supported: x86_64 and aarch64." ;;
	esac
	QEMU_BIN=qemu-system-$ARCH

	# A 64-bit kernel can run a 32-bit userland (older Raspberry Pi OS images).
	if have dpkg; then
		local userland
		userland=$(dpkg --print-architecture 2>/dev/null)
		case "$userland" in
		amd64 | arm64 | "") ;;
		*) die "The kernel is 64-bit but the installed system is $userland. Install a 64-bit OS (on a Raspberry Pi: Raspberry Pi OS 64-bit)." ;;
		esac
	fi

	OS_ID=unknown OS_LIKE="" OS_NAME=Linux
	if [ -r /etc/os-release ]; then
		OS_ID=$(. /etc/os-release && printf '%s' "${ID:-unknown}")
		OS_LIKE=$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")
		OS_NAME=$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-Linux}")
	fi
	BOARD=""
	if [ -r /proc/device-tree/model ]; then
		BOARD=$(tr -d '\0' </proc/device-tree/model)
	fi

	if have apt-get; then
		PM=apt
	elif have dnf; then
		PM=dnf
	elif have pacman; then
		PM=pacman
	elif have zypper; then
		PM=zypper
	else
		PM=none
	fi
}

# detect_aroz_user: which account runs ArozOS. Empty when it cannot be told.
detect_aroz_user() {
	if [ -n "$AROZ_USER" ]; then
		id "$AROZ_USER" >/dev/null 2>&1 || die "No such account: $AROZ_USER"
		AROZ_USER_FROM="--user"
		return
	fi
	# Process names are cut at 15 characters (arozos_linux_amd64 -> arozos_linux_am).
	# Exact match so QEMU processes named arozos-vm-<id> are not taken for ArozOS.
	local pid=""
	if have pgrep; then
		pid=$(pgrep -x 'arozos(_linux_[a-z0-9]+)?' 2>/dev/null | head -n 1)
	fi
	if [ -n "$pid" ] && [ -d "/proc/$pid" ]; then
		AROZ_USER=$(stat -c %U "/proc/$pid")
		AROZ_USER_FROM="running arozos process, pid $pid"
		return
	fi
	if have systemctl && systemctl cat arozos.service >/dev/null 2>&1; then
		AROZ_USER=$(systemctl show -p User --value arozos.service 2>/dev/null)
		AROZ_USER=${AROZ_USER:-root}
		AROZ_USER_FROM="arozos.service"
	fi
}

is_rhel_like() {
	[ "$OS_ID" = fedora ] && return 1
	case " $OS_ID $OS_LIKE " in *" rhel "* | *" centos "*) return 0 ;; esac
	return 1
}

# select_packages: REQUIRED must install; OPTIONAL are tried one by one.
select_packages() {
	REQUIRED=()
	OPTIONAL=()
	case "$PM/$ARCH" in
	apt/x86_64)
		REQUIRED=(qemu-system-x86 qemu-utils ovmf ipxe-qemu)
		OPTIONAL=(swtpm swtpm-tools)
		;;
	apt/aarch64)
		REQUIRED=(qemu-system-arm qemu-utils qemu-efi-aarch64 ipxe-qemu)
		OPTIONAL=(swtpm swtpm-tools)
		;;
	dnf/x86_64)
		if is_rhel_like; then
			REQUIRED=(qemu-kvm qemu-img edk2-ovmf)
		else
			REQUIRED=(qemu-system-x86-core qemu-img edk2-ovmf)
			OPTIONAL=(ipxe-roms-qemu qemu-device-display-virtio-vga qemu-device-display-virtio-gpu)
		fi
		OPTIONAL+=(swtpm swtpm-tools)
		;;
	dnf/aarch64)
		if is_rhel_like; then
			REQUIRED=(qemu-kvm qemu-img edk2-aarch64)
		else
			REQUIRED=(qemu-system-aarch64-core qemu-img edk2-aarch64)
			OPTIONAL=(ipxe-roms-qemu qemu-device-display-virtio-gpu qemu-device-display-virtio-gpu-pci)
		fi
		OPTIONAL+=(swtpm swtpm-tools)
		;;
	pacman/x86_64)
		REQUIRED=(qemu-system-x86 qemu-img edk2-ovmf)
		OPTIONAL=(qemu-hw-display-virtio-vga qemu-hw-display-virtio-gpu swtpm)
		;;
	pacman/aarch64)
		REQUIRED=(qemu-system-aarch64 qemu-img)
		OPTIONAL=(edk2-aarch64 qemu-hw-display-virtio-gpu qemu-hw-display-virtio-gpu-pci swtpm)
		;;
	zypper/x86_64)
		REQUIRED=(qemu-x86)
		OPTIONAL=(qemu-img qemu-tools qemu-ovmf-x86_64 qemu-ipxe qemu-hw-display-virtio-vga swtpm)
		;;
	zypper/aarch64)
		REQUIRED=(qemu-arm)
		OPTIONAL=(qemu-img qemu-tools qemu-uefi-aarch64 qemu-ipxe qemu-hw-display-virtio-gpu-pci swtpm)
		;;
	esac

	MISSING_REQ=()
	MISSING_OPT=()
	local p
	for p in ${REQUIRED[@]+"${REQUIRED[@]}"}; do
		pkg_installed "$p" || MISSING_REQ+=("$p")
	done
	for p in ${OPTIONAL[@]+"${OPTIONAL[@]}"}; do
		pkg_installed "$p" || MISSING_OPT+=("$p")
	done
}

pkg_installed() {
	case "$PM" in
	apt) dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed' ;;
	dnf | zypper) rpm -q "$1" >/dev/null 2>&1 ;;
	pacman) pacman -Q "$1" >/dev/null 2>&1 ;;
	*) return 1 ;;
	esac
}

# plan_accounts: decide who goes into the kvm group and whether arozos-vm is needed.
plan_accounts() {
	ADD_TO_KVM=""
	NEED_VM_USER=0
	case "$AROZ_USER" in
	root) NEED_VM_USER=1 ;;
	"")
		# Unknown: prepare for both ways of running ArozOS.
		NEED_VM_USER=1
		if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
			ADD_TO_KVM=$SUDO_USER
		fi
		;;
	*) ADD_TO_KVM=$AROZ_USER ;;
	esac
	[ "$MAKE_VM_USER" = 1 ] || NEED_VM_USER=0
}

show_plan() {
	step "Plan"
	say "  Host:      $OS_NAME, $ARCH${BOARD:+ ($BOARD)}"
	if [ -n "$AROZ_USER" ]; then
		say "  ArozOS:    runs as $AROZ_USER ($AROZ_USER_FROM)"
	else
		say "  ArozOS:    account not found (ArozOS is not running and has no arozos.service)"
	fi
	if [ ${#MISSING_REQ[@]} -gt 0 ] || [ ${#MISSING_OPT[@]} -gt 0 ]; then
		say "  Install:   ${MISSING_REQ[*]-} ${MISSING_OPT[*]-}"
	else
		say "  Packages:  all already installed"
	fi
	if [ ! -e /dev/kvm ]; then
		say "  KVM:       load the KVM kernel module"
	fi
	if [ -n "$ADD_TO_KVM" ] && ! in_group "$ADD_TO_KVM" kvm; then
		say "  Group:     add $ADD_TO_KVM to the kvm group"
	fi
	if [ "$NEED_VM_USER" = 1 ] && ! id "$VM_USER" >/dev/null 2>&1; then
		say "  Account:   create '$VM_USER' (QEMU switches to it when ArozOS runs as root)"
	fi
	if [ -n "$VIRTIO_DIR" ]; then
		say "  Download:  virtio-win.iso (about 700 MB) to $VIRTIO_DIR"
	fi
}

# ---------------------------------------------------------------- changes ---

install_packages() {
	step "Installing packages ($PM)"
	if [ ${#MISSING_REQ[@]} -eq 0 ] && [ ${#MISSING_OPT[@]} -eq 0 ]; then
		ok "All packages are already installed"
		return 0
	fi
	local p
	case "$PM" in
	apt)
		export DEBIAN_FRONTEND=noninteractive
		# No recommends: qemu-system-x86 would otherwise pull in the GTK front end.
		local opts=(-y --no-install-recommends -o DPkg::Lock::Timeout=300)
		run apt-get update || warn "apt-get update failed; using the current package lists"
		if [ ${#MISSING_REQ[@]} -gt 0 ]; then
			run apt-get install "${opts[@]}" "${MISSING_REQ[@]}" || {
				bad "Could not install: ${MISSING_REQ[*]}"
				return 1
			}
			record_packages "${MISSING_REQ[@]}"
		fi
		for p in ${MISSING_OPT[@]+"${MISSING_OPT[@]}"}; do
			if [ "$DRY_RUN" = 0 ] && ! apt-cache show "$p" >/dev/null 2>&1; then
				warn "$p is not available on $OS_NAME"
				continue
			fi
			install_optional "$p" apt-get install "${opts[@]}" "$p"
		done
		;;
	dnf)
		if [ ${#MISSING_REQ[@]} -gt 0 ]; then
			run dnf install -y "${MISSING_REQ[@]}" || {
				bad "Could not install: ${MISSING_REQ[*]}"
				return 1
			}
			record_packages "${MISSING_REQ[@]}"
		fi
		for p in ${MISSING_OPT[@]+"${MISSING_OPT[@]}"}; do
			install_optional "$p" dnf install -y "$p"
		done
		;;
	pacman)
		if [ ${#MISSING_REQ[@]} -gt 0 ]; then
			run pacman -S --needed --noconfirm "${MISSING_REQ[@]}" || {
				bad "Could not install: ${MISSING_REQ[*]}"
				hint "If pacman cannot find the files, update the system first: sudo pacman -Syu"
				return 1
			}
			record_packages "${MISSING_REQ[@]}"
		fi
		for p in ${MISSING_OPT[@]+"${MISSING_OPT[@]}"}; do
			install_optional "$p" pacman -S --needed --noconfirm "$p"
		done
		;;
	zypper)
		if [ ${#MISSING_REQ[@]} -gt 0 ]; then
			run zypper --non-interactive install --no-recommends "${MISSING_REQ[@]}" || {
				bad "Could not install: ${MISSING_REQ[*]}"
				return 1
			}
			record_packages "${MISSING_REQ[@]}"
		fi
		for p in ${MISSING_OPT[@]+"${MISSING_OPT[@]}"}; do
			install_optional "$p" zypper --non-interactive install --no-recommends "$p"
		done
		;;
	esac
	return 0
}

record_packages() {
	local p
	for p in "$@"; do record package "$p"; done
}

# install_optional PACKAGE CMD...: install one optional package, record it on success.
install_optional() {
	local p=$1
	shift
	if run "$@"; then
		record package "$p"
	else
		warn "Could not install optional package $p"
	fi
}

setup_kvm() {
	step "Hardware acceleration (KVM)"
	if [ -e /dev/kvm ]; then
		ok "/dev/kvm is present"
		return 0
	fi
	local mod=""
	if [ "$ARCH" = x86_64 ]; then
		if grep -qw vmx /proc/cpuinfo; then
			mod=kvm_intel
		elif grep -qw svm /proc/cpuinfo; then
			mod=kvm_amd
		fi
	else
		mod=kvm
	fi
	if [ -z "$mod" ]; then
		warn "The CPU does not report virtualization support (see the checks below)"
		return 0
	fi
	if have modprobe; then
		run modprobe "$mod" || true
	fi
	if [ "$DRY_RUN" = 0 ] && [ ! -e /dev/kvm ]; then
		warn "/dev/kvm is still missing after loading $mod (see the checks below)"
	fi
}

setup_accounts() {
	step "Accounts"
	if ! getent group kvm >/dev/null 2>&1; then
		run groupadd --system kvm || {
			bad "Could not create the kvm group"
			return 1
		}
		did "Created the kvm group"
		record group kvm
		if [ -e /dev/kvm ]; then
			run chgrp kvm /dev/kvm
			run chmod 0660 /dev/kvm
		fi
	fi

	if [ "$AROZ_USER" = root ]; then
		ok "ArozOS runs as root and can open /dev/kvm itself"
	elif [ -z "$AROZ_USER" ]; then
		note "Could not tell which account runs ArozOS; preparing for root and ${ADD_TO_KVM:-no other account}"
	fi

	if [ -n "$ADD_TO_KVM" ]; then
		if in_group "$ADD_TO_KVM" kvm; then
			ok "$ADD_TO_KVM is already in the kvm group"
		elif run usermod -aG kvm "$ADD_TO_KVM"; then
			did "Added $ADD_TO_KVM to the kvm group"
			record kvm-member "$ADD_TO_KVM"
			RESTART_NEEDED=1
		else
			bad "Could not add $ADD_TO_KVM to the kvm group"
		fi
	fi

	[ "$NEED_VM_USER" = 1 ] || return 0
	if id "$VM_USER" >/dev/null 2>&1; then
		if in_group "$VM_USER" kvm; then
			ok "Account $VM_USER exists"
		else
			run usermod -aG kvm "$VM_USER" && did "Added $VM_USER to the kvm group" && record kvm-member "$VM_USER"
		fi
		return 0
	fi
	local shell
	for shell in "$(command -v nologin 2>/dev/null)" /usr/sbin/nologin /sbin/nologin /bin/false; do
		[ -n "$shell" ] && [ -x "$shell" ] && break
	done
	if run useradd --system --no-create-home --home-dir /nonexistent --shell "$shell" \
		--groups kvm --comment "ArozOS virtual machines" "$VM_USER"; then
		did "Created account $VM_USER (no login, member of kvm)"
		record account "$VM_USER"
	else
		bad "Could not create account $VM_USER"
	fi
}

download_virtio_win() {
	[ -n "$VIRTIO_DIR" ] || return 0
	step "Windows VirtIO driver disc"
	local target=$VIRTIO_DIR/virtio-win.iso
	if [ -f "$target" ] && is_iso "$target"; then
		ok "Already present: $target"
		return 0
	fi
	run mkdir -p "$VIRTIO_DIR" || {
		bad "Could not create $VIRTIO_DIR"
		return 1
	}
	local dl=()
	if have curl; then
		dl=(curl -fL --retry 3 -C - -o "$target.part" "$VIRTIO_WIN_URL")
	elif have wget; then
		dl=(wget -c -O "$target.part" "$VIRTIO_WIN_URL")
	else
		bad "Neither curl nor wget is installed, cannot download virtio-win.iso"
		return 1
	fi
	run "${dl[@]}" || {
		bad "The download failed; run the script again to resume it"
		return 1
	}
	if [ "$DRY_RUN" = 1 ]; then
		did "Downloaded $target"
		return 0
	fi
	if ! is_iso "$target.part"; then
		bad "The downloaded file is not an ISO image: $target.part"
		return 1
	fi
	mv -f "$target.part" "$target"
	ok "Saved $target"
	record download "$(cd "$VIRTIO_DIR" && pwd)/virtio-win.iso"
}

# ----------------------------------------------------------------- checks ---

verify() {
	step "Checking the host"
	say "  $OS_NAME, $ARCH${BOARD:+ ($BOARD)}"
	check_qemu
	check_qemu_img
	check_firmware
	check_swtpm
	check_kvm
	check_smoke
}

check_qemu() {
	if have "$QEMU_BIN"; then
		QEMU_PATH=$(command -v "$QEMU_BIN")
	elif [ -x /usr/libexec/qemu-kvm ]; then
		QEMU_PATH=/usr/libexec/qemu-kvm
	else
		bad "$QEMU_BIN not found"
		hint "Run this script with sudo to install it."
		return
	fi

	local ver
	ver=$("$QEMU_PATH" --version 2>/dev/null | first_version)
	if version_ge "$ver" "$MIN_QEMU"; then
		ok "QEMU $ver ($QEMU_PATH)"
	else
		bad "QEMU ${ver:-of unknown version} is too old; the VM Manager needs $MIN_QEMU or newer"
		hint "Upgrade the OS (Debian 12, Ubuntu 22.04 or newer) or install QEMU from its backports."
	fi

	if "$QEMU_PATH" -accel help 2>/dev/null | grep -qx kvm; then
		ok "QEMU supports KVM acceleration"
	else
		bad "This QEMU was built without KVM support"
	fi

	DEVS=$("$QEMU_PATH" -device help 2>/dev/null)
	local need want d missing=() absent=()
	if [ "$ARCH" = x86_64 ]; then
		need=(qemu-xhci usb-tablet usb-kbd virtio-net-pci e1000e virtio-blk-pci ide-hd ide-cd VGA)
		want=(virtio-vga tpm-tis virtio-serial-pci rtl8139)
	else
		need=(qemu-xhci usb-tablet usb-kbd virtio-net-pci virtio-blk-pci virtio-scsi-pci scsi-cd virtio-gpu-pci)
		want=(tpm-tis-device virtio-serial-pci)
	fi
	for d in "${need[@]}"; do has_dev "$d" || missing+=("$d"); done
	for d in "${want[@]}"; do has_dev "$d" || absent+=("$d"); done
	if [ ${#missing[@]} -eq 0 ]; then
		ok "All devices the VM presets use are available"
	else
		bad "QEMU is missing devices the VM presets need: ${missing[*]}"
		hint "Some distributions ship them as separate QEMU module packages."
	fi
	if [ ${#absent[@]} -gt 0 ]; then
		warn "Optional devices not available: ${absent[*]}"
	fi
}

has_dev() { printf '%s\n' "$DEVS" | grep -q "name \"$1\""; }

check_qemu_img() {
	if have qemu-img; then
		ok "qemu-img $(qemu-img --version 2>/dev/null | first_version)"
	else
		bad "qemu-img not found (needed to create virtual disks)"
	fi
}

# check_firmware reads QEMU's firmware descriptors, the same files the VM Manager uses.
check_firmware() {
	local d f files=() uefi="" sb=""
	for d in "${FIRMWARE_DIRS[@]}"; do
		for f in "$d"/*.json; do
			[ -f "$f" ] && files+=("$f")
		done
	done
	for f in ${files[@]+"${files[@]}"}; do
		grep -q "\"$ARCH\"" "$f" || continue
		grep -q '"uefi"' "$f" || continue
		[ -n "$uefi" ] || uefi=$f
		if grep -q '"secure-boot"' "$f" && grep -q '"enrolled-keys"' "$f"; then
			sb=$f
		fi
	done

	if [ "$ARCH" = x86_64 ]; then
		if [ -n "$uefi" ]; then
			ok "UEFI firmware ($(basename "$uefi"))"
		else
			warn "No UEFI firmware found: only BIOS virtual machines are possible"
			hint "Install the OVMF package (ovmf on Debian and Ubuntu)."
		fi
		if [ -n "$sb" ]; then
			ok "Secure Boot firmware with Microsoft keys, for Windows 11 ($(basename "$sb"))"
		else
			warn "No Secure Boot firmware with enrolled keys: Windows 11 cannot be installed"
		fi
	else
		if [ -n "$uefi" ]; then
			ok "UEFI firmware ($(basename "$uefi"))"
		else
			bad "No UEFI firmware for ARM64 found; ARM64 virtual machines need it"
			hint "Install the AAVMF package (qemu-efi-aarch64 on Debian and Ubuntu)."
		fi
	fi
}

check_swtpm() {
	if have swtpm; then
		ok "swtpm $(swtpm --version 2>/dev/null | first_version) (virtual TPM 2.0)"
	elif [ "$ARCH" = x86_64 ]; then
		warn "swtpm not found: Windows 11 needs a TPM 2.0, so it cannot be installed"
	else
		note "swtpm not installed (only Windows 11 needs it)"
	fi
}

# can_use_kvm ACCOUNT: can that account open /dev/kvm for reading and writing?
can_use_kvm() {
	local who=$1 mode grp
	[ "$who" = root ] && return 0
	mode=$(stat -c %a /dev/kvm 2>/dev/null) || return 1
	grp=$(stat -c %G /dev/kvm 2>/dev/null)
	[ $((${mode: -1} & 6)) -eq 6 ] && return 0
	[ $((${mode: -2:1} & 6)) -eq 6 ] && in_group "$who" "$grp" && return 0
	return 1
}

# kvm_account: the account to check KVM access for.
kvm_account() {
	if [ -n "$AROZ_USER" ]; then
		printf '%s' "$AROZ_USER"
	elif [ -n "${SUDO_USER:-}" ]; then
		printf '%s' "$SUDO_USER"
	else
		id -un
	fi
}

check_kvm() {
	if [ ! -e /dev/kvm ]; then
		bad "/dev/kvm is missing: VMs would run without acceleration, many times slower"
		kvm_hints
		return
	fi
	ok "/dev/kvm is present"
	local who
	who=$(kvm_account)
	local label=$who
	[ "$who" = "$AROZ_USER" ] && label="$who (the account running ArozOS)"
	if can_use_kvm "$who"; then
		ok "$label can use /dev/kvm"
	else
		bad "$label cannot open /dev/kvm"
		hint "Run this script with sudo to add $who to the kvm group, then restart ArozOS."
	fi
}

kvm_hints() {
	local virt=""
	if have systemd-detect-virt; then
		virt=$(systemd-detect-virt --vm 2>/dev/null || true)
	fi
	if [ "$ARCH" = x86_64 ]; then
		if grep -qwE 'vmx|svm' /proc/cpuinfo; then
			hint "The CPU supports it. Load the module with: sudo modprobe kvm_intel   (or kvm_amd)"
		elif [ -n "$virt" ] && [ "$virt" != none ]; then
			hint "This host is itself a virtual machine ($virt). Turn on nested virtualization for it on the outer host."
		else
			hint "Turn on Intel VT-x or AMD-V (also called SVM or Virtualization Technology) in the BIOS / UEFI setup."
		fi
	else
		case "$BOARD" in
		*"Raspberry Pi"*) hint "Raspberry Pi: KVM needs a Pi 4 or newer with a 64-bit kernel." ;;
		*) hint "The kernel may be built without KVM (CONFIG_KVM)." ;;
		esac
	fi
	if have systemd-detect-virt && systemd-detect-virt --container -q 2>/dev/null; then
		hint "This runs inside a container: /dev/kvm has to be passed through to it."
	fi
}

# check_smoke starts a paused VM with NAT networking and a USB tablet, then quits it over QMP.
check_smoke() {
	[ -n "$QEMU_PATH" ] || return 0
	local as=() who accel=tcg machine cpu out rc
	who=$(id -un)
	if [ "$(id -u)" = 0 ] && [ -n "$AROZ_USER" ] && [ "$AROZ_USER" != root ] && have runuser; then
		as=(runuser -u "$AROZ_USER" --)
		who=$AROZ_USER
	fi
	if [ -e /dev/kvm ] && can_use_kvm "$who"; then
		accel=kvm
	fi
	if [ "$ARCH" = x86_64 ]; then
		machine=q35
	elif [ "$accel" = kvm ]; then
		machine=virt,gic-version=host
	else
		machine=virt
	fi
	if [ "$accel" = kvm ]; then cpu=host; else cpu=max; fi

	out=$(printf '%s\n' '{"execute":"qmp_capabilities"}' '{"execute":"quit"}' |
		timeout 30 ${as[@]+"${as[@]}"} "$QEMU_PATH" -machine "$machine" -accel "$accel" -cpu "$cpu" -m 256 \
			-nodefaults -display none -S -qmp stdio \
			-netdev user,id=n0 -device virtio-net-pci,netdev=n0 \
			-device qemu-xhci -device usb-tablet 2>&1)
	rc=$?

	if [ $rc -eq 0 ] && printf '%s' "$out" | grep -q '"return"'; then
		if [ "$accel" = kvm ]; then
			ok "Test VM started as $who with KVM, NAT networking and a USB tablet"
		else
			warn "Test VM started as $who, but without KVM (software emulation only)"
			if [ -e /dev/kvm ] && [ "$who" != "$(kvm_account)" ]; then
				hint "Run the check with sudo to test as $(kvm_account), the account that runs ArozOS."
			fi
		fi
		return 0
	fi

	bad "The test VM did not start (as $who, $accel)"
	printf '%s\n' "$out" | grep -v '^{' | grep -v '^$' | head -n 5 | while IFS= read -r line; do
		hint "$line"
	done
	if printf '%s' "$out" | grep -qi "netdev.*user\|'user'.*not\|slirp"; then
		hint "This QEMU has no built-in NAT (slirp). Install your distribution's standard QEMU package."
	fi
	if [ "$ARCH" = aarch64 ] && [ "$accel" = kvm ]; then
		local page
		page=$(getconf PAGESIZE 2>/dev/null || echo 4096)
		if [ "$page" != 4096 ]; then
			hint "This kernel uses $page-byte pages. If the error is about KVM, try a 4K-page kernel"
			hint "(Raspberry Pi 5: add kernel=kernel8.img to config.txt and reboot)."
		fi
	fi
}

summary() {
	step "Summary"
	if [ "$FAILURES" -eq 0 ]; then
		say "  ${GRN}This host is ready for the ArozOS VM Manager.${RST}"
		if [ "$WARNINGS" -gt 0 ]; then
			say "  $WARNINGS warning(s) above: some VM types or features will not be offered."
		fi
	else
		say "  ${RED}$FAILURES problem(s) above need attention${RST}, $WARNINGS warning(s)."
	fi
	if [ "$CHECK_ONLY" = 0 ] && [ "$DRY_RUN" = 0 ]; then
		say ""
		if [ "$RESTART_NEEDED" = 1 ]; then
			say "  Restart ArozOS so it detects QEMU and gets its new kvm group membership:"
		else
			say "  Restart ArozOS so it detects QEMU:"
		fi
		if have systemctl && systemctl cat arozos.service >/dev/null 2>&1; then
			say "    sudo systemctl restart arozos"
		else
			say "    stop it and run start.sh again"
		fi
	fi
}

# ------------------------------------------------------------------- main ---

main() {
	parse_args "$@"
	say "${B}ArozOS VM Manager: host setup (QEMU and KVM)${RST}"
	detect_platform
	detect_aroz_user

	if [ "$CHECK_ONLY" = 1 ]; then
		verify
		summary
		exit $((FAILURES > 0))
	fi

	if [ "$(id -u)" != 0 ] && [ "$DRY_RUN" = 0 ]; then
		die "Run this script as root (sudo bash install-qemu.sh), or add --check to only look."
	fi
	if [ "$PM" = none ]; then
		die "No supported package manager (apt, dnf, pacman, zypper) found. Install QEMU ($QEMU_BIN), qemu-img, UEFI firmware and swtpm yourself, then run: bash install-qemu.sh --check"
	fi

	select_packages
	plan_accounts
	show_plan
	if ! confirm "Continue?"; then
		say "Nothing was changed."
		exit 0
	fi

	install_packages
	setup_kvm
	setup_accounts
	download_virtio_win

	if [ "$DRY_RUN" = 1 ]; then
		say ""
		say "  (dry run: the checks below show the host as it is now)"
	fi
	verify
	summary
	exit $((FAILURES > 0))
}

main "$@"
