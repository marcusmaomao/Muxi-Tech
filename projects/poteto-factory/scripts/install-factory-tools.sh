#!/usr/bin/env bash
# Idempotent macOS/Linux installer for the overnight factory CLIs:
# noodle, bombadil, and @playwright/cli (binary: playwright-cli).
# After install, each tool is verified by running its version command.
set -euo pipefail

PREFIX="${PREFIX:-${HOME}/.local}"
BIN_DIR="${BIN_DIR:-${PREFIX}/bin}"
FORCE="${FORCE:-0}"
NOODLE_REPO="poteto/noodle"
BOMBADIL_REPO="antithesishq/bombadil"

log() { printf '%s\n' "$*"; }
err() { printf 'error: %s\n' "$*" >&2; }
die() { err "$*"; exit 1; }

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

have_cmd() {
  command -v "$1" >/dev/null 2>&1
}

cleanup_dir() {
  local dir="${1:-}"
  if [[ -n "${dir}" && -d "${dir}" ]]; then
    rm -rf "${dir}"
  fi
}

detect_os() {
  case "$(uname -s)" in
    Darwin) printf 'darwin\n' ;;
    Linux) printf 'linux\n' ;;
    *) die "unsupported OS: $(uname -s). This script supports macOS and Linux." ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) printf 'amd64\n' ;;
    arm64|aarch64) printf 'arm64\n' ;;
    *) die "unsupported architecture: $(uname -m)" ;;
  esac
}

github_latest_tag() {
  local repo="$1"
  local tag
  tag="$(curl -fsSL "https://api.github.com/repos/${repo}/releases/latest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])')"
  [[ -n "${tag}" ]] || die "could not resolve latest release tag for ${repo}"
  printf '%s\n' "${tag}"
}

sha256_check() {
  local file="$1"
  local expected="$2"
  local actual
  if have_cmd sha256sum; then
    actual="$(sha256sum "${file}" | awk '{print $1}')"
  elif have_cmd shasum; then
    actual="$(shasum -a 256 "${file}" | awk '{print $1}')"
  else
    die "need sha256sum or shasum to verify downloads"
  fi
  [[ "${actual}" == "${expected}" ]] || die "checksum mismatch for ${file}: expected ${expected}, got ${actual}"
}

already_ok() {
  local bin="$1"
  shift
  if [[ "${FORCE}" != "1" ]] && have_cmd "${bin}"; then
    if "${bin}" "$@" >/dev/null 2>&1; then
      log "skip ${bin}: already installed and version check passed"
      return 0
    fi
  fi
  return 1
}

npm_global_writable() {
  local prefix lib
  prefix="$(npm prefix -g 2>/dev/null || true)"
  [[ -n "${prefix}" ]] || return 1
  lib="${prefix}/lib/node_modules"
  if [[ -d "${lib}" ]]; then
    [[ -w "${lib}" ]]
  else
    [[ -w "${prefix}" ]]
  fi
}

npm_install_global() {
  local pkg="$1"
  need_cmd npm
  if npm_global_writable && npm install -g "${pkg}"; then
    return 0
  fi
  log "installing ${pkg} with --prefix ${PREFIX}"
  npm install -g --prefix "${PREFIX}" "${pkg}"
}

install_noodle() {
  local os="$1"
  local arch="$2"
  if already_ok noodle --version; then
    return 0
  fi

  if [[ "${os}" == "darwin" ]] && have_cmd brew; then
    log "installing noodle with Homebrew tap poteto/tap/noodle"
    brew install poteto/tap/noodle
    return 0
  fi

  need_cmd curl
  need_cmd tar
  need_cmd python3
  local tag asset url tmp expected
  tag="$(github_latest_tag "${NOODLE_REPO}")"
  asset="noodle_${os}_${arch}.tar.gz"
  url="https://github.com/${NOODLE_REPO}/releases/download/${tag}/${asset}"
  tmp="$(mktemp -d)"
  log "downloading ${url}"
  curl -fsSL -o "${tmp}/${asset}" "${url}"
  curl -fsSL -o "${tmp}/checksums.txt" "https://github.com/${NOODLE_REPO}/releases/download/${tag}/checksums.txt"
  expected="$(awk -v name="${asset}" '$2 == name { print $1 }' "${tmp}/checksums.txt")"
  [[ -n "${expected}" ]] || { cleanup_dir "${tmp}"; die "no checksum listed for ${asset}"; }
  sha256_check "${tmp}/${asset}" "${expected}"
  tar -xzf "${tmp}/${asset}" -C "${tmp}" noodle
  mkdir -p "${BIN_DIR}"
  install -m 0755 "${tmp}/noodle" "${BIN_DIR}/noodle"
  cleanup_dir "${tmp}"
}

