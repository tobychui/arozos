#!/usr/bin/env bash
#
# uninstall-qemu.sh - undo install-qemu.sh
# ========================================
#
# Removes what install-qemu.sh added for the ArozOS VM Manager: the QEMU,
# firmware and TPM packages it installed, the arozos-vm account, kvm group
# memberships it granted and the driver disc it downloaded. It reads the record
# install-qemu.sh keeps in /var/lib/arozos-vm/installer.state, so packages that
# were on the host before are left alone. Without that record (an install made
# before it existed) it falls back to the packages install-qemu.sh installs by
# default and asks first.
#
# Virtual machines (their disks, settings and the system/vm folder of ArozOS)
# are never deleted: the script only tells you where they are.
#
# Usage:
#   sudo bash uninstall-qemu.sh            remove, asking once before changes
#   sudo bash uninstall-qemu.sh --dry-run  show what would be removed
#
# Run with --help for every option.

set -uo pipefail

VM_USER=arozos-vm
STATE_DIR=/var/lib/arozos-vm
STATE_FILE=$STATE_DIR/installer.state

ASSUME_YES=0
DRY_RUN=0
PURGE=0
AUTOREMOVE=0
KEEP_PACKAGES=0
FORCE=0
STOP_VMS=0

FAILURES=0
WARNINGS=0

if [ -t 1 ]; then
	B=$'\033[1m' DIM=$'\033[2m' RED=$'\033[31m' GRN=$'\033[32m' YEL=$'\033[33m' RST=$'\033[0m'
else
	B="" DIM="" RED="" GRN="" YEL="" RST=""
fi

usage() {
	cat <<EOF
Remove what install-qemu.sh installed for the ArozOS VM Manager.

Usage: sudo bash uninstall-qemu.sh [options]

  -y, --yes            Do not ask before removing
      --dry-run        Print the commands that would run, without running them
      --purge          Also delete the packages' configuration files
      --autoremove     Also remove dependencies nothing else needs any more
                       (system-wide, as your package manager decides)
      --keep-packages  Leave the packages installed; only undo accounts, group
                       memberships and downloads
      --stop-vms       Power off running ArozOS virtual machines first. This is
                       like pulling the plug: unsaved work inside them is lost
      --force          Continue when other software would be removed together
                       with QEMU (for example libvirt or GNOME Boxes)
  -h, --help           Show this help

Virtual machine disks and settings are never deleted.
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

run() {
	local a shown=""
	for a in "$@"; do
		case "$a" in *[[:space:]]*) shown="$shown '$a'" ;; *) shown="$shown $a" ;; esac
	done
	printf '  %s$%s%s\n' "$DIM" "$shown" "$RST"
	[ "$DRY_RUN" = 1 ] && return 0
	"$@"
}

did() {
	if [ "$DRY_RUN" = 1 ]; then ok "(dry run) $*"; else ok "$*"; fi
}

confirm() {
	[ "$ASSUME_YES" = 1 ] && return 0
	local reply=""
	if [ -t 0 ]; then
		read -r -p "$1 [y/N] " reply || return 1
	elif (exec </dev/tty) 2>/dev/null; then
		read -r -p "$1 [y/N] " reply </dev/tty || return 1
	else
		die "No terminal to ask on. Re-run with --yes to remove without asking."
	fi
	case "$reply" in [Yy] | [Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

in_group() { id -nG "$1" 2>/dev/null | tr ' ' '\n' | grep -qx "$2"; }

# in_list WORD WORDS...: is WORD one of WORDS?
in_list() {
	local w=$1 x
	shift
	for x in "$@"; do [ "$x" = "$w" ] && return 0; done
	return 1
}

parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
		-y | --yes) ASSUME_YES=1 ;;
		--dry-run) DRY_RUN=1 ;;
		--purge) PURGE=1 ;;
		--autoremove) AUTOREMOVE=1 ;;
		--keep-packages) KEEP_PACKAGES=1 ;;
		--stop-vms) STOP_VMS=1 ;;
		--force) FORCE=1 ;;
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
	[ "$(uname -s)" = Linux ] || die "This script is for Linux hosts (this is $(uname -s))."
	case "$(uname -m)" in
	x86_64 | amd64) ARCH=x86_64 ;;
	aarch64 | arm64) ARCH=aarch64 ;;
	*) ARCH=$(uname -m) ;;
	esac
	OS_ID=unknown OS_LIKE=""
	if [ -r /etc/os-release ]; then
		OS_ID=$(. /etc/os-release && printf '%s' "${ID:-unknown}")
		OS_LIKE=$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")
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

