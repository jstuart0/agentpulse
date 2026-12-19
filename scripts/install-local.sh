#!/usr/bin/env bash
set -euo pipefail

# AgentPulse local installer
# One-command Bun + SQLite deployment for macOS/Linux.

# One block: bash reads the whole script before running any of it, so
# `curl | bash` never runs a half-downloaded script, and an early exit doesn't
# leave curl writing into a closed pipe.
{

# A trailing slash on HOME would put "//" in every path derived from it.
while [[ "$HOME" == */ && "$HOME" != / ]]; do HOME="${HOME%/}"; done

REPO_URL="https://github.com/jstuart0/agentpulse.git"
# Empty means "the latest release": resolved from the repository's v*.*.* tags before the clone. --ref names a
# branch or tag to follow instead, and then the install follows that ref, not releases.
REPO_REF=""
INSTALL_TRACK="release"
SUPERVISOR_ONLY="false"
SERVER_URL=""
AP_ENROLL_TOKEN=""
AGENTPULSE_DIR="${HOME%/}/.agentpulse"
LOG_DIR="${AGENTPULSE_DIR}/logs"
INSTALL_DIR="${AGENTPULSE_DIR}/app"
INSTALL_DIR_GIVEN="false"
DATA_DIR="${AGENTPULSE_DIR}/data"
DATA_DIR_GIVEN="false"
PORT="3000"
HOST="0.0.0.0"
PUBLIC_URL=""
DISABLE_AUTH="true"
API_KEY=""
AUTO_HOOKS="true"
AUTO_SUPERVISOR="true"
SERVICE_MODE="auto"
SERVICE_NAME="agentpulse"
SKIP_SUPERVISOR_GIVEN="false"
# The folders the supervisor may start agents in, one per line, from --trusted-root; empty means "decide later"
# (keep a usable saved list, else ask, else ~/dev).
TRUSTED_ROOTS_GIVEN=""
TRUSTED_ROOTS=""
# A certificate the supervisor should trust for the server (--ca-cert), for a server with a self-signed one.
# CA_CERT_GIVEN is the path as typed; it is read once, in ap_local_validate_args, and never again: what is
# installed is CA_CERT_PEM, the single certificate block taken from that one read.
CA_CERT_GIVEN=""
CA_CERT_PEM=""
CA_CERT_REPORT=""
CA_CERT_ANY_NAME="false"
# --yes (or AGENTPULSE_NONINTERACTIVE=1): never ask a question; use the saved or default answer, or stop.
NONINTERACTIVE="false"
case "${AGENTPULSE_NONINTERACTIVE:-}" in 1|true|yes) NONINTERACTIVE="true" ;; esac

# An option that takes a value but has none: it is last on the line, or the next
# word is another option.
need_value() {
  if [[ $# -lt 2 || "$2" == --* ]]; then
    printf '  ✗ %s needs a value\n' "$1" >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) need_value "$@"; REPO_REF="$2"; INSTALL_TRACK="ref"; shift 2 ;;
    --repo) need_value "$@"; REPO_URL="$2"; shift 2 ;;
    --dir) need_value "$@"; INSTALL_DIR="$2"; INSTALL_DIR_GIVEN="true"; shift 2 ;;
    --data-dir) need_value "$@"; DATA_DIR="$2"; DATA_DIR_GIVEN="true"; shift 2 ;;
    --port) need_value "$@"; PORT="$2"; shift 2 ;;
    --host) need_value "$@"; HOST="$2"; shift 2 ;;
    --public-url) need_value "$@"; PUBLIC_URL="$2"; shift 2 ;;
    --disable-auth) need_value "$@"; DISABLE_AUTH="$2"; shift 2 ;;
    --api-key) need_value "$@"; API_KEY="$2"; shift 2 ;;
    --skip-hooks) AUTO_HOOKS="false"; shift 1 ;;
    --skip-supervisor) AUTO_SUPERVISOR="false"; SKIP_SUPERVISOR_GIVEN="true"; shift 1 ;;
    --supervisor-only) SUPERVISOR_ONLY="true"; shift 1 ;;
    --server-url) need_value "$@"; SERVER_URL="$2"; shift 2 ;;
    --trusted-root)
      need_value "$@"
      # The list is kept one root per line, so a newline (or any control character) in a root would split it.
      if [[ "$(printf '%s' "$2" | LC_ALL=C tr -d '\000-\037\177')" != "$2" ]]; then
        printf '  ✗ --trusted-root must not contain control characters or line breaks\n' >&2
        exit 1
      fi
      TRUSTED_ROOTS_GIVEN="${TRUSTED_ROOTS_GIVEN}${2}"$'\n'; shift 2 ;;
    --ca-cert) need_value "$@"; CA_CERT_GIVEN="$2"; shift 2 ;;
    --ca-cert-any-name) CA_CERT_ANY_NAME="true"; shift 1 ;;
    --yes|-y) NONINTERACTIVE="true"; shift 1 ;;
    --service) need_value "$@"; SERVICE_MODE="$2"; shift 2 ;;
    -h|--help)
      cat <<EOF
AgentPulse local installer

Usage:
  curl -fsSL <script-url> | bash

Options:
  --ref <git-ref>          Git branch or tag to follow instead of releases (default: latest release)
  --repo <git-url>         Git repo to install from
  --dir <path>             Install directory (default: ~/.agentpulse/app)
  --data-dir <path>        SQLite/data directory (default: ~/.agentpulse/data)
  --port <port>            Web port (default: 3000)
  --host <host>            Bind host (default: 0.0.0.0)
  --public-url <url>       Public URL used for setup.sh output
  --disable-auth <bool>    Set DISABLE_AUTH (default: true)
  --api-key <key>          Set AGENTPULSE_INITIAL_API_KEY
  --skip-hooks             Do not auto-run setup.sh after install
  --skip-supervisor        Do not auto-install the local supervisor
  --supervisor-only        Install only the supervisor, for a server running elsewhere
  --server-url <url>       The server a --supervisor-only host reports to (https, or http on a trusted network)
  --trusted-root <dir>     A folder the supervisor may start agents in; repeat it for more than one. The list
                           you give REPLACES the one saved in supervisor.json. Without it the installer keeps
                           the saved list, else uses ~/dev if it exists, else asks (never your home folder).
  --ca-cert <file>         The server's certificate (PEM, exactly one), for a server with a self-signed one:
                           saved as ~/.agentpulse/server-ca.pem and trusted by the supervisor and by
                           agentpulse update. With openssl present it must name the server's host; the
                           subject and SHA-256 fingerprint are printed
  --ca-cert-any-name       Accept a --ca-cert that isn't a self-signed certificate naming the server (a root or an
                           issued certificate you mean to trust), or that can't be inspected for want of openssl
  --yes, -y                Never ask a question (also AGENTPULSE_NONINTERACTIVE=1)
  --service <mode>         auto | none | systemd | launchd

A --supervisor-only install reads its enrollment token from AGENTPULSE_SUPERVISOR_ENROLLMENT_TOKEN, or asks for it
without echoing it. The token is never taken from the command line.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1"
      exit 1
      ;;
  esac
done

need_cmd() {
  command -v "$1" >/dev/null 2>&1
}

# >>> agentpulse-private-write
# AGEN-21 (security, Medium): .env.local and supervisor.json both hold
# secrets in plaintext (AGENTPULSE_INITIAL_API_KEY, and the supervisor
# credential/enrollment token respectively) and were previously written
# with a bare `cat > path <<EOF` / python3 `open(path, "w")` — both follow
# a symlink at the destination and leave the file at the OS-default create
# mode (0644 under a typical umask), readable by any local user.
# ap_write_private_no_follow is the same no-follow, 0600 primitive already
# established in scripts/setup-hooks.sh and scripts/setup-relay.sh for
# exactly this class of file (hook-auth-header); ported here verbatim
# rather than shared, since install-local.sh has no other dependency on
# those files and stays a single self-contained installer.
#
# AGEN-21 (xander, High): the old `tmp="${path}.$$.tmp"` is predictable —
# an attacker doesn't need to win any race, just pre-plant a symlink at
# every plausible PID's tmp name before the script ever runs; the old
# `> "$tmp"` then follows straight through it. mktemp's XXXXXX suffix is
# unguessable and O_CREAT|O_EXCL under the hood (atomic — refuses if
# anything, symlink or not, already exists at that exact random path), so
# nothing can be pre-planted at it. The `[ -L "$tmp" ]` check afterward and
# `set -C`'s noclobber are belt-and-suspenders, not the primary defense: an
# environment with no mktemp falls back to a PID+$RANDOM name plus its own
# noclobber create-or-fail (uniqueness, not the atomicity mktemp gives).
ap_write_private_no_follow() {
  local path="$1" content="$2" dir tmp
  dir="$(dirname -- "$path")"
  if [ -L "$dir" ]; then
    echo "refusing to write into a symlinked directory: $dir" >&2
    return 1
  fi
  mkdir -p "$dir"
  if [ -L "$path" ]; then
    echo "refusing to write through a symlink: $path" >&2
    return 1
  fi
  if command -v mktemp >/dev/null 2>&1; then
    tmp="$(mktemp "${dir}/.$(basename -- "$path").XXXXXX")" || {
      echo "refusing: could not create a private temp file in $dir" >&2
      return 1
    }
  else
    tmp="${dir}/.$(basename -- "$path").$$.${RANDOM}${RANDOM}.tmp"
    if ! ( umask 077 && set -C && : > "$tmp" ) 2>/dev/null; then
      echo "refusing: could not create a private temp file: $tmp" >&2
      return 1
    fi
  fi
  if [ -L "$tmp" ]; then
    echo "refusing to write through a symlink: $tmp" >&2
    return 1
  fi
  if ! ( set -C && printf '%s' "$content" >| "$tmp" ); then
    echo "refusing: could not write private temp file: $tmp" >&2
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  mv -f -- "$tmp" "$path"
}
# <<< agentpulse-private-write
# >>> agentpulse-bun
# Shared by scripts/setup-relay.sh and scripts/install-local.sh: the pinned Bun
# release, how a Bun on this machine is judged, and how the pinned one is
# fetched. Byte-identical in both scripts and in the copies the server serves
# (scripts/installer-shared-blocks.test.ts checks it); change all or none.
# Rules for this block: every function ends in an explicit `return`, a
# predicate is used only inside `if` or with `||`, nothing expands a whole
# array, no substitution puts `&` in a pattern-replacement (bash 5.2 reads it
# as the matched text), no exit handler is installed, and nothing is printed on
# success. Failures print a ✗ line on stderr. AP_REASON carries why the last
# path check refused.

BUN_VERSION="1.3.12"
BUN_MIN_VERSION="$BUN_VERSION"

# True when version $1 is at least $2 (numeric x.y.z; anything else is false).
version_at_least() {
  local IFS=. i x y
  local -a have want
  read -r -a have <<<"${1%%[-+]*}"
  read -r -a want <<<"$2"
  for i in 0 1 2; do
    x="${have[i]:-0}"
    y="${want[i]:-0}"
    [[ "$x" =~ ^[0-9]+$ ]] || return 1
    if (( x > y )); then return 0; fi
    if (( x < y )); then return 1; fi
  done
  return 0
}

# The Bun release asset for this machine. Args: os (`uname -s`), arch
# (`uname -m`), avx2 (yes/no — CPU supports AVX2), musl (yes/no — musl libc),
# rosetta (yes/no — x86_64 uname under Rosetta 2 on Apple Silicon). Echoes
# nothing for a platform with no pinned asset.
bun_asset_for() {
  local os="$1" arch="$2" avx2="$3" musl="$4" rosetta="$5"
  case "$os" in
    Darwin)
      if [[ "$arch" == "arm64" || "$rosetta" == "yes" ]]; then
        echo "darwin-aarch64"
      elif [[ "$arch" == "x86_64" ]]; then
        [[ "$avx2" == "yes" ]] && echo "darwin-x64" || echo "darwin-x64-baseline"
      fi ;;
    Linux)
      case "$arch" in
        x86_64|amd64)
          if [[ "$musl" == "yes" ]]; then
            [[ "$avx2" == "yes" ]] && echo "linux-x64-musl" || echo "linux-x64-musl-baseline"
          else
            [[ "$avx2" == "yes" ]] && echo "linux-x64" || echo "linux-x64-baseline"
          fi ;;
        aarch64|arm64)
          [[ "$musl" == "yes" ]] && echo "linux-aarch64-musl" || echo "linux-aarch64" ;;
      esac ;;
  esac
}

# SHA256 of the Bun 1.3.12 release zip for the given asset name — taken from
# https://github.com/oven-sh/bun/releases/download/bun-v1.3.12/SHASUMS256.txt
# and independently re-verified by downloading and hashing each file.
# TO UPGRADE: bump BUN_VERSION above and every hash here together, from that
# release's own SHASUMS256.txt — re-download and re-hash at least one asset
# yourself rather than trusting the file alone.
bun_asset_sha256() {
  case "$1" in
    darwin-aarch64) echo "6c4bb87dd013ed1a8d6a16e357a3d094959fd5530b4d7061f7f3680c3c7cea1c" ;;
    darwin-x64) echo "0f58c53a3e7947f1e626d2f8d285f97c14b7cadcca9c09ebafc0ae9d35b58c3d" ;;
    darwin-x64-baseline) echo "cc4e22130c2bc2d944d3a286de08f2ed37fa74136e59760f3a4661e610246474" ;;
    linux-x64) echo "11dc3ee11bc1695e149737c6ca3d5619302cf4346e6b8a6ec7988967ef01ddc5" ;;
    linux-x64-baseline) echo "f8bb377a9ae93d44697ff91a2611164d2aedc9263415d623b0c3af24a6f55dab" ;;
    linux-x64-musl) echo "5a9f9a2102d4bd0d5210b4f6bd345151d2310623947085177c1b306e8587dce6" ;;
    linux-x64-musl-baseline) echo "a95e079aef96f1387b86e27b69f9a6babbd08154d9a59483f29d9de285b8e3ad" ;;
    linux-aarch64) echo "c40bc0ebca11bde7d75af497a654a874d0c7fd8d6a8d6031c173c10c9064297b" ;;
    linux-aarch64-musl) echo "731baab945bc471c17248ea375e66f71442879d2595c54045b3e861f4e8b9ab1" ;;
  esac
}

# The pinned release asset for this machine, or nothing when there is none.
# $1 is where CPU flags are read on Linux (an argument, so a test can point it
# at a file).
ap_bun_asset() {
  local cpuinfo="${1:-/proc/cpuinfo}" s m rosetta="no" avx2="no" musl="no" ldd_out
  s="$(uname -s)"
  m="$(uname -m)"
  if [[ "$s" == "Darwin" ]]; then
    if [[ "$(sysctl -in sysctl.proc_translated 2>/dev/null)" == "1" ]]; then rosetta="yes"; fi
    if [[ "$(sysctl -n hw.optional.avx2_0 2>/dev/null)" == "1" ]]; then avx2="yes"; fi
  elif [[ "$s" == "Linux" ]]; then
    if grep -qm1 avx2 "$cpuinfo" 2>/dev/null; then avx2="yes"; fi
    # musl's ldd prints its version and exits 1, which pipefail would turn into "not musl".
    if command -v ldd >/dev/null 2>&1; then
      ldd_out="$(ldd --version 2>&1 || true)"
      if grep -qi musl <<<"$ldd_out"; then musl="yes"; fi
    fi
  fi
  bun_asset_for "$s" "$m" "$avx2" "$musl" "$rosetta"
  return 0
}

