#!/usr/bin/env bash
# Installs Gizmo on macOS and Linux:
#   curl -q -fsSL https://agent.ascii.computer/install.sh | bash
# Options (environment variables):
#   GIZMO_CHANNEL=beta          stable (default) or beta
#   GIZMO_INSTALL_DIR=<folder>  ~/Library/Application Support/Orion (macOS)
#                               or ~/.local/share/orion (Linux) by default
#   GIZMO_BIN_DIR=<folder>      terminal commands (default ~/.local/bin)
#
# Earlier install directories and ORION_, WINGMAN_ and EDITH_ settings still
# work. A GIZMO_ setting takes precedence. Run again to update in place.
# A new release starts when Gizmo next launches. The current update channel
# stays selected unless GIZMO_CHANNEL is set. Run gizmo uninstall to remove
# the app. It asks first and keeps your data by default.
#
# It needs Node.js 24 or newer, then downloads install.mjs from this site
# and runs it: it checks the release's Ed25519 signature and every file's
# SHA-256 before anything is installed (read it at
# https://agent.ascii.computer/install.mjs). On Windows use PowerShell:
#   irm https://agent.ascii.computer/install.ps1 | iex
#
# The desktop app's pinned runtime is built for Windows x64. Here Gizmo runs
# in the terminal (`gizmo`), or as the desktop app with an Electron you
# provide: set GIZMO_ELECTRON_PATH and run `gizmo desktop`.
set -euo pipefail