is_rhel_like() {
	[ "$OS_ID" = fedora ] && return 1
	case " $OS_ID $OS_LIKE " in *" rhel "* | *" centos "*) return 0 ;; esac
	return 1
}

# default_packages: what install-qemu.sh installs on this host when nothing was there.
default_packages() {
	case "$PM/$ARCH" in
	apt/x86_64) echo qemu-system-x86 qemu-utils ovmf ipxe-qemu swtpm swtpm-tools ;;
	apt/aarch64) echo qemu-system-arm qemu-utils qemu-efi-aarch64 ipxe-qemu swtpm swtpm-tools ;;
	dnf/x86_64)
		if is_rhel_like; then
			echo qemu-kvm qemu-img edk2-ovmf swtpm swtpm-tools
		else
			echo qemu-system-x86-core qemu-img edk2-ovmf ipxe-roms-qemu qemu-device-display-virtio-vga qemu-device-display-virtio-gpu swtpm swtpm-tools
		fi
		;;
	dnf/aarch64)
		if is_rhel_like; then
			echo qemu-kvm qemu-img edk2-aarch64 swtpm swtpm-tools
		else
			echo qemu-system-aarch64-core qemu-img edk2-aarch64 ipxe-roms-qemu qemu-device-display-virtio-gpu qemu-device-display-virtio-gpu-pci swtpm swtpm-tools
		fi
		;;
	pacman/x86_64) echo qemu-system-x86 qemu-img edk2-ovmf qemu-hw-display-virtio-vga qemu-hw-display-virtio-gpu swtpm ;;
	pacman/aarch64) echo qemu-system-aarch64 qemu-img edk2-aarch64 qemu-hw-display-virtio-gpu qemu-hw-display-virtio-gpu-pci swtpm ;;
	zypper/x86_64) echo qemu-x86 qemu-img qemu-tools qemu-ovmf-x86_64 qemu-ipxe qemu-hw-display-virtio-vga swtpm ;;
	zypper/aarch64) echo qemu-arm qemu-img qemu-tools qemu-uefi-aarch64 qemu-ipxe qemu-hw-display-virtio-gpu-pci swtpm ;;
	esac
}

pkg_installed() {
	case "$PM" in
	apt) dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed' ;;
	dnf | zypper) rpm -q "$1" >/dev/null 2>&1 ;;
	pacman) pacman -Q "$1" >/dev/null 2>&1 ;;
	*) return 1 ;;
	esac
}

# load_state fills PACKAGES, ACCOUNTS, MEMBERS and DOWNLOADS from the record, or the defaults.
load_state() {
	PACKAGES=()
	ACCOUNTS=()
	MEMBERS=()
	DOWNLOADS=()
	HAVE_STATE=0
	local kind value p
	if [ -r "$STATE_FILE" ]; then
		HAVE_STATE=1
		while read -r kind value; do
			[ -n "$value" ] || continue
			case "$kind" in
			package) in_list "$value" ${PACKAGES[@]+"${PACKAGES[@]}"} || PACKAGES+=("$value") ;;
			account) in_list "$value" ${ACCOUNTS[@]+"${ACCOUNTS[@]}"} || ACCOUNTS+=("$value") ;;
			kvm-member) in_list "$value" ${MEMBERS[@]+"${MEMBERS[@]}"} || MEMBERS+=("$value") ;;
			download) in_list "$value" ${DOWNLOADS[@]+"${DOWNLOADS[@]}"} || DOWNLOADS+=("$value") ;;
			esac
		done <"$STATE_FILE"
	else
		for p in $(default_packages); do PACKAGES+=("$p"); done
		if id "$VM_USER" >/dev/null 2>&1; then
			ACCOUNTS+=("$VM_USER")
		fi
	fi

	# Only what is still there.
	INSTALLED=()
	for p in ${PACKAGES[@]+"${PACKAGES[@]}"}; do
		pkg_installed "$p" && INSTALLED+=("$p")
	done
	[ "$KEEP_PACKAGES" = 1 ] && INSTALLED=()
	local a still=()
	for a in ${ACCOUNTS[@]+"${ACCOUNTS[@]}"}; do
		id "$a" >/dev/null 2>&1 && still+=("$a")
	done
	ACCOUNTS=(${still[@]+"${still[@]}"})
	still=()
	for a in ${MEMBERS[@]+"${MEMBERS[@]}"}; do
		in_list "$a" ${ACCOUNTS[@]+"${ACCOUNTS[@]}"} && continue # its account goes anyway
		in_group "$a" kvm && still+=("$a")
	done
	MEMBERS=(${still[@]+"${still[@]}"})
	still=()
	for a in ${DOWNLOADS[@]+"${DOWNLOADS[@]}"}; do
		[ -f "$a" ] && still+=("$a")
	done
	DOWNLOADS=(${still[@]+"${still[@]}"})
}