# Whether $1 is a path a service file can hold. Sets AP_REASON when it isn't.
# Absolute; no empty, "." or ".." component and no trailing "/"; and only
# A-Za-z0-9 / . _ + - @. With "wide" as $2 (the relay, whose service files
# quote their paths) a space and valid UTF-8 are allowed too. The byte ranges
# are listed under LC_ALL=C so the result doesn't depend on the locale.
ap_safe_path() {
  local p="$1" wide="${2:-}" rest high
  AP_REASON=""
  case "$p" in
    /*) ;;
    *) AP_REASON="its path isn't absolute"; return 1 ;;
  esac
  case "$p" in
    *//*|*/./*|*/../*|*/.|*/..|*/)
      AP_REASON="its path has an empty, . or .. component"; return 1 ;;
  esac
  rest="$(printf '%s#' "$p" | LC_ALL=C tr -d 'A-Za-z0-9/._+@-')"
  if [[ "$wide" == "wide" ]]; then rest="$(printf '%s' "$rest" | LC_ALL=C tr -d ' \200-\377')"; fi
  if [[ "$rest" != "#" ]]; then
    AP_REASON="its path has characters a service file can't hold"; return 1
  fi
  if [[ "$wide" == "wide" ]]; then
    high="$(printf '%s' "$p" | LC_ALL=C tr -cd '\200-\377')"
    if [[ -n "$high" ]]; then
      if ! command -v iconv >/dev/null 2>&1; then
        AP_REASON="its path has non-ASCII characters, and iconv isn't installed to check them"; return 1
      fi
      if ! printf '%s' "$p" | LC_ALL=C iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1; then
        AP_REASON="its path isn't valid UTF-8"; return 1
      fi
      if printf '%s' "$p" | LC_ALL=C grep -q "$(printf '\302[\200-\237]')"; then
        AP_REASON="its path has control characters"; return 1
      fi
    fi
  fi
  return 0
}

# Whether the file or directory $1 (a symlink is judged by its target) belongs
# to you or root and can't be changed by anyone else. The one group-write
# allowance is Darwin's `admin` group (gid 80), which owns Homebrew's bin and
# whose members can already become root. Sets AP_REASON when it refuses.
ap_owner_ok() {
  local mode uid gid
  AP_REASON="it or its directory isn't owned by you or root"
  read -r mode _ uid gid _ <<<"$(ls -ldnL "$1" 2>/dev/null)" || return 1
  # With "ancestor" as $2 a sticky directory (/tmp, mode 1777) is let through when root or
  # you own it: others can add to it but not rename or remove what is yours.
  if [[ "${2:-}" == "ancestor" && "${mode:9:1}" == [tT] && ( "$uid" == "$(id -u)" || "$uid" == "0" ) ]]; then
    AP_REASON=""
    return 0
  fi
  if [[ "${mode:8:1}" == "w" ]]; then
    AP_REASON="it or its directory is writable by everyone"; return 1
  fi
  if [[ "$uid" != "$(id -u)" && "$uid" != "0" ]]; then return 1; fi
  if [[ "${mode:5:1}" == "w" ]]; then
    if [[ "$(uname -s)" != "Darwin" || "$gid" != "80" ]]; then
      AP_REASON="it or its directory is writable by its group"; return 1
    fi
  fi
  AP_REASON=""
  return 0
}

# Removes group and other write from the directory $1 when it exists, is not a
# symbolic link (chmod would follow it) and is owned by the current user; a directory owned by anyone else is left alone, and
# a mode is never widened. Directories AgentPulse itself made under a umask of
# 002 (the default for Fedora and Debian user-private-group accounts) are 775,
# which ap_owner_ok would then refuse.
ap_tighten_dir() {
  local mode uid
  if [[ ! -d "$1" || -L "$1" ]]; then return 0; fi
  read -r mode _ uid _ <<<"$(ls -ldn "$1" 2>/dev/null)" || return 0
  if [[ "$uid" == "$(id -u)" && ( "${mode:5:1}" == "w" || "${mode:8:1}" == "w" ) ]]; then
    chmod go-w "$1" 2>/dev/null || true
  fi
  return 0
}

# Prints a ✗ line and returns 1 for the first directory given that is a symbolic link:
# they are chmod'ed and written into, so they have to be real directories.
ap_refuse_linked_dirs() {
  local d
  for d in "$@"; do
    if [[ -L "$d" ]]; then
      printf '  ✗ %q is a symbolic link; it must be a real directory. Nothing was installed.\n' "$d" >&2
      return 1
    fi
  done
  return 0
}

# Whether the directory $1 and every directory above it up to / may be trusted: $1 itself
# by ap_owner_ok, the ones above it by the same rule except that a sticky directory like /tmp
# passes. Sets AP_REASON.
ap_bun_dir_chain_ok() {
  local d="$1"
  AP_REASON="its symbolic link goes through a directory that is writable by others or isn't owned by you or root"
  if ! ap_owner_ok "$d"; then
    AP_REASON="its symbolic link goes through a directory that is writable by others or isn't owned by you or root"
    return 1
  fi
  while [[ "$d" != "/" ]]; do
    d="$(dirname "$d")"
    if ! ap_owner_ok "$d" ancestor; then
      AP_REASON="its symbolic link goes through a directory that is writable by others or isn't owned by you or root"
      return 1
    fi
  done
  AP_REASON=""
  return 0
}

# Whether the symbolic link $1 leads somewhere that can be trusted: the directory of every
# link in the chain (at most 40) and of the final target, each with everything above it up to
# / (ap_bun_dir_chain_ok). The target file itself is judged by the caller. Sets AP_REASON.
ap_bun_link_ok() {
  local p="$1" hops=0 d t
  while [[ -L "$p" ]]; do
    if [[ "$hops" -ge 40 ]]; then AP_REASON="it is a chain of more than 40 symbolic links"; return 1; fi
    hops=$((hops + 1))
    d="$(cd -P "$(dirname "$p")" 2>/dev/null && pwd -P)" || return 1
    ap_bun_dir_chain_ok "$d" || return 1
    t="$(readlink "$p")" || return 1
    case "$t" in
      /*) p="$t" ;;
      *) p="$d/$t" ;;
    esac
  done
  d="$(cd -P "$(dirname "$p")" 2>/dev/null && pwd -P)" || return 1
  ap_bun_dir_chain_ok "$d" || return 1
  AP_REASON=""
  return 0
}

# The one place the Bun a user already has under BUN_INSTALL (or ~/.bun) is derived.
ap_bun_install_candidate() {
  local base="${BUN_INSTALL:-${HOME%/}/.bun}"
  echo "${base%/}/bin/bun"
  return 0
}

# Whether the Bun at $1 may run in a service: a safe path, an executable file
# (a symlink is followed), owned and unwritable by others, itself and its
# directory as written, for a symbolic link also everything ap_bun_link_ok
# checks, and at least BUN_MIN_VERSION. Sets AP_REASON, prints
# nothing. "wide" as $2 is passed to ap_safe_path.
ap_bun_acceptable() {
  local p="$1" v
  ap_safe_path "$p" "${2:-}" || return 1
  if [[ ! -f "$p" || ! -x "$p" ]]; then AP_REASON="isn't an executable file"; return 1; fi
  ap_owner_ok "$p" || return 1
  ap_owner_ok "$(dirname "$p")" || return 1
  if [[ -L "$p" ]]; then ap_bun_link_ok "$p" || return 1; fi
  v="$("$p" --version </dev/null 2>/dev/null | head -n 1 || true)"
  if ! version_at_least "$v" "$BUN_MIN_VERSION"; then
    AP_REASON="Bun ${v:-of unknown version} is older than $BUN_MIN_VERSION"; return 1
  fi
  return 0
}

# Chooses the Bun to run: the BUN_INSTALL-or-~/.bun one, then the one on PATH,
# then $1/bin/bun; the first that ap_bun_acceptable takes wins (symlinks stay as
# written, so a Homebrew path survives an upgrade). Sets BUN_BIN and BUN_DIR.
# When none qualifies, BUN_BIN is $1/bin/bun and BUN_NEEDS_INSTALL is 1. A
# candidate that exists but is refused is reported on stdout. "wide" as $2.
ap_resolve_bun() {
  local install_dir="$1" wide="${2:-}" seen=" " cand
  BUN_NEEDS_INSTALL=0
  for cand in "$(ap_bun_install_candidate)" "$(command -v bun 2>/dev/null || true)" "$install_dir/bin/bun"; do
    if [[ -z "$cand" ]]; then continue; fi
    case "$seen" in *" $cand "*) continue ;; esac
    seen="$seen$cand "
    if ap_bun_acceptable "$cand" "$wide"; then
      BUN_BIN="$cand"
      BUN_DIR="$(dirname "$cand")"
      return 0
    fi
    if [[ -e "$cand" || -L "$cand" ]]; then
      printf '  ! Not using %q: %s\n' "$cand" "$AP_REASON"
    fi
  done
  BUN_BIN="$install_dir/bin/bun"
  BUN_DIR="$install_dir/bin"
  BUN_NEEDS_INSTALL=1
  return 0
}

# The tools downloading the pinned Bun needs and this machine lacks, as words:
# unzip, and sha256sum when neither it nor shasum is present.
ap_missing_bun_tools() {
  local out=""
  if ! command -v unzip >/dev/null 2>&1; then out="unzip"; fi
  if ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
    out="${out:+$out }sha256sum"
  fi
  echo "$out"
  return 0
}

# Prints a ✗ line for each tool ap_missing_bun_tools names and returns 1; returns 0 when none is missing.
ap_require_bun_tools() {
  local missing t hint
  missing="$(ap_missing_bun_tools)"
  if [[ -z "$missing" ]]; then return 0; fi
  for t in $missing; do
    hint="$(ap_install_hint "$t")"
    if [[ -n "$hint" ]]; then
      echo "  ✗ $t is required to install Bun. Install it with: $hint" >&2
    else
      echo "  ✗ $t is required to install Bun. Install it with your system's package manager." >&2
    fi
  done
  return 1
}

# Before installing Bun at $1: the path must be safe ($2 "wide" as above) and
# the nearest directory that already exists above it must be ours and
# unwritable by others. Prints the reason on stderr when it refuses.
ap_check_bun_target() {
  local p="$1" d
  if ! ap_safe_path "$p" "${2:-}"; then
    printf "  ✗ Can't install Bun at %q: %s. Install Bun 1.3.12 or newer yourself and set BUN_INSTALL to where it is.\n" "$p" "$AP_REASON" >&2
    return 1
  fi
  d="$(dirname "$p")"
  while [[ ! -d "$d" && "$d" != "/" ]]; do d="$(dirname "$d")"; done
  if ap_owner_ok "$d"; then return 0; fi
  printf "  ✗ Can't install Bun at %q: %s. Run chmod go-w on %q if you own it, or install Bun 1.3.12 or newer yourself and set BUN_INSTALL to where it is.\n" "$p" "$AP_REASON" "$d" >&2
  return 1
}

# Downloads the Bun release zip, checks its SHA256, and installs the binary at
# $4. Args: url, sha256, asset, dest_bin, work_dir (made here, mode 700), proto
# (the only scheme curl may use, also for redirects). The binary is staged next
# to its destination and renamed into place. <dir> and <dir>/bin are created at
# 755 whatever the umask; ones that already exist only lose group/other write,
# so a deliberate 700 stays 700. Prints a ✗ line on stderr and returns 1 on failure.
ap_fetch_bun_zip() {
  local url="$1" want="$2" asset="$3" dest="$4" work="$5" proto="$6"
  local got member dest_dir stage d
  ap_require_bun_tools || return 1
  if ! mkdir -p "$work" || ! chmod 700 "$work"; then
    printf "  ✗ couldn't create a temporary directory under %q\n" "$(dirname "$work")" >&2
    return 1
  fi
  rm -rf "${work:?}/x" "${work:?}/bun.zip"
  if ! curl -q --proto "=$proto" --proto-redir "=$proto" -fsSL "$url" -o "$work/bun.zip" </dev/null; then
    echo "  ✗ couldn't download Bun from $url" >&2
    return 1
  fi
  # Hashed here rather than with `-c`: macOS's BSD sha256sum rejects GNU's
  # --quiet, which made a good download look like a mismatch.
  if command -v shasum >/dev/null 2>&1; then
    got="$(shasum -a 256 "$work/bun.zip" | awk '{print $1}')"
  else
    got="$(sha256sum "$work/bun.zip" | awk '{print $1}')"
  fi
  if [[ -z "$want" || "$got" != "$want" ]]; then
    echo "  ✗ the downloaded Bun release's checksum doesn't match the pinned one; not installing it" >&2
    return 1
  fi
  if ! unzip -q "$work/bun.zip" "bun-$asset/bun" -d "$work/x" </dev/null; then
    echo "  ✗ couldn't unzip the downloaded Bun release" >&2
    return 1
  fi
  member="$work/x/bun-$asset/bun"
  if [[ ! -f "$member" || -L "$member" ]]; then
    echo "  ✗ the Bun release didn't contain a regular file at bun-$asset/bun" >&2
    return 1
  fi
  dest_dir="$(dirname "$dest")"
  for d in "$(dirname "$dest_dir")" "$dest_dir"; do
    if [[ -d "$d" ]]; then
      ap_tighten_dir "$d"
    elif ! mkdir -p "$d" || ! chmod 755 "$d"; then
      printf "  ✗ couldn't create the directory %q for Bun\n" "$d" >&2
      return 1
    fi
  done
  if ! stage="$(mktemp "$dest_dir/.bun.XXXXXX")"; then
    printf "  ✗ couldn't create a temporary file in %q\n" "$dest_dir" >&2
    return 1
  fi
  if ! cp "$member" "$stage" || ! chmod 755 "$stage" || ! mv -f "$stage" "$dest"; then
    rm -f "$stage"
    printf "  ✗ couldn't install Bun at %q\n" "$dest" >&2
    return 1
  fi
  return 0
}

# The only place the pinned URL, bun_asset_sha256 and https meet. Tests drive
# ap_fetch_bun_zip with a file:// URL instead, so production needs no override.
# Args: asset, dest_bin, work_dir.
ap_install_pinned_bun() {
  ap_fetch_bun_zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-$1.zip" "$(bun_asset_sha256 "$1")" "$1" "$2" "$3" https || return 1
  return 0
}
# <<< agentpulse-bun

# >>> agentpulse-pkg-hint
# Shared by scripts/setup-relay.sh and scripts/install-local.sh, byte-identical
# in both and in the copies the server serves; change all or none.

# The command that installs the given tools (python3, unzip, sha256sum, git…)
# with this machine's package manager, or nothing when none is found. First
# match wins: on macOS brew; elsewhere apt-get, dnf, yum, zypper, pacman, apk,
# then brew. sudo is dropped for root and never added for brew.
ap_install_hint() {
  local mgr="" m t p pkgs="" sudo=""
  if [[ "$(uname -s)" == "Darwin" ]]; then
    if command -v brew >/dev/null 2>&1; then mgr="brew"; fi
  else
    for m in apt-get dnf yum zypper pacman apk brew; do
      if command -v "$m" >/dev/null 2>&1; then mgr="$m"; break; fi
    done
  fi
  if [[ -z "$mgr" ]]; then return 0; fi
  if [[ "$mgr" != "brew" && "$(id -u)" != "0" ]]; then sudo="sudo "; fi
  for t in "$@"; do
    p="$t"
    case "$t" in
      python3) if [[ "$mgr" == "pacman" || "$mgr" == "brew" ]]; then p="python"; fi ;;
      sha256sum) p="coreutils" ;;
    esac
    pkgs="${pkgs:+$pkgs }$p"
  done
  case "$mgr" in
    apt-get) echo "${sudo}apt-get update && ${sudo}apt-get install -y $pkgs" ;;
    dnf) echo "${sudo}dnf install -y $pkgs" ;;
    yum) echo "${sudo}yum install -y $pkgs" ;;
    zypper) echo "${sudo}zypper install -y $pkgs" ;;
    pacman) echo "${sudo}pacman -S --needed $pkgs" ;;
    apk) echo "${sudo}apk add $pkgs" ;;
    brew) echo "brew install $pkgs" ;;
  esac
  return 0
}
# <<< agentpulse-pkg-hint

# >>> agentpulse-local-prereqs
# What this installer checks before it writes anything: its arguments, its
# paths, the service directory, which Bun it will use and whether it can get
# one, and the tools it needs. Each check prints a ✗ line on stderr and stops
# the run; none of them writes a file.

# Prints the ✗ line for a bad option value and stops.
ap_local_arg_bad() {
  printf '  ✗ %s %s\n' "$1" "$2" >&2
  exit 1
}

# The text of $1 without control characters (C0 and DEL), byte by byte.
ap_local_strip_controls() {
  printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177'
  return 0
}

# Whether $1 is a host to bind: letters, digits, '.', ':', '_' and '-', or an IPv6
# address in brackets.
ap_local_host_ok() {
  local h="$1"
  case "$h" in
    '') return 1 ;;
    \[*\]) h="${h#[}"; h="${h%]}"
      case "$h" in ''|*[!0-9A-Fa-f:.]*) return 1 ;; esac
      return 0 ;;
    *[!A-Za-z0-9.:_-]*) return 1 ;;
  esac
  return 0
}

# Whether path $1 is $2 or inside it ("/" holds everything).
ap_path_within() {
  if [[ "$2" == "/" || "$1" == "$2" || "$1" == "$2"/* ]]; then return 0; fi
  return 1
}

# Why $1 can't be one of the supervisor's trusted roots, printed, with status 1; nothing and 0 if it can. With
# $2 = exists the folder must exist (a new choice); a saved one that is gone is left to the supervisor. The
# supervisor refuses to start with a root that holds ~/.agentpulse (its credential and bridge sockets), so that
# is refused here, as is a root inside it. Both the path as written and its physical form are judged, as the
# supervisor judges them.
ap_trusted_root_problem() {
  local r="$1" need="${2:-}" phys="" state="${AGENTPULSE_DIR%/}" state_phys home_phys cand s
  case "$r" in
    /*) ;;
    *) echo "isn't an absolute path"; return 1 ;;
  esac
  if [[ "$(ap_local_strip_controls "$r")" != "$r" ]]; then
    echo "contains control characters"; return 1
  fi
  if [[ -d "$r" ]]; then
    phys="$(cd "$r" 2>/dev/null && pwd -P)" || phys=""
  elif [[ "$need" == "exists" ]]; then
    echo "isn't a folder that exists"; return 1
  fi
  home_phys="$(cd "${HOME}" 2>/dev/null && pwd -P)" || home_phys="${HOME%/}"
  state_phys="${home_phys%/}/.agentpulse"
  if [[ -d "$state" ]]; then state_phys="$(cd "$state" 2>/dev/null && pwd -P)" || state_phys="$state"; fi
  for cand in "$r" "$phys"; do
    if [[ -z "$cand" ]]; then continue; fi
    while [[ ${#cand} -gt 1 && "$cand" == */ ]]; do cand="${cand%/}"; done
    for s in "$state" "$state_phys"; do
      if ap_path_within "$s" "$cand"; then
        echo "holds ${state}, where the supervisor keeps its credentials; choose a narrower folder, such as ~/Code"
        return 1
      fi
      if ap_path_within "$cand" "$s"; then
        echo "is inside ${state}"
        return 1
      fi
    done
  done
  return 0
}

