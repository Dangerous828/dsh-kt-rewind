#!/usr/bin/env bash
# Create the isolated KT Rewind test profile (idempotent; dry-run by default).
#
#   scripts/create-test-profile.sh                 # show what would happen, change nothing
#   scripts/create-test-profile.sh --apply         # create home + profile + provider rows
#   scripts/create-test-profile.sh --apply --refresh-provider
#
# Only touches $KT_TEST_HOME (default ~/.dsh-kt-test):
#   $KT_TEST_HOME/profiles/kt-rewind-test/   fresh "web" profile template
#   $KT_TEST_HOME/.credentials.yaml          symlink to ~/.dsh/.credentials.yaml (read-only share, no copy)
# Never writes ~/.dsh, ~/.dsh/profiles/desktop, existing sessions or app.asar.

set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"

APPLY=0
REFRESH=0
usage() {
  cat <<'EOF'
usage: create-test-profile.sh [--apply] [--refresh-provider]

  (no flag)             dry-run: resolve paths, run guards, show the planned changes
  --apply               create the isolated test home and profile, import provider rows
  --refresh-provider    with --apply: regenerate the managed provider block from the
                        desktop profile's cordis.patch.yml (non-secret rows only)

env: KT_TEST_HOME (default ~/.dsh-kt-test), DSH_APP, DSH_BIN, KT_DESKTOP_PATCH
EOF
}
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --refresh-provider) REFRESH=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

resolve_and_guard_test_home
require_dsh_bin
print_header "create-test-profile (apply=$APPLY)"
echo "   desktop patch : $DESKTOP_PATCH (read-only source of provider rows)"
echo "   credentials   : $REAL_DESKTOP_CREDS (symlinked, never copied or printed)"
echo

if [ "$APPLY" -ne 1 ]; then
  if [ -f "$PROFILE_DIR/package.json" ]; then
    echo "[dry-run] profile already initialized: $PROFILE_DIR/package.json (left as is)"
  else
    echo "[dry-run] would create $TEST_HOME_ABS (0700) and initialize profile with:"
    echo "          DSH_HOME=$TEST_HOME_ABS $DSH_BIN --profile $KT_TEST_PROFILE --from-default-profile web --dump-config >/dev/null"
  fi
  if [ -e "$TEST_HOME_ABS/.credentials.yaml" ] || [ -L "$TEST_HOME_ABS/.credentials.yaml" ]; then
    echo "[dry-run] credentials entry already exists in test home (left untouched)"
  elif [ -f "$REAL_DESKTOP_CREDS" ]; then
    echo "[dry-run] would symlink $TEST_HOME_ABS/.credentials.yaml -> $REAL_DESKTOP_CREDS"
  else
    echo "[dry-run] note: $REAL_DESKTOP_CREDS missing; no credentials symlink would be created"
  fi
  if [ -f "$DESKTOP_PATCH" ]; then
    if [ -f "$PROFILE_DIR/cordis.patch.yml" ]; then
      node "$LIB_DIR/provider-config.mjs" --desktop-patch "$DESKTOP_PATCH" --profile-patch "$PROFILE_DIR/cordis.patch.yml" --dry-run $( [ "$REFRESH" -eq 1 ] && echo --refresh )
    else
      node "$LIB_DIR/provider-config.mjs" --desktop-patch "$DESKTOP_PATCH" --profile-patch "$PROFILE_DIR/cordis.patch.yml" --dry-run
    fi
  else
    echo "[dry-run] note: desktop patch not found; provider rows would not be imported (configure via GUI Models page)"
  fi
  echo
  echo "dry-run only. Re-run with --apply to create the isolated test profile."
  exit 0
fi

umask 077
mkdir -p "$TEST_HOME_ABS/profiles"
chmod 700 "$TEST_HOME_ABS"

CRED_LINK="$TEST_HOME_ABS/.credentials.yaml"
if [ -e "$CRED_LINK" ] || [ -L "$CRED_LINK" ]; then
  echo "credentials entry already exists in test home (left untouched): $CRED_LINK"
elif [ -f "$REAL_DESKTOP_CREDS" ]; then
  ln -s "$REAL_DESKTOP_CREDS" "$CRED_LINK"
  echo "linked credentials ref (no copy): $CRED_LINK -> $REAL_DESKTOP_CREDS"
else
  echo "note: $REAL_DESKTOP_CREDS not found; configure provider credentials for the test profile separately"
fi

if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "+ DSH_HOME=$TEST_HOME_ABS $DSH_BIN --profile $KT_TEST_PROFILE --from-default-profile web --dump-config >/dev/null"
  DSH_HOME="$TEST_HOME_ABS" "$DSH_BIN" --profile "$KT_TEST_PROFILE" --from-default-profile web --dump-config >/dev/null
else
  echo "profile already initialized: $PROFILE_DIR/package.json (left as is)"
fi
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "error: profile initialization did not produce $PROFILE_DIR/package.json" >&2
  exit 1
fi

if [ -f "$DESKTOP_PATCH" ]; then
  if [ "$REFRESH" -eq 1 ]; then
    node "$LIB_DIR/provider-config.mjs" --desktop-patch "$DESKTOP_PATCH" --profile-patch "$PROFILE_DIR/cordis.patch.yml" --refresh
  else
    node "$LIB_DIR/provider-config.mjs" --desktop-patch "$DESKTOP_PATCH" --profile-patch "$PROFILE_DIR/cordis.patch.yml"
  fi
else
  echo "note: desktop patch not found at $DESKTOP_PATCH; skipped provider import (configure via GUI Models page)"
fi

echo
echo "done. next:"
echo "  scripts/install-plugin.sh --apply"
echo "  scripts/launch-test-profile.sh --apply"