# find_vms lists running ArozOS VMs (QEMU named arozos-vm-<id>) and other QEMU processes.
find_vms() {
	AROZ_VMS=()
	OTHER_QEMU=()
	have pgrep || return 0
	local pid
	while read -r pid; do
		[ -n "$pid" ] && AROZ_VMS+=("$pid")
	done < <(pgrep '^arozos-vm-' 2>/dev/null; pgrep -u "$VM_USER" '^swtpm' 2>/dev/null)
	while read -r pid; do
		[ -n "$pid" ] || continue
		in_list "$pid" ${AROZ_VMS[@]+"${AROZ_VMS[@]}"} || OTHER_QEMU+=("$pid")
	done < <(pgrep '^qemu-system-|^qemu-kvm$' 2>/dev/null)
}

describe_pid() { ps -o pid=,user=,args= -p "$1" 2>/dev/null | cut -c1-110; }

# aroz_dir: the ArozOS folder, from the running process or its systemd service.
aroz_dir() {
	local pid dir=""
	if have pgrep; then
		pid=$(pgrep -x 'arozos(_linux_[a-z0-9]+)?' 2>/dev/null | head -n 1)
		[ -n "$pid" ] && dir=$(readlink "/proc/$pid/cwd" 2>/dev/null)
	fi
	if [ -z "$dir" ] && have systemctl && systemctl cat arozos.service >/dev/null 2>&1; then
		dir=$(systemctl show -p WorkingDirectory --value arozos.service 2>/dev/null)
	fi
	printf '%s' "$dir"
}

# collateral PACKAGES...: other packages apt would remove together with these.
collateral() {
	[ "$PM" = apt ] || return 0
	local mode=remove
	[ "$PURGE" = 1 ] && mode=purge
	apt-get -s "$mode" "$@" 2>/dev/null | awk '/^(Remv|Purg) /{print $2}' | while read -r p; do
		in_list "$p" "$@" || printf '%s\n' "$p"
	done
}

