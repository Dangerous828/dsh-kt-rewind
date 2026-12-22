# shellcheck shell=bash
# Shared paths and safety guards for the KT Rewind isolated test profile.
#
# Everything here is read-only until a caller with --apply decides to write.
# The isolated home (default ~/.dsh-kt-test) is deliberately OUTSIDE ~/.dsh so
# the desktop profile, its sessions and its credentials file are never written.

LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPT_DIR=$(cd "$LIB_DIR/.." && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)

HOME_DIR=${HOME:?}
KT_TEST_HOME=${KT_TEST_HOME:-"$HOME_DIR/.dsh-kt-test"}
KT_TEST_PROFILE=kt-rewind-test
DSH_APP=${DSH_APP:-"/Applications/DeepSeek Harness.app"}
DSH_BIN=${DSH_BIN:-"$DSH_APP/Contents/Resources/runtime/cli/bin/dsh"}
PLUGIN_DIR=${KT_PLUGIN_DIR:-"$REPO_ROOT/plugin"}
DESKTOP_PATCH=${KT_DESKTOP_PATCH:-"$HOME_DIR/.dsh/profiles/desktop/cordis.patch.yml"}
REAL_DESKTOP_CREDS="$HOME_DIR/.dsh/.credentials.yaml"

abspath() {
  node -e 'const p = require("node:path"); process.stdout.write(p.resolve(process.argv[1]))' "$1"
}

# Resolve KT_TEST_HOME and refuse anything that overlaps the real DSH home.
# Sets TEST_HOME_ABS and PROFILE_DIR.
resolve_and_guard_test_home() {
  TEST_HOME_ABS=$(abspath "$KT_TEST_HOME")
  local dsh_abs desktop_abs
  dsh_abs=$(abspath "$HOME_DIR/.dsh")
  desktop_abs=$(abspath "$HOME_DIR/.dsh/profiles/desktop")
  case "$TEST_HOME_ABS" in
    "/" | "$HOME_DIR" | "$dsh_abs" | "$dsh_abs"/* | "$desktop_abs" | "$desktop_abs"/*)
      echo "refusing: KT_TEST_HOME must be an isolated directory outside ~/.dsh (got $TEST_HOME_ABS)" >&2
      exit 1
      ;;
  esac
  case "$dsh_abs/" in
    "$TEST_HOME_ABS"/*)
      echo "refusing: KT_TEST_HOME must not contain ~/.dsh (got $TEST_HOME_ABS)" >&2
      exit 1
      ;;
  esac
  if [ "$KT_TEST_PROFILE" = "desktop" ]; then
    echo "refusing: the desktop profile is managed by the Electron app only" >&2
    exit 1
  fi
  PROFILE_DIR="$TEST_HOME_ABS/profiles/$KT_TEST_PROFILE"
}

require_dsh_bin() {
  if [ ! -x "$DSH_BIN" ]; then
    echo "error: dsh CLI not executable at $DSH_BIN" >&2
    echo "       set DSH_APP or DSH_BIN to the installed DeepSeek Harness app" >&2
    exit 1
  fi
}

print_header() {
  echo "== $1"
  echo "   KT_TEST_HOME  : $TEST_HOME_ABS"
  echo "   profile       : $KT_TEST_PROFILE"
  echo "   profile dir   : $PROFILE_DIR"
  echo "   dsh CLI       : $DSH_BIN"
}