# $1 with "~" or a leading "~/" expanded and trailing slashes dropped.
ap_trusted_root_tidy() {
  local r="$1"
  case "$r" in
    "~") r="${HOME}" ;;
    "~/"*) r="${HOME%/}/${r#\~/}" ;;
  esac
  while [[ ${#r} -gt 1 && "$r" == */ ]]; do r="${r%/}"; done
  printf '%s' "$r"
  return 0
}

# The lines of $1, empty ones and repeats dropped, each ending in a newline.
ap_unique_lines() {
  local line out=""
  while IFS= read -r line; do
    if [[ -z "$line" ]]; then continue; fi
    case "$out" in
      "$line"$'\n'*|*$'\n'"$line"$'\n'*) continue ;;
    esac
    out="${out}${line}"$'\n'
  done <<<"$1"
  printf '%s' "$out"
  return 0
}

# The host of URL $1, lower-cased: no scheme, user info, port, path or IPv6 brackets.
ap_url_host() {
  local u="${1#*://}"
  u="${u%%[/?#]*}"
  u="${u##*@}"
  case "$u" in
    \[*\]*) u="${u#\[}"; u="${u%%\]*}" ;;
    *) u="${u%%:*}" ;;
  esac
  printf '%s' "$u" | tr 'A-Z' 'a-z'
  return 0
}

# An IPv6 literal $1 written out in full (eight lower-case groups of four digits), so 2001:DB8:0:0:0:0:0:1 and
# 2001:db8::1 compare equal. Anything that isn't a plain IPv6 literal (a name, an IPv4 address, a dotted tail,
# a zone id) is returned as it came.
# The number of colon-separated groups in $1 (0 for an empty string).
ap_colon_count() {
  local IFS=:
  set -- $1
  printf '%s' "$#"
}

ap_ipv6_full() {
  local a="$1" head tail h t missing i joined="" g out=""
  case "$a" in
    *:*) ;;
    *) printf '%s' "$a"; return 0 ;;
  esac
  if [[ ! "$a" =~ ^[0-9A-Fa-f:]+$ ]] || [[ "$a" == *:::* ]]; then printf '%s' "$a"; return 0; fi
  a="$(printf '%s' "$a" | tr 'A-F' 'a-f')"
  if [[ "$a" == *::* ]]; then
    if [[ "${a#*::}" == *::* ]]; then printf '%s' "$1"; return 0; fi
    head="${a%%::*}"; tail="${a#*::}"
    h="$(ap_colon_count "$head")"; t="$(ap_colon_count "$tail")"
    missing=$((8 - h - t))
    if (( missing < 1 )); then printf '%s' "$1"; return 0; fi
    joined="$head"
    for ((i = 0; i < missing; i++)); do joined="${joined:+${joined}:}0"; done
    if [[ -n "$tail" ]]; then joined="${joined:+${joined}:}${tail}"; fi
  else
    joined="$a"
    if [[ "$(ap_colon_count "$joined")" != 8 ]]; then printf '%s' "$1"; return 0; fi
  fi
  local IFS=:
  for g in $joined; do
    if [[ -z "$g" || ${#g} -gt 4 ]]; then printf '%s' "$1"; return 0; fi
    out="${out:+${out}:}$(printf '%04x' "$((16#$g))")"
  done
  printf '%s' "$out"
  return 0
}

# Whether the certificate text $1 (openssl x509 -text) and subject line $2 name host $3: a DNS or IP entry in its
# subject alternative names (one leading "*." label matches one label), else, with none, the common name.
ap_cert_names_host() {
  local text="$1" subject="$2" host="$3" names n rest
  host="$(ap_ipv6_full "$host")"
  names="$(printf '%s\n' "$text" | grep -A1 'Subject Alternative Name' | tr ',' '\n' |
    sed -n -e 's/^[[:space:]]*DNS:\(.*\)$/\1/p' -e 's/^[[:space:]]*IP Address:\(.*\)$/\1/p' |
    sed 's/[[:space:]]*$//' | tr 'A-Z' 'a-z')"
  if [[ -z "$names" ]]; then
    names="$(printf '%s' "$subject" | sed -n 's/.*CN *= *\([^,/]*\).*/\1/p' | sed 's/[[:space:]]*$//' | tr 'A-Z' 'a-z')"
  fi
  while IFS= read -r n; do
    if [[ -z "$n" ]]; then continue; fi
    n="$(ap_ipv6_full "$n")"
    if [[ "$n" == "$host" ]]; then return 0; fi
    if [[ "$n" == '*.'* ]]; then
      rest="${n#\*.}"
      if [[ "$host" == *".${rest}" && "${host%".${rest}"}" != *.* && -n "${host%".${rest}"}" ]]; then return 0; fi
    fi
  done <<<"$names"
  return 1
}

# Whether certificate PEM $1 is signed by its own key (-check_ss_sig; the same on LibreSSL and OpenSSL 3, and not
# fooled by a certificate that merely carries its issuer's name: `verify -CAfile c c` alone trusts any c).
ap_cert_self_signed() {
  local dir file out rc
  dir="$(mktemp -d "${TMPDIR:-/tmp}/agentpulse-cert.XXXXXX")" || return 1
  file="${dir}/c.pem"
  printf '%s\n' "$1" >"$file"
  out="$(openssl verify -check_ss_sig -CAfile "$file" "$file" 2>&1)"; rc=$?
  rm -rf "$dir"
  [[ $rc -eq 0 && "$out" == *": OK"* ]]
}

# Reads the --ca-cert file ONCE and settles what will be installed: CA_CERT_PEM is the lone certificate block of
# that read (nothing else in the file is kept, and the path is never opened again), CA_CERT_REPORT what the
# person is told they are trusting. A file with a private key, with no certificate or with more than one is
# refused. With openssl the certificate must parse and must name the server's host (a self-signed server
# certificate does; a corporate root doesn't, and is refused unless --ca-cert-any-name says it is meant).
ap_local_check_ca_cert() {
  local raw out text subject issuer fp dates ca="" url host
  if [[ ! -f "${CA_CERT_GIVEN}" || ! -r "${CA_CERT_GIVEN}" ]]; then
    ap_local_arg_bad --ca-cert "$(printf '%q' "${CA_CERT_GIVEN}") isn't a file this user can read"
  fi
  raw="$(head -c 65537 -- "${CA_CERT_GIVEN}" 2>/dev/null | tr -d '\r')" ||
    ap_local_arg_bad --ca-cert "$(printf '%q' "${CA_CERT_GIVEN}") couldn't be read"
  if [[ "$(printf '%s' "$raw" | wc -c | tr -d ' ')" -gt 65536 ]]; then
    ap_local_arg_bad --ca-cert "is larger than a certificate file should be (64 KiB)"
  fi
  if printf '%s' "$raw" | grep -q -- 'PRIVATE KEY'; then
    ap_local_arg_bad --ca-cert "holds a private key; give only the server's certificate"
  fi
  out="$(printf '%s\n' "$raw" | awk '
    /^-----BEGIN CERTIFICATE-----[ \t]*$/ { if (inb) bad = 1; inb = 1; n++; block = "-----BEGIN CERTIFICATE-----\n"; next }
    /^-----END CERTIFICATE-----[ \t]*$/ { if (!inb) bad = 1; else { block = block "-----END CERTIFICATE-----\n"; out = out block; inb = 0 }; next }
    inb { line = $0; sub(/[ \t]+$/, "", line); if (line !~ /^[A-Za-z0-9+\/=]+$/) bad = 1; block = block line "\n"; next }
    END {
      if (bad || inb) print "ERR:malformed"
      else if (n != 1) print "ERR:count:" n + 0
      else printf "%s", out
    }')"
  case "$out" in
    ERR:count:0) ap_local_arg_bad --ca-cert "must be a PEM certificate (a file with -----BEGIN CERTIFICATE-----)" ;;
    ERR:count:*) ap_local_arg_bad --ca-cert "holds ${out#ERR:count:} certificates; give exactly one, the server's own" ;;
    ERR:*) ap_local_arg_bad --ca-cert "isn't a well-formed PEM certificate" ;;
  esac
  CA_CERT_PEM="$out"
  url="${PUBLIC_URL}"
  if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then url="${SERVER_URL}"; fi
  host="$(ap_url_host "$url")"
  if ! command -v openssl >/dev/null 2>&1; then
    if [[ "${CA_CERT_ANY_NAME}" != "true" ]]; then
      ap_local_arg_bad --ca-cert "needs openssl to inspect the certificate (to show what is trusted and to check it is this server's own), and openssl isn't installed here. Install it, or add --ca-cert-any-name if you have checked the certificate yourself"
    fi
    CA_CERT_REPORT="  ! openssl isn't installed here, so this certificate wasn't inspected (--ca-cert-any-name)"
    return 0
  fi
  if ! text="$(printf '%s' "$CA_CERT_PEM" | openssl x509 -noout -text 2>/dev/null)"; then
    ap_local_arg_bad --ca-cert "isn't a certificate openssl can read"
  fi
  subject="$(printf '%s' "$CA_CERT_PEM" | openssl x509 -noout -subject 2>/dev/null)"
  issuer="$(printf '%s' "$CA_CERT_PEM" | openssl x509 -noout -issuer 2>/dev/null)"
  fp="$(printf '%s' "$CA_CERT_PEM" | openssl x509 -noout -fingerprint -sha256 2>/dev/null)"
  dates="$(printf '%s' "$CA_CERT_PEM" | openssl x509 -noout -dates 2>/dev/null | tr '\n' ' ')"
  if printf '%s\n' "$text" | grep -q 'CA:TRUE'; then ca=" (it is marked as a certificate authority)"; fi
  CA_CERT_REPORT="  Trusting this certificate for the supervisor${ca}:"$'\n'"    ${subject}"$'\n'"    ${issuer}"$'\n'"    ${fp}"$'\n'"    ${dates}"
  if [[ "${CA_CERT_ANY_NAME}" == "true" ]]; then return 0; fi
  # A certificate that is not self-signed (issued by another CA) is a bigger thing to trust than "this server".
  # The names match AND the certificate's own key signed it: a CA can issue a leaf with its own name.
  if [[ "${subject#subject=}" != "${issuer#issuer=}" ]] || ! ap_cert_self_signed "$CA_CERT_PEM"; then
    ap_local_arg_bad --ca-cert "isn't self-signed (it was issued by another authority): trusting it trusts what that authority vouches for, not just this server. Give the server's own self-signed certificate, or add --ca-cert-any-name if you mean to trust it"
  fi
  case "$url" in
    https://*) ;;
    *) return 0 ;;
  esac
  if [[ -n "$host" ]] && ! ap_cert_names_host "$text" "$subject" "$host"; then
    ap_local_arg_bad --ca-cert "doesn't name ${host}: trusting it would trust everything it signs, not just this server. Give the server's own certificate, or add --ca-cert-any-name if you mean to trust it"
  fi
  return 0
}