bombadil_asset() {
  local os="$1"
  local arch="$2"
  case "${os}-${arch}" in
    darwin-arm64) printf 'bombadil-aarch64-darwin\n' ;;
    linux-arm64) printf 'bombadil-aarch64-linux\n' ;;
    linux-amd64) printf 'bombadil-x86_64-linux\n' ;;
    darwin-amd64) printf '\n' ;;
    *) die "no Bombadil asset mapping for ${os}/${arch}" ;;
  esac
}

install_bombadil() {
  local os="$1"
  local arch="$2"
  if already_ok bombadil --version; then
    return 0
  fi

  local asset
  asset="$(bombadil_asset "${os}" "${arch}")"
  if [[ -z "${asset}" ]]; then
    if have_cmd npm; then
      log "Intel macOS has no official Bombadil darwin amd64 binary; installing @antithesishq/bombadil from npm"
      npm_install_global @antithesishq/bombadil
      return 0
    fi
    die "Intel macOS has no official Bombadil binary. Install Node.js/npm and rerun, or use an Apple Silicon machine."
  fi

  need_cmd curl
  local tag url tmp
  tag="$(github_latest_tag "${BOMBADIL_REPO}")"
  url="https://github.com/${BOMBADIL_REPO}/releases/download/${tag}/${asset}"
  tmp="$(mktemp -d)"
  log "downloading ${url}"
  curl -fsSL -o "${tmp}/bombadil" "${url}"
  mkdir -p "${BIN_DIR}"
  install -m 0755 "${tmp}/bombadil" "${BIN_DIR}/bombadil"
  cleanup_dir "${tmp}"
}

install_playwright_cli() {
  if already_ok playwright-cli --version; then
    return 0
  fi
  need_cmd npm
  log "installing @playwright/cli globally"
  npm_install_global @playwright/cli@latest
}

resolve_bin() {
  local name="$1"
  if have_cmd "${name}"; then
    command -v "${name}"
    return 0
  fi
  if [[ -x "${BIN_DIR}/${name}" ]]; then
    printf '%s\n' "${BIN_DIR}/${name}"
    return 0
  fi
  return 1
}

verify_tool() {
  local name="$1"
  shift
  local path output status
  path="$(resolve_bin "${name}")" || die "${name} is not on PATH after install. Add ${BIN_DIR} to PATH and rerun."
  set +e
  output="$("${path}" "$@" 2>&1)"
  status=$?
  set -e
  [[ "${status}" -eq 0 ]] || die "${name} $* failed with exit ${status}: ${output}"
  [[ -n "${output}" ]] || die "${name} $* produced empty version output"
  log "verified ${name}: path=${path} version=${output} exit=${status}"
}

print_next_steps() {
  cat <<EOF

CLI tools are installed and version-checked.

Next steps for pstack (plugin, not a CLI binary):
  Cursor:      /add-plugin pstack
               /setup-pstack
  Claude Code: /plugin marketplace add cursor/plugins
               /plugin install pstack@cursor-plugins

Optional:
  bombadil skill setup
  playwright-cli install-browser

Project files:
  copy templates/noodle.toml.example -> <repo>/.noodle.toml
  copy templates/verify-app/         -> <repo>/.cursor/skills/verify-<app>/
  copy templates/brain/index.md      -> <repo>/brain/index.md

EOF
}

main() {
  need_cmd curl
  need_cmd python3
  need_cmd uname
  need_cmd mktemp
  need_cmd install
  need_cmd awk

  local os arch
  os="$(detect_os)"
  arch="$(detect_arch)"
  log "detected os=${os} arch=${arch} bin_dir=${BIN_DIR}"

  mkdir -p "${BIN_DIR}"
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      log "note: ${BIN_DIR} is not on PATH; exporting it for this run"
      export PATH="${BIN_DIR}:${PATH}"
      ;;
  esac

  install_noodle "${os}" "${arch}"
  install_bombadil "${os}" "${arch}"
  install_playwright_cli

  verify_tool noodle --version
  verify_tool bombadil --version
  verify_tool playwright-cli --version

  print_next_steps
}

main "$@"