show_plan() {
	step "Plan"
	if [ "$HAVE_STATE" = 0 ]; then
		note "install-qemu.sh left no record (it was run before it kept one)."
		hint "Using the packages it installs by default; packages you had before may be among them."
	fi
	if [ ${#INSTALLED[@]} -gt 0 ]; then
		say "  Remove:    ${INSTALLED[*]}"
		[ "$PURGE" = 1 ] && say "             (with their configuration files)"
		[ "$AUTOREMOVE" = 1 ] && say "             (and dependencies nothing else needs)"
	elif [ "$KEEP_PACKAGES" = 1 ]; then
		say "  Packages:  kept (--keep-packages)"
	else
		say "  Packages:  none of them are installed"
	fi
	if [ ${#EXTRA[@]} -gt 0 ]; then
		say "  ${YEL}Also removed by $PM:${RST} ${EXTRA[*]}"
	fi
	local a
	for a in ${ACCOUNTS[@]+"${ACCOUNTS[@]}"}; do say "  Account:   delete $a"; done
	for a in ${MEMBERS[@]+"${MEMBERS[@]}"}; do say "  Group:     take $a out of the kvm group"; done
	for a in ${DOWNLOADS[@]+"${DOWNLOADS[@]}"}; do say "  Delete:    $a"; done
	if [ ${#AROZ_VMS[@]} -gt 0 ] && [ "$STOP_VMS" = 1 ]; then
		say "  ${YEL}Power off:${RST} ${#AROZ_VMS[@]} running ArozOS VM process(es)"
	fi
	if [ ${#INSTALLED[@]} -eq 0 ] && [ ${#ACCOUNTS[@]} -eq 0 ] && [ ${#MEMBERS[@]} -eq 0 ] && [ ${#DOWNLOADS[@]} -eq 0 ]; then
		NOTHING=1
	fi
}

# ---------------------------------------------------------------- changes ---

stop_vms() {
	[ ${#AROZ_VMS[@]} -gt 0 ] || return 0
	step "Powering off virtual machines"
	local pid i
	for pid in "${AROZ_VMS[@]}"; do
		run kill -TERM "$pid" || true
	done
	[ "$DRY_RUN" = 1 ] && return 0
	for i in $(seq 1 20); do
		find_vms
		[ ${#AROZ_VMS[@]} -eq 0 ] && break
		sleep 0.5
	done
	if [ ${#AROZ_VMS[@]} -gt 0 ]; then
		for pid in "${AROZ_VMS[@]}"; do kill -KILL "$pid" 2>/dev/null || true; done
		sleep 1
	fi
	did "Virtual machines are off"
}

remove_packages() {
	[ ${#INSTALLED[@]} -gt 0 ] || return 0
	step "Removing packages ($PM)"
	local yes=()
	case "$PM" in
	apt)
		export DEBIAN_FRONTEND=noninteractive
		local mode=remove
		[ "$PURGE" = 1 ] && mode=purge
		run apt-get "$mode" -y -o DPkg::Lock::Timeout=300 "${INSTALLED[@]}" || {
			bad "apt-get $mode failed"
			return 1
		}
		if [ "$AUTOREMOVE" = 1 ]; then
			run apt-get autoremove -y -o DPkg::Lock::Timeout=300 || warn "apt-get autoremove failed"
		fi
		;;
	dnf)
		# dnf lists what it removes; let it ask unless --yes.
		[ "$ASSUME_YES" = 1 ] && yes=(-y)
		run dnf remove ${yes[@]+"${yes[@]}"} "${INSTALLED[@]}" || {
			bad "dnf remove failed or was cancelled"
			return 1
		}
		if [ "$AUTOREMOVE" = 1 ]; then
			run dnf autoremove ${yes[@]+"${yes[@]}"} || warn "dnf autoremove failed"
		fi
		;;
	pacman)
		# pacman -R refuses when other packages need these, which is the safe answer.
		local flags=-R
		[ "$AUTOREMOVE" = 1 ] && flags=${flags}s
		[ "$PURGE" = 1 ] && flags=${flags}n
		[ "$ASSUME_YES" = 1 ] && yes=(--noconfirm)
		run pacman "$flags" ${yes[@]+"${yes[@]}"} "${INSTALLED[@]}" || {
			bad "pacman could not remove the packages (another package may need them)"
			return 1
		}
		;;
	zypper)
		[ "$ASSUME_YES" = 1 ] && yes=(--non-interactive)
		local clean=()
		[ "$AUTOREMOVE" = 1 ] && clean=(--clean-deps)
		run zypper ${yes[@]+"${yes[@]}"} remove ${clean[@]+"${clean[@]}"} "${INSTALLED[@]}" || {
			bad "zypper remove failed or was cancelled"
			return 1
		}
		;;
	*)
		bad "No supported package manager found; remove ${INSTALLED[*]} yourself"
		return 1
		;;
	esac
	did "Removed ${INSTALLED[*]}"
}

undo_accounts() {
	[ ${#ACCOUNTS[@]} -gt 0 ] || [ ${#MEMBERS[@]} -gt 0 ] || return 0
	step "Accounts"
	local a
	for a in ${MEMBERS[@]+"${MEMBERS[@]}"}; do
		if run gpasswd -d "$a" kvm >/dev/null; then
			did "Took $a out of the kvm group"
		else
			bad "Could not take $a out of the kvm group"
		fi
	done
	for a in ${ACCOUNTS[@]+"${ACCOUNTS[@]}"}; do
		if [ "$DRY_RUN" = 0 ] && have pgrep && pgrep -u "$a" >/dev/null 2>&1; then
			bad "$a still has running processes; it was not deleted"
			hint "Shut its virtual machines down, or re-run with --stop-vms."
			continue
		fi
		if run userdel "$a"; then
			did "Deleted account $a"
		else
			bad "Could not delete account $a"
		fi
	done
	note "The kvm group itself stays; the system uses it for /dev/kvm."
}

remove_downloads() {
	[ ${#DOWNLOADS[@]} -gt 0 ] || return 0
	step "Downloads"
	local f
	for f in "${DOWNLOADS[@]}"; do
		if run rm -f "$f"; then did "Deleted $f"; else bad "Could not delete $f"; fi
	done
}

forget_state() {
	[ "$HAVE_STATE" = 1 ] || return 0
	[ "$FAILURES" -eq 0 ] || return 0
	run rm -f "$STATE_FILE"
	run rmdir "$STATE_DIR" 2>/dev/null || true
}

summary() {
	step "Summary"
	if [ "$FAILURES" -eq 0 ]; then
		say "  ${GRN}Done.${RST} Restart ArozOS so the VM Manager notices QEMU is gone."
	else
		say "  ${RED}$FAILURES step(s) failed${RST}; see above. Running the script again retries them."
	fi
	local dir
	dir=$(aroz_dir)
	if [ -n "$dir" ] && [ -d "$dir/system/vm" ]; then
		say ""
		say "  Your virtual machines were left in place:"
		say "    $dir/system/vm   ($(du -sh "$dir/system/vm" 2>/dev/null | cut -f1))"
		say "  Delete that folder yourself if you no longer need them. VM libraries you"
		say "  added on other drives are listed in $dir/system/vm/libraries.json."
	fi
}

# ------------------------------------------------------------------- main ---

main() {
	parse_args "$@"
	say "${B}ArozOS VM Manager: remove QEMU and KVM setup${RST}"
	detect_platform
	if [ "$(id -u)" != 0 ] && [ "$DRY_RUN" = 0 ]; then
		die "Run this script as root (sudo bash uninstall-qemu.sh), or add --dry-run to only look."
	fi

	load_state
	find_vms
	EXTRA=()
	local p
	if [ ${#INSTALLED[@]} -gt 0 ]; then
		while read -r p; do [ -n "$p" ] && EXTRA+=("$p"); done < <(collateral "${INSTALLED[@]}")
	fi

	if [ ${#AROZ_VMS[@]} -gt 0 ] && [ "$STOP_VMS" = 0 ]; then
		step "Virtual machines are running"
		for p in "${AROZ_VMS[@]}"; do hint "$(describe_pid "$p")"; done
		die "Shut them down in the VM Manager first, or re-run with --stop-vms to power them off."
	fi
	if [ ${#OTHER_QEMU[@]} -gt 0 ] && [ ${#INSTALLED[@]} -gt 0 ]; then
		step "Other QEMU processes are running"
		for p in "${OTHER_QEMU[@]}"; do hint "$(describe_pid "$p")"; done
		warn "They are not ArozOS VMs and keep running, but will not start again once QEMU is removed."
	fi

	NOTHING=0
	show_plan
	if [ "$NOTHING" = 1 ]; then
		say ""
		say "  Nothing to remove."
		summary
		exit 0
	fi
	if [ ${#EXTRA[@]} -gt 0 ] && [ "$FORCE" = 0 ]; then
		say ""
		die "Removing QEMU would also remove the packages listed above. Re-run with --force if that is what you want, or with --keep-packages to only undo the accounts."
	fi
	if ! confirm "Continue?"; then
		say "Nothing was changed."
		exit 0
	fi

	[ "$STOP_VMS" = 1 ] && stop_vms
	remove_packages
	undo_accounts
	remove_downloads
	forget_state
	summary
	exit $((FAILURES > 0))
}

main "$@"