ap_local_validate_args() {
  local digits repo_reason repo_name repo_path repo_ssh repo_scp repo_port
  case "$PORT" in
    ''|*[!0-9]*) ap_local_arg_bad --port "must be a number from 1 to 65535" ;;
  esac
  digits=${#PORT}
  if [[ "$digits" -gt 5 ]] || (( 10#$PORT < 1 || 10#$PORT > 65535 )); then
    ap_local_arg_bad --port "must be a number from 1 to 65535"
  fi
  case "$DISABLE_AUTH" in
    true|false) ;;
    *) ap_local_arg_bad --disable-auth "must be true or false" ;;
  esac
  case "$API_KEY" in
    *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-]*)
      ap_local_arg_bad --api-key "can only contain letters, digits, '.', '_' and '-'" ;;
  esac
  ap_local_host_ok "$HOST" || ap_local_arg_bad --host "can only contain letters, digits, '.', ':', '_' and '-', or an IPv6 address in [brackets]"
  if [[ "${INSTALL_TRACK}" == "ref" ]]; then
    case "$REPO_REF" in
      -*|*..*|''|*[!A-Za-z0-9._/-]*)
        ap_local_arg_bad --ref "can only contain letters, digits, '.', '_', '/' and '-', can't start with '-' and can't contain '..'" ;;
    esac
  fi
  if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
    if [[ "${SKIP_SUPERVISOR_GIVEN}" == "true" ]]; then
      ap_local_arg_bad --supervisor-only "can't be combined with --skip-supervisor"
    fi
    if [[ -z "${SERVER_URL}" ]]; then
      ap_local_arg_bad --supervisor-only "needs --server-url, the server this host reports to"
    fi
    if grep -Eq '"components"[^]]*"server"' "${AGENTPULSE_DIR}/install.json" 2>/dev/null; then
      ap_local_arg_bad --supervisor-only "isn't for a machine that already runs the AgentPulse server (${AGENTPULSE_DIR}/install.json lists it); that would be a second install. Update it with: ~/.agentpulse/bin/agentpulse update"
    fi
    if [[ "$(id -u)" == "0" ]]; then
      ap_local_arg_bad --supervisor-only "isn't run as root: the supervisor runs agents as you, so install it as your own user"
    fi
  elif [[ -n "${SERVER_URL}" ]]; then
    ap_local_arg_bad --server-url "is only used with --supervisor-only"
  fi
  if [[ -n "${SERVER_URL}" ]]; then
    case "${SERVER_URL}" in
      http://*|https://*) ;;
      *) ap_local_arg_bad --server-url "must be an http:// or https:// URL without spaces, quotes, $, ; or <>" ;;
    esac
    AP_AUTH="${SERVER_URL#*://}"
    AP_AUTH="${AP_AUTH%%[/?#]*}"
    if [[ "${AP_AUTH}" == *@* ]] || [[ -n "$(printf '%s' "$SERVER_URL" | LC_ALL=C tr -d 'A-Za-z0-9._~:/?#\133\135@!&()*+,=%-')" ]]; then
      ap_local_arg_bad --server-url "must be an http:// or https:// URL without a user name, spaces, quotes, $, ; or <>"
    fi
  fi
  # https://, ssh://[user@]host[:port]/path, user@host:path, or a local absolute path. A first
  # character other than a letter or digit, and every transport:: form, is refused by the patterns.
  repo_reason="must be an https:// URL (without spaces, quotes, $, ; or <>), an ssh:// URL, a user@host:path address or an absolute path of letters, digits and / . _ + - @"
  repo_name='[A-Za-z0-9][A-Za-z0-9._-]*'
  repo_path='[A-Za-z0-9._/~-]'
  repo_ssh="^ssh://(${repo_name}@)?${repo_name}(:[0-9]{1,5})?/${repo_path}+\$"
  repo_scp="^${repo_name}@${repo_name}:[A-Za-z0-9._/~]${repo_path}*\$"
  case "$REPO_URL" in
    https://*)
      # A token in the URL would be kept in .git/config (readable by others) and show in git's command line.
      AP_AUTH="${REPO_URL#https://}"
      AP_AUTH="${AP_AUTH%%[/?#]*}"
      if [[ "${AP_AUTH}" == *@* ]]; then
        ap_local_arg_bad --repo "can't contain a user name or token; use a git credential helper"
      fi
      # The same URL characters as --public-url (no quote, $ or ;); \133 and \135 are [ and ].
      # (A newline would vanish from the remainder below, as command substitution drops it.)
      if [[ "$(ap_local_strip_controls "$REPO_URL")" != "$REPO_URL" ]] || [[ -n "$(printf '%s' "$REPO_URL" | LC_ALL=C tr -d 'A-Za-z0-9._~:/?#\133\135@!&()*+,=%-')" ]]; then
        ap_local_arg_bad --repo "$repo_reason"
      fi ;;
    ssh://*)
      [[ "$REPO_URL" =~ $repo_ssh ]] || ap_local_arg_bad --repo "$repo_reason"
      repo_port="${BASH_REMATCH[2]#:}"
      if [[ -n "$repo_port" ]] && (( 10#$repo_port < 1 || 10#$repo_port > 65535 )); then
        ap_local_arg_bad --repo "$repo_reason"
      fi ;;
    /*)
      ap_safe_path "$REPO_URL" || ap_local_arg_bad --repo "$repo_reason" ;;
    *)
      [[ "$REPO_URL" =~ $repo_scp ]] || ap_local_arg_bad --repo "$repo_reason" ;;
  esac
  if [[ "$(ap_local_strip_controls "$PUBLIC_URL")" != "$PUBLIC_URL" ]]; then
    ap_local_arg_bad --public-url "can't contain control characters"
  fi
  if [[ -n "$PUBLIC_URL" ]]; then
    case "$PUBLIC_URL" in
      http://*|https://*) ;;
      *) ap_local_arg_bad --public-url "must be an http:// or https:// URL without spaces, quotes, $, ; or <>" ;;
    esac
    # \133 and \135 are [ and ]; written as escapes so tr reads no range or class. A quote starts
    # a quoted value in systemd's EnvironmentFile, and Bun expands $ in a .env value, so neither
    # (nor ;, out of caution) is allowed.
    if [[ -n "$(printf '%s' "$PUBLIC_URL" | LC_ALL=C tr -d 'A-Za-z0-9._~:/?#\133\135@!&()*+,=%-')" ]]; then
      ap_local_arg_bad --public-url "must be an http:// or https:// URL without spaces, quotes, $, ; or <>"
    fi
  fi
  if [[ -n "${TRUSTED_ROOTS_GIVEN}" || -n "${CA_CERT_GIVEN}" ]] && [[ "${AUTO_SUPERVISOR}" != "true" ]]; then
    if [[ -n "${TRUSTED_ROOTS_GIVEN}" ]]; then
      ap_local_arg_bad --trusted-root "is only used when the supervisor is installed (it can't be combined with --skip-supervisor)"
    fi
    ap_local_arg_bad --ca-cert "is only used when the supervisor is installed (it can't be combined with --skip-supervisor)"
  fi
  # Whether the supervisor is going to be installed at all (a full install with auth on and no --api-key skips
  # it): if not, --trusted-root and --ca-cert are not checked, only reported later as ignored.
  local supervisor_wanted="false"
  if [[ "${SUPERVISOR_ONLY}" == "true" || "${DISABLE_AUTH}" == "true" || -n "${API_KEY}" ]]; then
    supervisor_wanted="true"
  fi
  if [[ -n "${TRUSTED_ROOTS_GIVEN}" && "${supervisor_wanted}" == "true" ]]; then
    local root tidy problem roots=""
    while IFS= read -r root; do
      if [[ -z "$root" ]]; then continue; fi
      tidy="$(ap_trusted_root_tidy "$root")"
      if ! problem="$(ap_trusted_root_problem "$tidy" exists)"; then
        ap_local_arg_bad --trusted-root "$(printf '%q' "$root") can't be used: it ${problem}"
      fi
      roots="${roots}${tidy}"$'\n'
    done <<<"${TRUSTED_ROOTS_GIVEN}"
    TRUSTED_ROOTS_GIVEN="$(ap_unique_lines "$roots")"
  fi
  if [[ -n "${CA_CERT_GIVEN}" && "${supervisor_wanted}" == "true" ]]; then
    ap_local_check_ca_cert
  elif [[ -n "${CA_CERT_GIVEN}" ]]; then
    :
  elif [[ "${CA_CERT_ANY_NAME}" == "true" ]]; then
    ap_local_arg_bad --ca-cert-any-name "only means something together with --ca-cert"
  fi
  return 0
}

# Prints the ✗ line for path $2 (named $1 in the message) and returns 1 unless
# it is a path the unit files and .env.local can hold.
ap_local_path_ok() {
  local what="$1" p="$2" reason
  if [[ -z "$p" ]]; then
    reason="it's empty"
  elif ! ap_safe_path "$p"; then
    reason="it ${AP_REASON#its path }"
  else
    return 0
  fi
  printf "  ✗ %s %q can't be used: %s. Use an absolute path of letters, digits and / . _ + - @.\n" "$what" "$p" "$reason" >&2
  return 1
}

# One trailing "/" is dropped, then --dir, --data-dir and the log directory are
# checked, in that order.
ap_local_check_paths() {
  if [[ ${#INSTALL_DIR} -gt 1 && "$INSTALL_DIR" == */ ]]; then INSTALL_DIR="${INSTALL_DIR%/}"; fi
  if [[ ${#DATA_DIR} -gt 1 && "$DATA_DIR" == */ ]]; then DATA_DIR="${DATA_DIR%/}"; fi
  if [[ ${#LOG_DIR} -gt 1 && "$LOG_DIR" == */ ]]; then LOG_DIR="${LOG_DIR%/}"; fi
  ap_local_path_ok "--dir" "$INSTALL_DIR" || return 1
  ap_local_path_ok "--data-dir" "$DATA_DIR" || return 1
  ap_local_path_ok "the log directory" "$LOG_DIR" || return 1
  ap_local_dir_holds "$INSTALL_DIR" "$HOME" "your home directory" || return 1
  ap_local_dir_holds "$INSTALL_DIR" "$AGENTPULSE_DIR" "the AgentPulse directory" || return 1
  ap_local_dir_holds "$INSTALL_DIR" "$DATA_DIR" "--data-dir" || return 1
  ap_local_dir_holds "$INSTALL_DIR" "$LOG_DIR" "the log directory" || return 1
  return 0
}

# Refuses, with the would-hold line, a --dir ($1) that is, or contains, the path $2
# (named $3): the installer deletes --dir when it isn't a git checkout. Compared by
# name and with every symbolic link resolved.
ap_local_dir_holds() {
  local dir="$1" other="$2" what="$3" dirp otherp
  dirp="$(ap_local_physical "$dir")"
  otherp="$(ap_local_physical "$other")"
  case "$other/" in "$dir/"*) ;; *)
    case "$otherp/" in "$dirp/"*) ;; *) return 0 ;; esac ;;
  esac
  printf "  ✗ --dir %q would hold or replace %s %q, and the installer deletes --dir when it isn't a git checkout. Choose another --dir.\n" "$dir" "$what" "$other" >&2
  return 1
}

# Resolves --service auto, refuses a mode this installer doesn't have, and
# refuses a service directory that is itself a symbolic link.
ap_local_preflight_services() {
  local unit_dir="" files="" f
  if [[ "${SERVICE_MODE}" == "auto" ]]; then
    if [[ "$(uname)" == "Darwin" ]]; then
      SERVICE_MODE="launchd"
    elif need_cmd systemctl; then
      SERVICE_MODE="systemd"
    else
      SERVICE_MODE="none"
    fi
  fi
  case "${SERVICE_MODE}" in
    systemd) unit_dir="${HOME}/.config/systemd/user" ;;
    launchd) unit_dir="${HOME}/Library/LaunchAgents" ;;
    none) ;;
    *)
      echo "Error: unsupported --service mode '${SERVICE_MODE}'" >&2
      return 1
      ;;
  esac
  if [[ -n "$unit_dir" && -L "$unit_dir" ]]; then
    printf "  ✗ %q is a symbolic link; the installer won't write service files through it. Nothing was installed.\n" "$unit_dir" >&2
    return 1
  fi
  # The service files themselves, too: finding that out at the write would be after the clone and build.
  if [[ "${SUPERVISOR_ONLY}" != "true" ]]; then
    case "${SERVICE_MODE}" in
      systemd) files="${unit_dir}/${SERVICE_NAME}.service" ;;
      launchd) files="${unit_dir}/dev.agentpulse.local.plist" ;;
    esac
  fi
  if [[ "${AUTO_SUPERVISOR}" == "true" ]]; then
    case "${SERVICE_MODE}" in
      systemd) files="${files} ${unit_dir}/${SERVICE_NAME}-supervisor.service" ;;
      launchd) files="${files} ${unit_dir}/dev.agentpulse.supervisor.plist" ;;
    esac
  fi
  for f in $files; do
    if [[ -L "$f" ]]; then
      printf "  ✗ %q is a symbolic link; the installer won't write service files through it. Nothing was installed.\n" "$f" >&2
      return 1
    fi
  done
  return 0
}

# The installer replaces --dir with a fresh clone when it isn't a git checkout. Refuse
# (before anything is written) unless there is nothing there to lose: it doesn't exist,
# is an empty directory, or is an older copy of AgentPulse itself (its top-level
# package.json is named agentpulse).
ap_local_check_install_dir() {
  local d="${INSTALL_DIR}" bad
  if [[ ! -e "$d" && ! -L "$d" ]]; then return 0; fi
  # A git checkout (a link to one included) is updated in place, never deleted. git runs
  # in it with your hooks and config, so it and its .git (a directory or a gitfile) must be yours.
  if [[ -d "$d/.git" || -f "$d/.git" ]]; then
    if ap_local_owned_by_me "$d" "$d/.git"; then
      if [[ "${INSTALL_DIR_GIVEN}" == "true" ]]; then return 0; fi
      # The default checkout is one this installer cloned: a plain .git directory with no
      # links in it, which could point git at metadata somewhere else, and files that are yours.
      if bad="$(ap_local_git_link "$d")"; then
        printf "  ✗ %q isn't a plain git checkout (%q is a symbolic link or a git file); the installer won't run git in it. Move it or choose another --dir.\n" "$d" "$bad" >&2
        return 1
      fi
      if ap_local_tree_owned_by_me "$d"; then return 0; fi
    fi
    printf "  ✗ %q is owned by another user; the installer won't run git in it. Move it or choose another --dir.\n" "$d" >&2
    return 1
  fi
  if [[ -d "$d" && ! -L "$d" ]]; then
    if [[ -z "$(ls -A "$d" 2>/dev/null)" ]]; then return 0; fi
    if ap_local_is_agentpulse_package "$d/package.json"; then return 0; fi
  fi
  printf "  ✗ --dir %q already exists and isn't an AgentPulse checkout; the installer won't delete it. Move it or choose another --dir.\n" "$d" >&2
  return 1
}

# Prints the first thing that makes the checkout $1 not a plain clone, and returns 0: its .git
# is a symbolic link or a file (a gitfile), or anything under .git is a symbolic link. A scan
# that can't finish counts as a find. Returns 1 when there is none.
ap_local_git_link() {
  local g="$1/.git" found
  if [[ -L "$g" || -f "$g" ]]; then echo "$g"; return 0; fi
  found="$(find "$g" -type l -print -quit 2>/dev/null)" || { echo "$g"; return 0; }
  if [[ -n "$found" ]]; then echo "$found"; return 0; fi
  return 1
}

# Whether nothing under the directory $1 (links are not followed) belongs to another user.
# A tree that can't be read through counts as not owned.
ap_local_tree_owned_by_me() {
  local other
  other="$(find "$1" ! -uid "$(id -u)" -print -quit 2>/dev/null)" || return 1
  [[ -z "$other" ]]
}

# Removes group and other write from everything in the checkout $1 (a directory, not a link),
# without following links: find lists only what is not a link, and chmod gets those paths.
ap_local_secure_checkout() {
  if [[ -L "$1" ]]; then return 0; fi
  find "$1" ! -type l \( -perm -g=w -o -perm -o=w \) -exec chmod go-w {} + 2>/dev/null || true
  return 0
}