# Everything runs from main, after the whole script has arrived: a cut-off
# download cannot run half of it.
main() {
  local site='https://agent.ascii.computer'
  local prefixes=(GIZMO ORION WINGMAN EDITH)
  setting() {
    local prefix key
    for prefix in "${prefixes[@]}"; do
      key="${prefix}_$1"
      if [[ -n ${!key:-} ]]; then printf '%s' "${!key}"; return; fi
    done
  }
  local chosen_channel chosen_directory chosen_bin electron
  chosen_channel=$(setting CHANNEL) chosen_directory=$(setting INSTALL_DIR) chosen_bin=$(setting BIN_DIR) electron=$(setting ELECTRON_PATH)
  local channel=${chosen_channel:-stable}
  local bin_dir=${chosen_bin:-$HOME/.local/bin}
  local os directory node installer code
  # Before the release installer runs, a failure leaves any existing copy as it was.
  local existing='' nothing='Nothing was installed.'

  # What the installer prints: a heading, one line per finished step, closing
  # lines; install.mjs prints its steps in the same shape. Colours only on a
  # terminal (and not with NO_COLOR), symbols only where the locale is UTF-8.
  local ok='+' bad='x' rule='---------' green='' red='' dim='' bold='' reset=''
  if [[ -t 1 ]]; then
    if [[ -z ${NO_COLOR:-} ]]; then green=$'\033[92m' red=$'\033[91m' dim=$'\033[90m' bold=$'\033[1m' reset=$'\033[0m'; fi
    case ${LC_ALL:-${LC_CTYPE:-${LANG:-}}} in
      *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*)
        # Octal UTF-8 for a check mark, a ballot x and a line: macOS ships a
        # bash too old for \u escapes.
        ok=$'\342\234\223' bad=$'\342\234\227' rule=$(printf '\342\224\200%.0s' 1 2 3 4 5 6 7 8 9) ;;
    esac
  fi

  heading() { printf '\n  %sG I Z M O%s\n  %s%s%s\n  %s\n  %s%s%s\n\n' "$bold" "$reset" "$dim" "$rule" "$reset" "$1" "$dim" "$2" "$reset"; }
  step() { printf '  %s%s%s %s%s\n' "$green" "$ok" "$reset" "$1" "${2:+  $dim$2$reset}"; }
  closing() {
    printf '\n  %s%s%s\n' "$1" "$2" "$reset"
    shift 2
    local line
    for line in "$@"; do printf '  %s\n' "$line"; done
    printf '\n'
  }
  # Says why (with any further lines under it) and that nothing was installed.
  fail() {
    printf '  %s%s%s %s\n' "$red" "$bad" "$reset" "$1" >&2
    shift
    local line
    for line in "$@"; do printf '    %s\n' "$line" >&2; done
    closing "$red" "$nothing" >&2
    exit 1
  }

  case $channel in stable|beta) ;; *) fail "GIZMO_CHANNEL must be stable or beta, not '$channel'." ;; esac
  # Keep an earlier copy at its existing path, including paths with spaces.
  default_directory() {
    local base=$1 candidate
    shift
    for candidate in "$@"; do
      if [[ -f $base/$candidate/src/main.js ]]; then printf '%s' "$base/$candidate"; return; fi
    done
    printf '%s' "$base/$1"
  }
  case $(uname -s) in
    Darwin) os=macos; directory=${chosen_directory:-$(default_directory "$HOME/Library/Application Support" Orion Wingman EDITH)} ;;
    Linux) os=linux; directory=${chosen_directory:-$(default_directory "${XDG_DATA_HOME:-$HOME/.local/share}" orion wingman edith)} ;;
    MINGW*|MSYS*|CYGWIN*) fail 'On Windows, run this in PowerShell instead:' 'irm https://agent.ascii.computer/install.ps1 | iex' ;;
    *) fail "$(uname -s) is not supported. Gizmo runs on Windows, macOS and Linux." ;;
  esac
  # The commands are run from any folder, so the paths written into them
  # are absolute: a relative GIZMO_INSTALL_DIR or GIZMO_BIN_DIR means "from here".
  case $directory in /*) ;; *) directory=$PWD/${directory#./} ;; esac
  case $bin_dir in /*) ;; *) bin_dir=$PWD/${bin_dir#./} ;; esac
  if [[ -f $directory/src/main.js ]]; then
    existing=1 nothing='Nothing was changed.'
    heading 'Updating Gizmo' "$directory"
  else
    heading "Installing the $channel release" "$directory"
  fi

  node=$(command -v node || true)
  local version='' major=0
  # A shim can print a diagnostic or a partial answer even on failure.
  # Only a complete version from a successful probe enters the comparison.
  if [[ -n $node ]] && version=$("$node" -p 'process.versions.node' 2>/dev/null) &&
      [[ $version =~ ^(0|[1-9][0-9]{0,5})[.][0-9]+[.][0-9]+([-+][[:alnum:].+-]+)?$ ]]; then
    major=${BASH_REMATCH[1]}
  else
    version=''
  fi
  # Node.js is never installed for you: install it yourself, then run this again.
  if (( major < 24 )); then
    local hint='Install the LTS release (24 or newer) from https://nodejs.org'
    [[ $os == macos ]] && command -v brew >/dev/null 2>&1 && hint='Run: brew install node'
    fail "Gizmo needs Node.js 24 or newer${version:+ (found $version)}." "$hint, then run this again."
  fi
  step "Node.js $version" "$node"
  command -v curl >/dev/null 2>&1 || fail 'curl is needed.'

  # Not local: the trap runs when the script exits, after main has returned.
  orion_install_work=$(mktemp -d "${TMPDIR:-/tmp}/orion-install.XXXXXX")
  trap 'rm -f -- "$orion_install_work/install.mjs"; rmdir -- "$orion_install_work" 2>/dev/null || true' EXIT
  installer="$orion_install_work/install.mjs"
  # curl says what went wrong (-S) above the line that names the download.
  curl -q -fsSL --proto '=https' --tlsv1.2 "$site/install.mjs" -o "$installer" || fail "Could not download $site/install.mjs"
  # The channel is passed only when it was asked for: an installed copy
  # otherwise keeps the one it follows.
  local arguments=(--dir "$directory")
  if [[ -n $chosen_channel ]]; then arguments+=(--channel "$channel"); fi
  code=0
  "$node" "$installer" "${arguments[@]}" || code=$?
  # An older installer can save a channel choice before setup fails.
  # 3: there was nothing to do (the installed copy is up to date).
  if [[ $code != 0 && $code != 3 ]]; then
    if [[ -n $existing ]]; then nothing='The update did not finish.'; fi
    closing "$red" "$nothing" >&2
    exit 1
  fi

  # The command names the folder by its real path: the launcher of a copy
  # installed earlier does nothing when it is reached through a symbolic link.
  if [[ -d $directory ]]; then directory=$(cd "$directory" && pwd -P); fi

  mkdir -p "$bin_dir"
  # Only replace our own regular files. Check the installed path too, so
  # an older command from a separate installation still opens that copy.
  owns_command() {
    local file=$1 entry=$2 line
    [[ -f $file && ! -L $file ]] || return 1
    grep -qE '^# Starts (Gizmo|Orion|Wingman|EDITH) \(installed by https://agent\.ascii\.computer/install\.sh\)\.$' "$file" || return 1
    while IFS= read -r line; do
      [[ $line == "exec "* ]] && [[ $line == *" $entry" ]] && return 0
    done < "$file"
    return 1
  }
  local name launcher scratch command='' entry
  entry=$(printf '%q "$@"' "$directory/src/main.js")
  for name in gizmo orion wingman edith; do
    launcher="$bin_dir/$name"
    if [[ -e $launcher || -L $launcher ]] && ! owns_command "$launcher" "$entry"; then
      printf '    Left the existing command at %s in place.\n' "$launcher"
      continue
    fi
    scratch=$(mktemp "$bin_dir/.orion-command.XXXXXX")
    {
      printf '#!/usr/bin/env bash\n'
      printf '# Starts Gizmo (installed by https://agent.ascii.computer/install.sh).\n'
      printf 'exec %q %s\n' "$node" "$entry"
    } > "$scratch"
    chmod 755 "$scratch"
    mv -f -- "$scratch" "$launcher"
    step "The $name command" "$launcher"
    command=${command:-$name}
  done

  local next=()
  if [[ -n $command ]]; then
    case ":$PATH:" in
      *":$bin_dir:"*) ;;
      *) next+=("Add $bin_dir to your PATH first, for example:" "  echo 'export PATH=\"$bin_dir:\$PATH\"' >> ~/.profile") ;;
    esac
  else
    command=$(printf '%q %q' "$node" "$directory/src/main.js")
  fi
  if [[ $os == linux && -n $electron ]]; then
    # The signed release being installed may expect an earlier name.
    local setup="$directory/scripts/install-orion.sh"
    [[ -f $setup ]] || setup="$directory/scripts/install-wingman.sh"
    [[ -f $setup ]] || setup="$directory/scripts/install-edith.sh"
    local shortcut_dirs
    shortcut_dirs=$(setting SHORTCUT_DIRS)
    (
      export GIZMO_NODE="$node" ORION_NODE="$node" WINGMAN_NODE="$node" EDITH_NODE="$node"
      for prefix in "${prefixes[@]}"; do
        export "${prefix}_SETUP_NESTED=1" "${prefix}_SHORTCUT_DIRS=$shortcut_dirs" "${prefix}_ELECTRON_PATH=$electron"
      done
      bash "$setup" --no-deps
    ) || printf '    Could not create the menu entry. Run %s desktop to open Gizmo.\n' "$command"
  fi
  next+=("Start it with: $command")
  next+=("For the desktop app on $os, set GIZMO_ELECTRON_PATH to your Electron executable and run $command desktop.")
  local outcome='Gizmo is installed.'
  if [[ -n $existing && $code == 0 ]]; then outcome='Gizmo is updated.'; fi
  if [[ -n $existing && $code == 3 ]]; then outcome='Gizmo is installed. Nothing needed to change.'; fi
  closing "$green" "$outcome" "${next[@]}"
}

main "$@"