# Whether every path given exists and is owned by the current user (a link is judged by what
# it points to for a directory, and by itself for .git).
ap_local_owned_by_me() {
  local p uid
  for p in "$@"; do
    read -r _ _ uid _ <<<"$(ls -ldn "$p" 2>/dev/null)" || return 1
    if [[ "${p##*/}" != ".git" ]]; then
      read -r _ _ uid _ <<<"$(ls -ldnL "$p" 2>/dev/null)" || return 1
    fi
    if [[ "$uid" != "$(id -u)" ]]; then return 1; fi
  done
  return 0
}

# Whether the file $1 is a regular file (not a link) whose top-level "name" is
# agentpulse. With python3 the JSON is parsed. Without it, a line is accepted only
# if it is a key at the indentation of the file's first key inside a leading "{"
# line, so a nested "name" doesn't count; anything it can't decide is a no.
ap_local_is_agentpulse_package() {
  local f="$1"
  if [[ ! -f "$f" || -L "$f" ]]; then return 1; fi
  if need_cmd python3; then
    if python3 -I -c 'import json, sys
d = json.load(open(sys.argv[1]))
sys.exit(0 if isinstance(d, dict) and d.get("name") == "agentpulse" else 1)' "$f" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if awk '
    NR == 1 { if ($0 !~ /^[ \t]*\{[ \t]*$/) exit 1; next }
    NR == 2 { match($0, /^[ \t]*/); ind = substr($0, 1, RLENGTH); if (RLENGTH == 0) exit 1 }
    ($0 ~ ("^" ind "\"name\"[ \t]*:[ \t]*\"agentpulse\"[ \t]*,?[ \t]*$")) { found = 1 }
    END { exit found ? 0 : 1 }
  ' "$f" 2>/dev/null; then
    return 0
  fi
  return 1
}

# Chooses BUN_BIN, BUN_DIR and BUN_NEEDS_INSTALL. With BUN_INSTALL set to anything
# but the default Bun directory, its bin/bun is the only candidate: one that is there and unusable stops the run, and one that
# isn't there is installed. Otherwise ap_resolve_bun looks at the default Bun
# directory, PATH and the private copy in the AgentPulse directory.
ap_local_choose_bun() {
  local cand base="${BUN_INSTALL:-}"
  while [[ "$base" == */ && "$base" != "/" ]]; do base="${base%/}"; done
  # bun.sh's own installer writes the default Bun directory into shell profiles as
  # BUN_INSTALL, so that value says nothing about intent: it is treated as if BUN_INSTALL were unset.
  if [[ "$base" == "${HOME%/}/.bun" ]]; then
    unset BUN_INSTALL
  fi
  if [[ -n "${BUN_INSTALL:-}" ]]; then
    cand="$(ap_bun_install_candidate)"
    BUN_BIN="$cand"
    BUN_DIR="$(dirname "$cand")"
    BUN_NEEDS_INSTALL=1
    if [[ -e "$cand" || -L "$cand" ]]; then
      if ap_bun_acceptable "$cand"; then
        BUN_NEEDS_INSTALL=0
        return 0
      fi
      printf "  ✗ BUN_INSTALL points at a Bun this installer can't use: %q (%s). Fix it or unset BUN_INSTALL.\n" "$cand" "$AP_REASON" >&2
      return 1
    fi
    return 0
  fi
  ap_resolve_bun "${AGENTPULSE_DIR}/bun"
  return 0
}

# Follows the symbolic links at $1 with plain readlink (no -f, which macOS lacks),
# at most 40 hops, and prints the last path.
ap_link_target() {
  local p="$1" hops=0 t
  while [[ -L "$p" && "$hops" -lt 40 ]]; do
    t="$(readlink "$p")"
    case "$t" in
      /*) p="$t" ;;
      *) p="$(dirname "$p")/$t" ;;
    esac
    hops=$((hops + 1))
  done
  echo "$p"
  return 0
}

# $1 with every symbolic link in its existing part resolved: the nearest directory
# that exists, through cd -P / pwd -P, plus the components that don't exist yet.
ap_local_physical() {
  local d="$1" rest="" real
  while [[ ! -d "$d" && "$d" != "/" && "$d" != "." ]]; do
    rest="/$(basename "$d")$rest"
    d="$(dirname "$d")"
  done
  if real="$(cd -P "$d" 2>/dev/null && pwd -P)"; then
    d="$real"
  fi
  echo "${d%/}$rest"
  return 0
}

# Refuses, with the overlap line, when the directory of the Bun $1 (shown as $2)
# sits in or under $4 ($3 names it) or under its physical form $5.
ap_local_overlap_one() {
  local dir="$1" shown="$2" what="$3" root="$4" rootp="$5"
  case "$dir/" in
    "$root/"*|"$rootp/"*)
      printf "  ✗ Bun would live at %q, inside %s %q, which this installer may delete. Choose another --dir or set BUN_INSTALL.\n" "$shown" "$what" "$root" >&2
      return 1
      ;;
  esac
  return 0
}

# The Bun must not live inside --dir or --data-dir: the install deletes and
# re-creates --dir. Compared by name, and by where BUN_BIN really is: its
# directory with every symbolic link resolved, after following a link at
# BUN_BIN itself.
ap_local_check_overlap() {
  local bun_dir target target_dir what root rootp
  bun_dir="$(dirname "$BUN_BIN")"
  target="$(ap_link_target "$BUN_BIN")"
  target_dir="$(ap_local_physical "$(dirname "$target")")"
  for what in --dir --data-dir; do
    if [[ "$what" == "--dir" ]]; then root="$INSTALL_DIR"; else root="$DATA_DIR"; fi
    rootp="$(ap_local_physical "$root")"
    ap_local_overlap_one "$bun_dir" "$BUN_BIN" "$what" "$root" "$rootp" || return 1
    ap_local_overlap_one "$target_dir" "$target" "$what" "$root" "$rootp" || return 1
  done
  return 0
}

# Everything this run needs that the machine may lack, named together: curl and
# git; python3 when the supervisor or the hooks will be configured with a key;
# and, when Bun has to be downloaded, a pinned release for this platform, unzip
# and a checksum tool. Prints one Missing block and returns 1 if any is absent.
ap_local_check_prereqs() {
  local missing="" hint t
  if ! need_cmd curl; then missing="curl"; fi
  if ! need_cmd git; then missing="${missing:+$missing }git"; fi
  if [[ "${AUTO_SUPERVISOR}" == "true" || "${AUTO_HOOKS}" == "true" ]] \
    && [[ "${DISABLE_AUTH}" == "true" || -n "${API_KEY}" ]] \
    && ! need_cmd python3; then
    missing="${missing:+$missing }python3"
  fi
  if [[ "${BUN_NEEDS_INSTALL}" == 1 ]]; then
    AP_BUN_ASSET="$(ap_bun_asset)"
    if [[ -z "$AP_BUN_ASSET" ]]; then
      echo "  ✗ There's no pinned Bun ${BUN_VERSION} release for $(uname -s)/$(uname -m). Install Bun ${BUN_MIN_VERSION} or newer and run this installer again, or set BUN_INSTALL to where it is." >&2
      return 1
    fi
    t="$(ap_missing_bun_tools)"
    if [[ -n "$t" ]]; then missing="${missing:+$missing }$t"; fi
  fi
  if [[ -z "$missing" ]]; then return 0; fi
  # shellcheck disable=SC2086 # tool names, split on purpose
  hint="$(ap_install_hint $missing)"
  {
    echo "  ✗ Missing: $missing"
    if [[ -n "$hint" ]]; then
      echo "    Install with: $hint"
    else
      echo "    Install them with your system's package manager."
    fi
    case " $missing " in
      *" python3 "*) echo "    (python3 is used by the local supervisor and the agent hooks; --skip-supervisor --skip-hooks installs without it.)" ;;
    esac
    echo "    Then run this installer again. Nothing was installed."
  } >&2
  return 1
}

# mkdir -p with the caller's umask plus 022, so directories made on the way (a
# --dir under a path that doesn't exist yet) are never group- or world-writable,
# and a stricter umask than that is kept.
ap_local_mkdir_p() {
  local m
  m="$(umask)"
  ( umask "$(printf '%04o' $((8#$m | 8#022)))" && mkdir -p "$@" ) || return 1
  return 0
}

# Runs the command "$@" with the caller's umask plus 022, so what git and bun write
# into the checkout is never group- or world-writable (Fedora's default is 002).
ap_local_with_umask() {
  local m
  m="$(umask)"
  ( umask "$(printf '%04o' $((8#$m | 8#022)))" && "$@" )
}

# Creates the directory $1 at mode 700 (its parent as usual). A directory that
# already exists is re-moded to 700 when it is AgentPulse's own default ($2 is
# "default") and left alone when the user chose it ($2 "given"), with a note if
# other users can read it.
ap_local_private_dir() {
  local mode
  if [[ -d "$1" ]]; then
    if [[ "$2" == "default" ]]; then
      if [[ -O "$1" ]]; then chmod 700 "$1" 2>/dev/null || true; fi
      return 0
    fi
    read -r mode _ <<<"$(ls -ldn "$1" 2>/dev/null)" || return 0
    if [[ "${mode:4:6}" != "------" ]]; then
      printf "  ! %q can be read by other users; run chmod 700 %q to keep AgentPulse's data private.\n" "$1" "$1"
    fi
    return 0
  fi
  ap_local_mkdir_p "$(dirname "$1")"
  ( umask 077 && mkdir "$1" )
  return 0
}

# The lines of .env.local. This is the one place the file's content and the names it may
# hold are defined: ap_local_env_run exports only the names printed here.
ap_local_env_content() {
  cat <<EOF
PORT=${PORT}
HOST=${HOST}
PUBLIC_URL=${PUBLIC_URL}
DISABLE_AUTH=${DISABLE_AUTH}
AGENTPULSE_INITIAL_API_KEY=${API_KEY}
DATA_DIR=${DATA_DIR}
SQLITE_PATH=${DATA_DIR}/agentpulse.db
NODE_ENV=production
EOF
  return 0
}

# Runs the command "$@" in place of this (background) shell with the NAME=value lines of
# the file $1 exported, but only the names ap_local_env_content writes (so a PATH= or
# BASH_ENV= line added to the file later changes nothing). Each line stays one word (no
# splitting, no globbing), and the values are never on a command line. Any other line is
# skipped, by number and without its text, which may be a key. Only called in the background, where exec
# keeps $! the pid of the command itself.
ap_local_env_run() {
  local file="$1" line name n=0 allowed
  allowed=" $(ap_local_env_content | sed 's/=.*//' | tr '\n' ' ')"
  shift
  while IFS= read -r line || [[ -n "$line" ]]; do
    n=$((n + 1))
    if [[ -z "$line" ]]; then continue; fi
    name="${line%%=*}"
    if [[ "$line" != *=* ]] || [[ "$allowed" != *" $name "* ]]; then
      echo "  ! Skipping line $n of $file: it isn't one of the settings the installer writes" >&2
      continue
    fi
    export "$line"
  done < "$file"
  exec "$@"
}

# ap_local_env_run for the supervisor: the saved server certificate (--ca-cert) is exported here only. Always
# called as a background job, so it runs in a subshell of its own and the setting never reaches the installer's
# later steps (hooks, the server's own start) or any other child.
ap_local_supervisor_run() {
  if [[ -n "${SUPERVISOR_CA_CERT:-}" ]]; then export NODE_EXTRA_CA_CERTS="${SUPERVISOR_CA_CERT}"; fi
  ap_local_env_run "$@"
}

# Escapes the five XML characters in $1, & first.
ap_xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
  return 0
}
# <<< agentpulse-local-prereqs
# >>> agentpulse-shim
# The ~/.agentpulse/bin/agentpulse shim: one POSIX sh file that runs AgentPulse's own commands with the
# Bun the installer chose, so the command works from any shell without Bun on PATH. scripts/lib/shim.sh
# is the source; install-local.sh carries a byte-identical copy (scripts/shim.test.ts checks it), since
# the installer is a single file that arrives through `curl | bash`.

# $1 as a single-quoted sh word. A newline is refused (a path never holds one).
ap_sh_quote() {
  case "$1" in
    *"
"*) return 1 ;;
  esac
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
  return 0
}

# The text of the shim for the Bun $1 and the checkout $2 (both absolute), ending in one newline.
ap_render_shim() {
  local bun_q dir_q
  bun_q="$(ap_sh_quote "$1")" || return 1
  dir_q="$(ap_sh_quote "$2")" || return 1
  cat <<SHIM
#!/bin/sh
# Written by the AgentPulse installer and rewritten by it; edits here are lost.
if [ "\$(id -u)" = 0 ]; then
  echo "Don't run agentpulse as root." >&2
  exit 1
fi
if [ -z "\${HOME-}" ]; then
  echo "agentpulse: HOME is not set." >&2
  exit 1
fi
BUN_BIN=${bun_q}
INSTALL_DIR=${dir_q}
# A server certificate saved by the installer's --ca-cert, for a server with a self-signed one.
if [ -z "\${NODE_EXTRA_CA_CERTS-}" ] && [ -f "\$HOME/.agentpulse/server-ca.pem" ]; then
  NODE_EXTRA_CA_CERTS="\$HOME/.agentpulse/server-ca.pem"
  export NODE_EXTRA_CA_CERTS
fi
if [ "\${1-}" = update ]; then
  bundle="\$HOME/.agentpulse/updater/current/updater.js"
  if [ ! -f "\$bundle" ]; then
    echo "updates arrive with 0.12.0"
    exit 2
  fi
  cd "\$HOME/.agentpulse" || exit 1
  AGENTPULSE_UPDATER_REAL_SERVICES=1
  export AGENTPULSE_UPDATER_REAL_SERVICES
  exec "\$BUN_BIN" "\$bundle" "\$@"
fi
unset AGENTPULSE_UPDATER_REAL_SERVICES
exec "\$BUN_BIN" "\$INSTALL_DIR/bin/cli.ts" "\$@"
SHIM
  return 0
}
# <<< agentpulse-shim

# $1 as a JSON string, double quotes included. A control character is refused (no path holds one).
# Credentials that arrive in the environment are taken now and removed from it, so no child process (git, Bun,
# python, a service manager) inherits them.
AP_ENROLL_TOKEN_ENV="${AGENTPULSE_SUPERVISOR_ENROLLMENT_TOKEN-}"
unset AGENTPULSE_SUPERVISOR_ENROLLMENT_TOKEN AGENTPULSE_API_KEY AGENTPULSE_INITIAL_API_KEY

ap_json_string() {
  case "$1" in
    *[[:cntrl:]]*) return 1 ;;
  esac
  printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  return 0
}

# $1 as a JSON string, or null when it is empty.
ap_json_string_or_null() {
  if [[ -z "$1" ]]; then
    printf 'null'
    return 0
  fi
  ap_json_string "$1"
}

# How the supervisor reaches the server at URL $1: https, a loopback address, or plain http.
ap_server_transport() {
  case "$1" in
    https://*) echo https ;;
    "http://localhost"|"http://localhost:"*|"http://localhost/"*) echo loopback ;;
    "http://127.0.0.1"|"http://127.0.0.1:"*|"http://127.0.0.1/"*) echo loopback ;;
    "http://[::1]"|"http://[::1]:"*|"http://[::1]/"*) echo loopback ;;
    *) echo http ;;
  esac
  return 0
}

# ~/.agentpulse/install.json: what this machine's AgentPulse was installed from and how it runs, read by
# the server, the supervisor and the CLI (src/shared/install-record.ts). Written 0600 without following a link.
# A supervisor-only install has no database and no server of its own, so those fields are null.
ap_write_install_record() {
  local real_dir comps sqlite_path data_dir_json sqlite_json dialect_json port_json host_json
  real_dir="$(cd -P "${INSTALL_DIR}" && pwd -P)" || return 1
  if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
    comps='"supervisor"'
    data_dir_json="null"; sqlite_json="null"; dialect_json="null"; port_json="null"; host_json="null"
  else
    comps='"server"'
    if [[ "${SUPERVISOR_INSTALLED}" == "true" ]]; then
      comps='"server", "supervisor"'
    fi
    sqlite_path="${DATA_DIR}/agentpulse.db"
    data_dir_json="$(ap_json_string "${DATA_DIR}")" || return 1
    sqlite_json="$(ap_json_string "${sqlite_path}")" || return 1
    dialect_json='"sqlite"'
    port_json="${PORT}"
    host_json="$(ap_json_string "${HOST}")" || return 1
  fi
  local content v
  for v in "${REPO_URL}" "${REPO_REF}" "${real_dir}" "${DATA_DIR}" "${PUBLIC_URL}" "${BUN_BIN}"; do
    if ! ap_json_string "$v" >/dev/null; then
      printf '  ✗ a value the install record holds has a control character in it; nothing more was written.\n' >&2
      return 1
    fi
  done
  content="{
  \"schema\": 1,
  \"kind\": \"local\",
  \"components\": [${comps}],
  \"repoUrl\": $(ap_json_string "${REPO_URL}"),
  \"track\": \"${INSTALL_TRACK}\",
  \"ref\": $(ap_json_string "${REPO_REF}"),
  \"installDir\": $(ap_json_string "${real_dir}"),
  \"dataDir\": ${data_dir_json},
  \"sqlitePath\": ${sqlite_json},
  \"dialect\": ${dialect_json},
  \"service\": \"${SERVICE_MODE}\",
  \"serverUrl\": $(ap_json_string "${PUBLIC_URL}"),
  \"serverTransport\": \"$(ap_server_transport "${PUBLIC_URL}")\",
  \"port\": ${port_json},
  \"host\": ${host_json},
  \"bunBin\": $(ap_json_string "${BUN_BIN}")
}"$'\n'
  ap_write_private_no_follow "${AGENTPULSE_DIR}/install.json" "${content}" || return 1
  echo "  ✓ Wrote ${AGENTPULSE_DIR}/install.json"
  return 0
}

# ~/.agentpulse/bin/agentpulse (0700), and how to put it on PATH. The installer never edits shell startup files.
ap_write_shim() {
  local real_dir bindir="${AGENTPULSE_DIR}/bin" shim="${AGENTPULSE_DIR}/bin/agentpulse" content tmp
  real_dir="$(cd -P "${INSTALL_DIR}" && pwd -P)" || return 1
  if [[ -L "${bindir}" ]]; then
    echo "refusing to write into a symlinked directory: ${bindir}" >&2
    return 1
  fi
  if [[ -L "${shim}" ]]; then
    echo "refusing to write through a symlink: ${shim}" >&2
    return 1
  fi
  ap_local_private_dir "${bindir}" default
  content="$(ap_render_shim "${BUN_BIN}" "${real_dir}")"$'\n' || return 1
  # An unguessable temp name, made 0700 before it holds anything and before it takes the final name.
  tmp="$(mktemp "${bindir}/.agentpulse.XXXXXX")" || {
    echo "refusing: could not create a private temp file in ${bindir}" >&2
    return 1
  }
  if ! { chmod 700 "${tmp}" && ( set -C && printf '%s' "${content}" >| "${tmp}" ) && mv -f -- "${tmp}" "${shim}"; }; then
    rm -f -- "${tmp}" 2>/dev/null || true
    echo "refusing: could not write ${shim}" >&2
    return 1
  fi
  echo "  ✓ Wrote ${shim}"
  echo "    To run it from any shell, add this line to your shell profile:"
  echo "      export PATH=\"\$HOME/.agentpulse/bin:\$PATH\""
  return 0
}

# The first release that carries its own version and the updater (0.12.0), as the padded key the tags are compared by.
AP_FIRST_RELEASE_KEY="000000001200000"

# The highest stable release tag (vMAJOR.MINOR.PATCH, nothing after) of the repository $1, or nothing.
# Pre-releases and the peeled `^{}` lines of annotated tags are dropped, and the order is numeric (no
# `sort -V`, which older systems lack): each part is padded to the same width, then compared as text.
ap_latest_release_tag() {
  local out line ref tag best="" best_key="" key
  out="$(ap_local_with_umask git ls-remote --tags "$1" 'v*' </dev/null)" || return 1
  while IFS= read -r line; do
    ref="${line#*$'\t'}"
    case "$ref" in *'^{}') continue ;; esac
    tag="${ref#refs/tags/}"
    [[ "$tag" =~ ^v(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$ ]] || continue
    key="$(printf '%05d%05d%05d' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))")"
    # Releases before the first versioned one (0.12.0) have no updater and no real version: never selected.
    if [[ "$key" < "$AP_FIRST_RELEASE_KEY" ]]; then continue; fi
    if [[ -z "$best_key" || "$key" > "$best_key" ]]; then
      best_key="$key"
      best="$tag"
    fi
  done <<< "$out"
  [[ -n "$best" ]] || return 3
  printf '%s' "$best"
  return 0
}

# The version in the package.json of the checkout $1, when it is a release version.
ap_checkout_version() {
  local v
  v="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1] + "/package.json"))["version"])' "$1" 2>/dev/null)" || return 1
  [[ "$v" =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$ ]] || return 1
  printf '%s' "$v"
  return 0
}

# Bundles this checkout's updater into ~/.agentpulse/updater/<version>/updater.js (outside the checkout, which
# an update renames) and points updater/current at it. A checkout from before the updater has nothing to bundle.
ap_install_updater() {
  local v root="${AGENTPULSE_DIR}/updater" dir
  if [[ ! -f "${INSTALL_DIR}/src/updater/cli.ts" ]]; then
    echo "  (This version has no updater: updates arrive with 0.12.0.)"
    return 0
  fi
  v="$(ap_checkout_version "${INSTALL_DIR}")" || {
    echo "  ! Couldn't read the version of this checkout, so the updater wasn't installed." >&2
    return 0
  }
  if [[ -L "${root}" ]]; then
    echo "  ! ${root} is a symbolic link, so the updater wasn't installed." >&2
    return 0
  fi
  ap_local_private_dir "${root}" default
  dir="${root}/${v}"
  ap_local_private_dir "${dir}" default
  if ! ( cd "${INSTALL_DIR}" && ap_local_with_umask "${BUN_BIN}" build --target=bun src/updater/cli.ts --outfile "${dir}/updater.js" </dev/null >/dev/null ) || [[ ! -f "${dir}/updater.js" ]]; then
    echo "  ! Couldn't build the updater; the install goes on without it." >&2
    return 0
  fi
  chmod 600 "${dir}/updater.js"
  ln -sfn "${v}" "${root}/current"
  echo "  ✓ Installed the updater (${v})"
  return 0
}

# Where the supervisor-only enrollment token comes from: AGENTPULSE_SUPERVISOR_ENROLLMENT_TOKEN, else a hidden
# prompt on the terminal. Never the command line. The variable is removed from the environment at once, so no
# child process (git, Bun, python) inherits it.
ap_read_enrollment_token() {
  local tok="${AP_ENROLL_TOKEN_ENV}" saved=""
  AP_ENROLL_TOKEN_ENV=""
  if [[ -z "$tok" ]]; then
    if [[ "${NONINTERACTIVE}" == "true" ]] || [[ ! -r /dev/tty ]] || ! { : >/dev/tty; } 2>/dev/null; then
      echo "  ✗ --supervisor-only needs the enrollment token. Set AGENTPULSE_SUPERVISOR_ENROLLMENT_TOKEN for this command (the Hosts page shows it that way)." >&2
      return 1
    fi
    saved="$(stty -g </dev/tty 2>/dev/null)" || saved=""
    printf '  Enrollment token (not shown): ' >/dev/tty
    if [[ -n "$saved" ]]; then stty -echo </dev/tty 2>/dev/null || true; fi
    IFS= read -r tok </dev/tty || tok=""
    if [[ -n "$saved" ]]; then stty "$saved" </dev/tty 2>/dev/null || true; fi
    printf '\n' >/dev/tty
  fi
  case "$tok" in
    ''|*[!A-Za-z0-9._-]*)
      echo "  ✗ the enrollment token can only contain letters, digits, '.', '_' and '-' (and can't be empty). Nothing was installed." >&2
      return 1 ;;
  esac
  AP_ENROLL_TOKEN="$tok"
  return 0
}

# The terminal the installer asks on. `curl | bash` gives the script on stdin, so a question goes to /dev/tty.
# The installer's tests answer through other files, named by AP_INSTALL_TTY_IN / AP_INSTALL_TTY_OUT; they are
# read only when AP_INSTALL_TEST_TERMINAL=1 is set as well, so a stray variable in a real environment changes
# nothing (the same gate-by-a-second-switch rule the repo's ...ForTest seams follow in code).
AP_TTY_IN="/dev/tty"
AP_TTY_OUT="/dev/tty"
if [[ "${AP_INSTALL_TEST_TERMINAL:-}" == "1" ]]; then
  AP_TTY_IN="${AP_INSTALL_TTY_IN:-/dev/tty}"
  AP_TTY_OUT="${AP_INSTALL_TTY_OUT:-/dev/tty}"
fi

# Whether there is a terminal to ask on (one can be named and still not open: no controlling terminal), and
# asking is allowed (not --yes / AGENTPULSE_NONINTERACTIVE=1).
ap_tty_usable() {
  if [[ "${NONINTERACTIVE}" == "true" ]]; then return 1; fi
  if [[ -r "${AP_TTY_IN}" ]] && { : <"${AP_TTY_IN}"; } 2>/dev/null && { : >>"${AP_TTY_OUT}"; } 2>/dev/null; then
    return 0
  fi
  return 1
}

# The trusted roots saved in supervisor.json by an earlier run, one per line, read without following a link.
# A value that isn't a plain string is printed as "!", which no check accepts, so the list is asked again.
ap_saved_trusted_roots() {
  local f="${AGENTPULSE_DIR}/supervisor.json"
  if [[ ! -f "$f" || -L "$f" ]]; then return 0; fi
  python3 - "$f" <<'ROOTS' 2>/dev/null || true
import json, os, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd) as f:
        data = json.load(f)
except Exception:
    sys.exit(0)
roots = data.get("trustedRoots") if isinstance(data, dict) else None
if not isinstance(roots, list):
    sys.exit(0)
for r in roots:
    ok = isinstance(r, str) and r != "" and not any(ord(c) < 32 or ord(c) == 127 for c in r)
    print(r if ok else "!")
ROOTS
  return 0
}

# Asks for the trusted roots on the terminal, suggesting $1 (which Enter accepts). Three tries; sets
# TRUSTED_ROOTS on success.
ap_ask_trusted_roots() {
  local suggestion="$1" shown="" answer item tidy problem list ok tries=0
  if [[ -n "$suggestion" ]]; then
    shown="$suggestion"
    case "$shown" in
      "${HOME%/}"/*) shown="~/${shown#"${HOME%/}"/}" ;;
    esac
  fi
  {
    echo ""
    echo "  The supervisor starts agents only inside folders you trust: list the folders that hold your projects,"
    echo "  separated by commas. Your home folder can't be one, because it holds ~/.agentpulse."
  } >>"${AP_TTY_OUT}"
  exec 7<"${AP_TTY_IN}"
  while [[ "$tries" -lt 3 ]]; do
    tries=$((tries + 1))
    if [[ -n "$shown" ]]; then
      printf '  Trusted folders [%s]: ' "$shown" >>"${AP_TTY_OUT}"
    else
      printf '  Trusted folders: ' >>"${AP_TTY_OUT}"
    fi
    answer=""
    # A question nobody answers must not hold an install forever: after AP_ASK_TIMEOUT seconds it is no answer.
    if ! IFS= read -r -t "${AP_ASK_TIMEOUT:-120}" answer <&7; then
      echo "" >>"${AP_TTY_OUT}"
      echo "  ✗ No answer; run again with --trusted-root <folder>." >>"${AP_TTY_OUT}"
      exec 7<&-
      return 1
    fi
    answer="${answer#"${answer%%[![:space:]]*}"}"
    answer="${answer%"${answer##*[![:space:]]}"}"
    if [[ -z "$answer" ]]; then
      if [[ -z "$suggestion" ]]; then
        echo "  ✗ Name at least one folder." >>"${AP_TTY_OUT}"
        continue
      fi
      answer="$suggestion"
    fi
    list=""
    ok="true"
    while IFS= read -r item; do
      item="${item#"${item%%[![:space:]]*}"}"
      item="${item%"${item##*[![:space:]]}"}"
      if [[ -z "$item" ]]; then continue; fi
      tidy="$(ap_trusted_root_tidy "$item")"
      if ! problem="$(ap_trusted_root_problem "$tidy" exists)"; then
        printf "  ✗ %s can't be used: it %s\n" "$item" "$problem" >>"${AP_TTY_OUT}"
        ok="false"
        break
      fi
      list="${list}${tidy}"$'\n'
    done <<<"$(printf '%s' "$answer" | tr ',' '\n')"
    if [[ "$ok" == "true" && -n "$list" ]]; then
      exec 7<&-
      TRUSTED_ROOTS="$(ap_unique_lines "$list")"
      return 0
    fi
  done
  exec 7<&-
  return 1
}

# Decides TRUSTED_ROOTS, before anything is written: --trusted-root (which replaces whatever is saved); else a
# saved list every root of which can be used ("~" in it is expanded); else ~/dev if it exists; else the answer
# on the terminal (never with --yes). Returns 1 if none. It asks only when nothing usable is there to keep.
ap_choose_trusted_roots() {
  local saved line problem bad="" suggestion="" cand
  TRUSTED_ROOTS=""
  if [[ -n "${TRUSTED_ROOTS_GIVEN}" ]]; then
    TRUSTED_ROOTS="${TRUSTED_ROOTS_GIVEN}"
    return 0
  fi
  saved="$(ap_saved_trusted_roots)"
  if [[ -n "$saved" ]]; then
    local tidied=""
    while IFS= read -r line; do
      if [[ -z "$line" ]]; then continue; fi
      line="$(ap_trusted_root_tidy "$line")"
      if ! problem="$(ap_trusted_root_problem "$line")"; then
        bad="$(printf '%q' "$line") ${problem}"
        break
      fi
      tidied="${tidied}${line}"$'\n'
    done <<<"$saved"
    if [[ -z "$bad" ]]; then
      TRUSTED_ROOTS="$(ap_unique_lines "$tidied")"
      return 0
    fi
    echo "  ! The trusted folders saved in ${AGENTPULSE_DIR}/supervisor.json can't be used: ${bad}."
  fi
  for cand in "${HOME%/}/dev" "${HOME%/}/Code" "${HOME%/}/code" "${HOME%/}/src" "${HOME%/}/projects"; do
    if [[ -d "$cand" ]] && ap_trusted_root_problem "$cand" exists >/dev/null; then
      suggestion="$cand"
      break
    fi
  done
  if [[ -d "${HOME%/}/dev" ]] && ap_trusted_root_problem "${HOME%/}/dev" exists >/dev/null; then
    TRUSTED_ROOTS="${HOME%/}/dev"$'\n'
    return 0
  fi
  if ap_tty_usable; then
    if ap_ask_trusted_roots "$suggestion"; then return 0; fi
    return 1
  fi
  return 1
}

ap_local_validate_args

if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
  # The supervisor reports to this server; there is no server here.
  PUBLIC_URL="${SERVER_URL}"
fi
if [[ -z "${PUBLIC_URL}" ]]; then
  PUBLIC_URL="http://localhost:${PORT}"
fi

echo ""
echo "  AgentPulse Local Install"
echo "  ────────────────────────"
echo "  Repo:       ${REPO_URL} (${REPO_REF:-latest release})"
echo "  Install:    ${INSTALL_DIR}"
echo "  Data:       ${DATA_DIR}"
if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
  echo "  Server:     ${SERVER_URL} (supervisor only)"
  if [[ "$(ap_server_transport "${SERVER_URL}")" == "http" ]]; then
    echo "  ! This link to the server isn't encrypted. Only updates the server's own signed release list names"
    echo "    are applied, and their code comes from GitHub, but anyone on this network can read what this host and"
    echo "    the server say to each other. Use an https:// server URL if you can."
  fi
else
  echo "  URL:        ${PUBLIC_URL}"
fi
echo "  Hooks:      ${AUTO_HOOKS}"
echo "  Supervisor: ${AUTO_SUPERVISOR}"
echo "  Service:    ${SERVICE_MODE}"
echo ""

# Everything below up to the first write only reads.
ap_local_check_paths || exit 1
ap_local_preflight_services || exit 1
# A umask of 002 leaves the directories an earlier run made group-writable, which
# would make this run refuse its own private Bun. Only ours, and only ever narrowed.
# These are chmod'ed and written into, so a symbolic link in their place is refused, one level at
# a time: each is checked only after the one above it has been tightened, so nobody who isn't
# you can swap it for a link in between. What stays open is the top level, whose parent is your
# home directory: someone who can rename entries there already controls your shell startup
# files, and closing it would take a chmod that works on an open directory, which bash can't do.
ap_refuse_linked_dirs "${AGENTPULSE_DIR}" || exit 1
ap_tighten_dir "${AGENTPULSE_DIR}"
ap_refuse_linked_dirs "${AGENTPULSE_DIR}/bun" || exit 1
ap_tighten_dir "${AGENTPULSE_DIR}/bun"
ap_refuse_linked_dirs "${AGENTPULSE_DIR}/bun/bin" || exit 1
ap_tighten_dir "${AGENTPULSE_DIR}/bun/bin"
ap_local_choose_bun || exit 1
ap_local_check_overlap || exit 1
ap_local_check_install_dir || exit 1
ap_local_check_prereqs || exit 1

if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
  # The server's own setup script (hooks) is run from that server; this host only gets a supervisor.
  AUTO_HOOKS="false"
  ap_read_enrollment_token || exit 1
fi

# The folders the supervisor may start agents in. Decided before anything is written; a full install whose
# supervisor won't be configured (auth on and no --api-key) doesn't ask.
if [[ "${AUTO_SUPERVISOR}" == "true" ]] && [[ "${SUPERVISOR_ONLY}" == "true" || "${DISABLE_AUTH}" == "true" || -n "${API_KEY}" ]]; then
  if ! ap_choose_trusted_roots; then
    if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
      echo "  ✗ The supervisor needs at least one folder it may start agents in. Re-run with --trusted-root <folder> (repeat it for more than one), or run this where it can ask you. Nothing was installed." >&2
      exit 1
    fi
    echo "  ! The supervisor won't be installed: it needs at least one folder it may start agents in. Re-run with"
    echo "    --trusted-root <folder> (repeat it for more than one), or run this where it can ask you."
    AUTO_SUPERVISOR="false"
  else
    while IFS= read -r AP_ROOT_LINE; do
      if [[ -n "${AP_ROOT_LINE}" ]]; then echo "  Trusted:    ${AP_ROOT_LINE}"; fi
    done <<<"${TRUSTED_ROOTS}"
    if [[ -n "${TRUSTED_ROOTS_GIVEN}" ]] && [[ -f "${AGENTPULSE_DIR}/supervisor.json" ]]; then
      echo "  (--trusted-root replaces the folder list saved in ${AGENTPULSE_DIR}/supervisor.json.)"
    fi
  fi
fi
if [[ "${AUTO_SUPERVISOR}" != "true" ]] || ! [[ "${SUPERVISOR_ONLY}" == "true" || "${DISABLE_AUTH}" == "true" || -n "${API_KEY}" ]]; then
  if [[ -n "${TRUSTED_ROOTS_GIVEN}" ]]; then
    echo "  ! --trusted-root is ignored: the supervisor isn't being installed."
  fi
  if [[ -n "${CA_CERT_GIVEN}" ]]; then
    echo "  ! --ca-cert is ignored: the supervisor isn't being installed."
    CA_CERT_PEM=""
  fi
fi

if [[ "${BUN_NEEDS_INSTALL}" == 1 ]]; then
  ap_check_bun_target "$BUN_BIN" || exit 1
  if ! AP_TMP="$(mktemp -d "${TMPDIR:-/tmp}/agentpulse-install.XXXXXX")"; then
    printf "  ✗ couldn't create a temporary directory under %q\n" "${TMPDIR:-/tmp}" >&2
    exit 1
  fi
  trap 'rm -rf "${AP_TMP:?}"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # ~/.agentpulse is made private before Bun goes into it, so a umask of 002
  # doesn't leave it group-writable with the binary already inside.
  ( umask 077 && mkdir -p "${AGENTPULSE_DIR}" ) || { printf "  ✗ couldn't create %q\n" "${AGENTPULSE_DIR}" >&2; exit 1; }
  echo "  Installing Bun ${BUN_VERSION} into ${BUN_DIR}..."
  ap_install_pinned_bun "$AP_BUN_ASSET" "$BUN_BIN" "$AP_TMP/bun" || exit 1
  if ! ap_bun_acceptable "$BUN_BIN"; then
    rm -f "$BUN_BIN"
    printf "  ✗ the Bun just installed at %q isn't usable (%s)\n" "$BUN_BIN" "$AP_REASON" >&2
    exit 1
  fi
  rm -rf "${AP_TMP:?}"
  trap - EXIT INT TERM
fi
echo "  ✓ Bun: ${BUN_BIN} ($("$BUN_BIN" --version </dev/null))"
export PATH="${BUN_DIR}:${PATH}"
# What the services put in front of the system PATH: this Bun's directory, then
# the default Bun directory (when it is a different one, exists and is safe to
# put on a PATH), so `bun add -g` tools and bunx stay reachable for agents the
# supervisor launches.
SERVICE_BUN_PATH="${BUN_DIR}"
AP_DEFAULT_BUN_BIN="${HOME%/}/.bun/bin"
if [[ "${BUN_DIR}" != "${AP_DEFAULT_BUN_BIN}" && -d "${AP_DEFAULT_BUN_BIN}" ]]; then
  if ap_owner_ok "${AP_DEFAULT_BUN_BIN}"; then
    SERVICE_BUN_PATH="${BUN_DIR}:${AP_DEFAULT_BUN_BIN}"
  else
    printf '  ! Not adding %q to the service PATH: %s\n' "${AP_DEFAULT_BUN_BIN}" "${AP_REASON}"
  fi
fi

ap_local_private_dir "${AGENTPULSE_DIR}" default
ap_local_private_dir "${LOG_DIR}" default
if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
  :  # no database on this host
elif [[ "${DATA_DIR_GIVEN}" == "true" ]]; then
  ap_local_private_dir "${DATA_DIR}" given
else
  ap_local_private_dir "${DATA_DIR}" default
fi
ap_local_mkdir_p "$(dirname "${INSTALL_DIR}")"

# The latest release, from the repository's tags: reads only (no file is written for it). A branch is never the default.
if [[ "${INSTALL_TRACK}" == "release" ]]; then
  echo "  Finding the latest release..."
  AP_TAG_STATUS=0
  REPO_REF="$(ap_latest_release_tag "${REPO_URL}")" || AP_TAG_STATUS=$?
  if [[ "${AP_TAG_STATUS}" == 3 ]]; then
    # No release carries a version and the updater yet: follow main, and say so truthfully in the record.
    REPO_REF="main"
    INSTALL_TRACK="ref"
    echo "  ! No release of AgentPulse with an updater exists yet, so this install follows main."
    echo "    It isn't updated by 'agentpulse update'; re-run this installer to move it."
  elif [[ "${AP_TAG_STATUS}" != 0 || -z "${REPO_REF}" ]]; then
    printf "  ✗ couldn't read the releases of AgentPulse at %s. Nothing was installed.\n    To follow a branch or a tag instead, pass --ref <name>.\n" "${REPO_URL}" >&2
    exit 1
  else
    echo "  ✓ Latest release: ${REPO_REF}"
  fi
fi

if [[ -d "${INSTALL_DIR}/.git" || -f "${INSTALL_DIR}/.git" ]]; then
  echo "  Updating existing checkout..."
  # A umask of 002 left an earlier clone group-writable; git reads hooks and config from here,
  # so everything in it is narrowed before git runs. A directory the user chose is theirs to
  # set the mode of.
  if [[ "${INSTALL_DIR_GIVEN}" != "true" ]]; then
    ap_local_secure_checkout "${INSTALL_DIR}"
  fi
  ap_local_with_umask git -C "${INSTALL_DIR}" fetch --tags origin </dev/null
  AP_STAY="false"
  if [[ "${INSTALL_TRACK}" == "release" ]]; then
    # Never move a checkout backwards: one that holds commits the release doesn't (local work, or a newer
    # release) stays where it is.
    AP_HEAD="$(ap_local_with_umask git -C "${INSTALL_DIR}" rev-parse HEAD </dev/null)"
    if ! ap_local_with_umask git -C "${INSTALL_DIR}" merge-base --is-ancestor "${AP_HEAD}" "refs/tags/${REPO_REF}" </dev/null; then
      AP_STAY="true"
      # The record says what is really checked out: a checkout that isn't on the release isn't updated for you.
      INSTALL_TRACK="ref"
      REPO_REF="$(git -C "${INSTALL_DIR}" rev-parse --abbrev-ref HEAD </dev/null 2>/dev/null || true)"
      if [[ -z "${REPO_REF}" || "${REPO_REF}" == "HEAD" || ! "${REPO_REF}" =~ ^[A-Za-z0-9._/-]+$ ]]; then REPO_REF="${AP_HEAD}"; fi
      echo "  ! This checkout has commits that aren't part of ${REPO_REF}, so it stays where it is."
      echo "    Nothing was checked out. To follow a release again, move or reset it yourself."
    fi
  fi
  if [[ "${AP_STAY}" != "true" ]]; then
    ap_local_with_umask git -C "${INSTALL_DIR}" checkout "${REPO_REF}" -- </dev/null
    # A branch is brought up to date; a tag is exactly what it names. A failed pull stops the install.
    if [[ "${INSTALL_TRACK}" == "ref" ]] && ! git -C "${INSTALL_DIR}" show-ref --verify --quiet "refs/tags/${REPO_REF}" </dev/null; then
      ap_local_with_umask git -C "${INSTALL_DIR}" pull --ff-only origin "${REPO_REF}" </dev/null
    fi
  fi
else
  echo "  Cloning repository..."
  # Checked again here: the earlier check ran before the Bun install, which can take a while.
  ap_local_check_install_dir || exit 1
  rm -rf "${INSTALL_DIR}"
  ap_local_with_umask git clone --branch "${REPO_REF}" --single-branch -- "${REPO_URL}" "${INSTALL_DIR}" </dev/null
fi
# A directory the user chose is theirs to set the mode of, as --data-dir is.
if [[ "${INSTALL_DIR_GIVEN}" != "true" ]]; then
  ap_tighten_dir "${INSTALL_DIR}"
fi

cd "${INSTALL_DIR}"

echo "  Installing dependencies..."
ap_local_with_umask "${BUN_BIN}" install --frozen-lockfile </dev/null

echo "  Building application..."
ap_local_with_umask env NODE_ENV=production "${BUN_BIN}" run build </dev/null

ENV_FILE="${INSTALL_DIR}/.env.local"
ENV_CONTENT="$(ap_local_env_content)"$'\n'
ap_write_private_no_follow "${ENV_FILE}" "${ENV_CONTENT}" || exit 1
echo "  ✓ Wrote ${ENV_FILE}"
# The shim is a convenience: if it can't be written the install goes on (the units are still rewritten).
ap_write_shim || echo "  ! Couldn't write the agentpulse shim; the install goes on without it." >&2
ap_install_updater

SUPERVISOR_CONFIG_FILE="${AGENTPULSE_DIR}/supervisor.json"
SUPERVISOR_ENROLLMENT_TOKEN=""
# True once the supervisor was actually configured and started; the install record says so.
SUPERVISOR_INSTALLED="false"
# The only two plist values that can hold XML-special characters (a URL may hold & and ').
PUBLIC_URL_XML="$(ap_xml_escape "${PUBLIC_URL}")"
HOST_XML="$(ap_xml_escape "${HOST}")"

# The credentials reach the merge script through its environment, never its command line (a command line
# is visible to every process list; an environment is not).
configure_supervisor() {
  local claude_path="" codex_path=""
  if command -v claude >/dev/null 2>&1; then
    claude_path="$(command -v claude)"
  fi
  if command -v codex >/dev/null 2>&1; then
    codex_path="$(command -v codex)"
  fi

  local merged_json
  merged_json="$(AP_SUP_ENROLL="${SUPERVISOR_ENROLLMENT_TOKEN}" AP_SUP_APIKEY="${API_KEY}" AP_SUP_CLAUDE="${claude_path}" AP_SUP_CODEX="${codex_path}" python3 - "${SUPERVISOR_CONFIG_FILE}" "${PUBLIC_URL}" "${TRUSTED_ROOTS}" <<'PY'
import json, os, socket, sys
path, server_url, trusted_roots = sys.argv[1:]
data = {}
try:
    # No link is followed: supervisor.json holds the credential, and a link here could point anywhere.
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
except FileNotFoundError:
    pass
else:
    with os.fdopen(fd) as f:
        data = json.load(f)
data["serverUrl"] = server_url
data["hostName"] = data.get("hostName") or socket.gethostname()
# Decided before anything was written (--trusted-root, a usable saved list, the answer, or ~/dev).
roots = [r for r in trusted_roots.split("\n") if r]
if roots:
    data["trustedRoots"] = roots
enrollment = os.environ.get("AP_SUP_ENROLL", "")
if enrollment:
    data["enrollmentToken"] = enrollment
api_key = os.environ.get("AP_SUP_APIKEY", "")
if api_key:
    data["apiKey"] = api_key
claude = os.environ.get("AP_SUP_CLAUDE", "")
if claude:
    data["claudeCommand"] = claude
codex = os.environ.get("AP_SUP_CODEX", "")
if codex:
    data["codexCommand"] = codex
json.dump(data, sys.stdout, indent=2)
sys.stdout.write("\n")
PY
  )"
  # AGEN-21: was a bare python3 `open(path, "w")` — follows a symlink at the
  # destination and leaves the file at the OS-default create mode (0644
  # under a typical umask). supervisor.json holds the supervisor credential
  # / enrollment token in plaintext; ap_write_private_no_follow (above)
  # writes it at 0600 without following a symlink.
  ap_write_private_no_follow "${SUPERVISOR_CONFIG_FILE}" "${merged_json}"$'\n' || exit 1
  echo "  ✓ Wrote ${SUPERVISOR_CONFIG_FILE}"
  ap_install_server_ca
}

# $1 as the inside of a quoted systemd Environment= value: \ " and % escaped.
ap_systemd_value() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g'
  return 0
}

# --ca-cert: the server's certificate is copied to ~/.agentpulse/server-ca.pem and the supervisor's service
# gets NODE_EXTRA_CA_CERTS (Bun ignores the system's trust store). A copy saved by an earlier run is kept, so a
# re-run without the option doesn't drop it; delete the file to stop trusting it.
SUPERVISOR_CA_FILE="${AGENTPULSE_DIR}/server-ca.pem"
SUPERVISOR_CA_CERT=""
SUPERVISOR_CA_PLIST=""
SUPERVISOR_CA_SYSTEMD=""
ap_install_server_ca() {
  if [[ -n "${CA_CERT_PEM}" ]]; then
    # What was checked at the start (the one read of the --ca-cert file), not the path again.
    ap_write_private_no_follow "${SUPERVISOR_CA_FILE}" "${CA_CERT_PEM}"$'\n' || exit 1
    echo "  ✓ Saved the server's certificate to ${SUPERVISOR_CA_FILE}"
    if [[ -n "${CA_CERT_REPORT}" ]]; then echo "${CA_CERT_REPORT}"; fi
  elif [[ -f "${SUPERVISOR_CA_FILE}" && ! -L "${SUPERVISOR_CA_FILE}" ]]; then
    echo "  ✓ Keeping the server certificate saved earlier (${SUPERVISOR_CA_FILE})"
  else
    return 0
  fi
  SUPERVISOR_CA_CERT="${SUPERVISOR_CA_FILE}"
  SUPERVISOR_CA_PLIST=$'\n'"    <key>NODE_EXTRA_CA_CERTS</key><string>$(ap_xml_escape "${SUPERVISOR_CA_CERT}")</string>"
  # Quoted, with \, " and % escaped, as the updater's units are (systemdValue in src/updater/service-manager.ts).
  SUPERVISOR_CA_SYSTEMD=$'\n'"Environment=\"NODE_EXTRA_CA_CERTS=$(ap_systemd_value "${SUPERVISOR_CA_CERT}")\""
  return 0
}

create_systemd() {
  ap_local_mkdir_p "${HOME}/.config/systemd/user"
  local unit="${HOME}/.config/systemd/user/${SERVICE_NAME}.service" content
  content="$(cat <<EOF
[Unit]
Description=AgentPulse local server
After=network.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
Environment=HOME=${HOME}
Environment=PATH=${SERVICE_BUN_PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
ExecStart=${BUN_BIN} run start
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
)"$'\n'
  ap_write_private_no_follow "${unit}" "${content}" || exit 1
  systemctl --user daemon-reload </dev/null
  systemctl --user enable "${SERVICE_NAME}" >/dev/null </dev/null
  systemctl --user restart "${SERVICE_NAME}" </dev/null
  echo "  ✓ systemd user service started"
  echo "    Logs: journalctl --user -u ${SERVICE_NAME} -f"
}

create_supervisor_systemd() {
  ap_local_mkdir_p "${HOME}/.config/systemd/user"
  local unit="${HOME}/.config/systemd/user/${SERVICE_NAME}-supervisor.service" content
  content="$(cat <<EOF
[Unit]
Description=AgentPulse local supervisor
After=network.target ${SERVICE_NAME}.service

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
Environment=HOME=${HOME}
Environment=PATH=${SERVICE_BUN_PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin${SUPERVISOR_CA_SYSTEMD}
ExecStart=${BUN_BIN} run supervisor
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
)"$'\n'
  ap_write_private_no_follow "${unit}" "${content}" || exit 1
  systemctl --user daemon-reload </dev/null
  systemctl --user enable "${SERVICE_NAME}-supervisor" >/dev/null </dev/null
  systemctl --user restart "${SERVICE_NAME}-supervisor" </dev/null
  echo "  ✓ systemd supervisor started"
  echo "    Logs: journalctl --user -u ${SERVICE_NAME}-supervisor -f"
}

create_launchd() {
  ap_local_mkdir_p "${HOME}/Library/LaunchAgents" "${LOG_DIR}"
  local plist="${HOME}/Library/LaunchAgents/dev.agentpulse.local.plist" content
  content="$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.agentpulse.local</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BUN_BIN}</string>
    <string>run</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${INSTALL_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${HOME}</string>
    <key>PATH</key><string>${SERVICE_BUN_PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PORT</key><string>${PORT}</string>
    <key>HOST</key><string>${HOST_XML}</string>
    <key>PUBLIC_URL</key><string>${PUBLIC_URL_XML}</string>
    <key>DISABLE_AUTH</key><string>${DISABLE_AUTH}</string>
    <key>AGENTPULSE_INITIAL_API_KEY</key><string>${API_KEY}</string>
    <key>DATA_DIR</key><string>${DATA_DIR}</string>
    <key>SQLITE_PATH</key><string>${DATA_DIR}/agentpulse.db</string>
    <key>NODE_ENV</key><string>production</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/agentpulse.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/agentpulse.err.log</string>
</dict>
</plist>
EOF
)"$'\n'
  ap_write_private_no_follow "${plist}" "${content}" || exit 1
  launchctl unload "${plist}" >/dev/null 2>&1 </dev/null || true
  launchctl load "${plist}" </dev/null
  echo "  ✓ launchd service started"
  echo "    Logs: tail -f ${LOG_DIR}/agentpulse.out.log"
}

create_supervisor_launchd() {
  ap_local_mkdir_p "${HOME}/Library/LaunchAgents" "${LOG_DIR}"
  local plist="${HOME}/Library/LaunchAgents/dev.agentpulse.supervisor.plist" content
  content="$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.agentpulse.supervisor</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BUN_BIN}</string>
    <string>run</string>
    <string>supervisor</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${INSTALL_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${HOME}</string>
    <key>PATH</key><string>${SERVICE_BUN_PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PORT</key><string>${PORT}</string>
    <key>HOST</key><string>${HOST_XML}</string>
    <key>PUBLIC_URL</key><string>${PUBLIC_URL_XML}</string>
    <key>DISABLE_AUTH</key><string>${DISABLE_AUTH}</string>
    <key>AGENTPULSE_INITIAL_API_KEY</key><string>${API_KEY}</string>
    <key>DATA_DIR</key><string>${DATA_DIR}</string>
    <key>SQLITE_PATH</key><string>${DATA_DIR}/agentpulse.db</string>
    <key>NODE_ENV</key><string>production</string>${SUPERVISOR_CA_PLIST}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/supervisor.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/supervisor.err.log</string>
</dict>
</plist>
EOF
)"$'\n'
  ap_write_private_no_follow "${plist}" "${content}" || exit 1
  launchctl unload "${plist}" >/dev/null 2>&1 </dev/null || true
  launchctl load "${plist}" </dev/null
  echo "  ✓ launchd supervisor started"
  echo "    Logs: tail -f ${LOG_DIR}/supervisor.out.log"
}

# The supervisor reads install.json when it starts, to tell the server it can update itself. The record is
# written after the supervisor (it says what was set up), so a supervisor under a service manager is
# restarted once the record exists. Without a service manager nothing here can restart it.
ap_restart_supervisor_for_record() {
  local plist="${HOME}/Library/LaunchAgents/dev.agentpulse.supervisor.plist" waited=0 limit="${AP_REGISTER_WAIT_SECONDS:-30}"
  # An enrollment token is single use: restarting before the supervisor has saved the credential the server
  # answered with would leave it holding a spent token. Wait (bounded) until the credential is on disk.
  if grep -q '"enrollmentToken"' "${SUPERVISOR_CONFIG_FILE}" 2>/dev/null; then
    while ! grep -q '"supervisorCredential"' "${SUPERVISOR_CONFIG_FILE}" 2>/dev/null; do
      if (( waited >= limit )); then
        echo "  ! The supervisor hasn't registered yet, so it wasn't restarted (that could spend its enrollment token twice)."
        echo "    It reports this install the next time it restarts."
        return 0
      fi
      sleep 1
      waited=$((waited + 1))
    done
  fi
  case "${SERVICE_MODE}" in
    systemd)
      systemctl --user restart "${SERVICE_NAME}-supervisor" </dev/null
      echo "  ✓ Restarted the supervisor so it reports this install"
      ;;
    launchd)
      launchctl unload "${plist}" >/dev/null 2>&1 </dev/null || true
      launchctl load "${plist}" </dev/null
      echo "  ✓ Restarted the supervisor so it reports this install"
      ;;
  esac
  return 0
}

# --supervisor-only: no server here. Configure the supervisor for the server at --server-url, start it, write
# the record, and stop.
ap_supervisor_only_tail() {
  SUPERVISOR_ENROLLMENT_TOKEN="${AP_ENROLL_TOKEN}"
  AP_ENROLL_TOKEN=""
  echo "  Configuring local supervisor..."
  configure_supervisor
  case "${SERVICE_MODE}" in
    systemd)
      create_supervisor_systemd
      ;;
    launchd)
      create_supervisor_launchd
      ;;
    none)
      echo "  Starting AgentPulse supervisor in the background..."
      HOME="${HOME}" PATH="${SERVICE_BUN_PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
        ap_local_supervisor_run "${ENV_FILE}" "${BUN_BIN}" run supervisor </dev/null > "${LOG_DIR}/supervisor.out.log" 2> "${LOG_DIR}/supervisor.err.log" &
      echo $! > "${AGENTPULSE_DIR}/supervisor.pid"
      echo "  ✓ Started background supervisor"
      echo "    Logs: tail -f ${LOG_DIR}/supervisor.out.log"
      ;;
  esac
  SUPERVISOR_INSTALLED="true"
  ap_write_install_record || exit 1
  ap_restart_supervisor_for_record
  echo ""
  echo "  Local control plane:"
  echo "    supervisor installed, reporting to ${SERVER_URL}"
  echo "  The host appears under Hosts once the server accepts the enrollment token."
  echo "  Update it with: ~/.agentpulse/bin/agentpulse update"
  exit 0
}
if [[ "${SUPERVISOR_ONLY}" == "true" ]]; then
  ap_supervisor_only_tail
fi

case "${SERVICE_MODE}" in
  systemd)
    create_systemd
    ;;
  launchd)
    create_launchd
    ;;
  none)
    echo "  Starting AgentPulse in the background..."
    ap_local_env_run "${ENV_FILE}" "${BUN_BIN}" run start </dev/null > "${LOG_DIR}/agentpulse.out.log" 2>&1 &
    echo $! > "${AGENTPULSE_DIR}/agentpulse.pid"
    echo "  ✓ Started background process"
    echo "    Logs: tail -f ${LOG_DIR}/agentpulse.out.log"
    ;;
esac

echo ""
echo "  Waiting for AgentPulse to start..."
for _ in $(seq 1 30); do
  if curl -fsSL "${PUBLIC_URL}/api/v1/health" >/dev/null 2>&1; then
    echo "  ✓ AgentPulse is running at ${PUBLIC_URL}"
    echo ""
    if [[ "${AUTO_SUPERVISOR}" == "true" ]]; then
      if [[ "${DISABLE_AUTH}" != "true" ]]; then
        if [[ -n "${API_KEY}" ]]; then
          echo "  Creating local supervisor enrollment token..."
          if SUPERVISOR_ENROLLMENT_TOKEN="$(
            curl -fsSL -X POST \
              -H "Authorization: Bearer ${API_KEY}" \
              -H "Content-Type: application/json" \
              "${PUBLIC_URL}/api/v1/supervisors/enroll" \
              -d '{"name":"local-supervisor"}' \
            | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])'
          )"; then
            echo "  ✓ Enrollment token issued"
          else
            SUPERVISOR_ENROLLMENT_TOKEN=""
            echo "  ! Couldn't create a supervisor enrollment token, so the local supervisor wasn't installed."
            echo "    Add one later from Hosts."
          fi
        else
          echo "  ! Skipping supervisor auto-install because auth is enabled and no --api-key was provided."
          echo "    Add a supervisor later from Hosts, or rerun with --api-key."
          echo ""
        fi
      fi
      if [[ "${DISABLE_AUTH}" == "true" || -n "${SUPERVISOR_ENROLLMENT_TOKEN}" ]]; then
        echo "  Configuring local supervisor..."
        configure_supervisor
        case "${SERVICE_MODE}" in
          systemd)
            create_supervisor_systemd
            ;;
          launchd)
            create_supervisor_launchd
            ;;
          none)
            echo "  Starting AgentPulse supervisor in the background..."
                  HOME="${HOME}" PATH="${SERVICE_BUN_PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
              ap_local_supervisor_run "${ENV_FILE}" "${BUN_BIN}" run supervisor </dev/null > "${LOG_DIR}/supervisor.out.log" 2> "${LOG_DIR}/supervisor.err.log" &
            echo $! > "${AGENTPULSE_DIR}/supervisor.pid"
            echo "  ✓ Started background supervisor"
            echo "    Logs: tail -f ${LOG_DIR}/supervisor.out.log"
            ;;
        esac
        SUPERVISOR_INSTALLED="true"
        echo ""
      fi
    fi
    if [[ "${AUTO_HOOKS}" == "true" ]]; then
      if [[ "${DISABLE_AUTH}" == "true" ]]; then
        echo "  Configuring Claude Code + Codex hooks..."
        curl -fsSL "${PUBLIC_URL}/setup.sh" | bash
        echo ""
        echo "  ✓ Hooks configured"
      elif [[ -n "${API_KEY}" ]]; then
        echo "  Configuring Claude Code + Codex hooks with API key..."
        curl -fsSL "${PUBLIC_URL}/setup.sh" | bash -s -- --key "${API_KEY}"
        echo ""
        echo "  ✓ Hooks configured"
      else
        echo "  ! Skipping automatic hook setup because auth is enabled and no --api-key was provided."
        echo "    Run this next (the key is asked for at a hidden prompt, never in the command itself):"
        echo "      ( ap_key=\$(if [ -t 0 ]; then s=\$(stty -g 2>/dev/null) && stty -echo 2>/dev/null || { echo \"Can't hide the key while you type it, so it won't be asked for here. Use the scripted form in the docs instead.\" >&2; exit 1; }; trap 'echo >&2; exit 130' INT TERM HUP; trap 'stty \"\$s\" 2>/dev/null' EXIT; fi; printf 'AgentPulse API key: ' >&2; IFS= read -r k; if [ -t 0 ]; then echo >&2; fi; printf %s \"\$k\") && case \"\$ap_key\" in '') echo \"No API key entered; nothing was installed.\" >&2; false;; *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-]*) echo \"The API key can only contain letters, digits, '.', '_' and '-'; nothing was installed.\" >&2; false;; *) export AGENTPULSE_KEY=\"\$ap_key\"; curl -sSL ${PUBLIC_URL}/setup.sh | bash;; esac )"
        echo ""
      fi
    else
      echo "  Next step:"
      echo "    curl -fsSL ${PUBLIC_URL}/setup.sh | bash"
      echo ""
    fi
    # Last, once the units, the health check and the supervisor are done, so it says what was set up.
    ap_write_install_record || exit 1
    if [[ "${SUPERVISOR_INSTALLED}" == "true" ]]; then
      ap_restart_supervisor_for_record
    fi
    echo "  Local control plane:"
    if [[ "${SUPERVISOR_INSTALLED}" == "true" ]]; then
      echo "    enabled"
    else
      echo "    skipped (--skip-supervisor)"
    fi
    echo "  Open:"
    echo "    ${PUBLIC_URL}"
    exit 0
  fi
  sleep 1
done

ap_write_install_record || true
echo ""
echo "  AgentPulse was installed but the health check did not pass in time."
echo "  Try starting it manually:"
echo "    cd ${INSTALL_DIR}"
echo "    export \$(cat .env.local | xargs)"
echo "    ${BUN_BIN} run start"
exit 1
}
