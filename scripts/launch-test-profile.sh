#!/usr/bin/env bash
# Launch the isolated test instance as a separate `dsh web` process (dry-run by
# default). This is NOT the Electron desktop app: it uses the bundled CLI, boots
# the custom profile from $KT_TEST_HOME and serves the same Web GUI on a local
# port, so it can run alongside the desktop app without the single-instance lock.
#
#   scripts/launch-test-profile.sh                 # print the command, start nothing
#   scripts/launch-test-profile.sh --apply         # start in foreground; Ctrl-C stops
#   scripts/launch-test-profile.sh --apply --port 3988

set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"

APPLY=0
PORT=${KT_TEST_PORT:-3987}
HOST=127.0.0.1
EXTRA=()
usage() {
  cat <<'EOF'
usage: launch-test-profile.sh [--apply] [--port PORT] [--host 127.0.0.1] [-- <extra app args>]

  (no flag)     dry-run: validate the profile and print the exact launch command
  --apply       start `dsh --profile kt-rewind-test --no-open --host HOST --port PORT`
                in the foreground; open the printed dsh web URL in a browser

env: KT_TEST_HOME, KT_TEST_PORT (default 3987), DSH_APP, DSH_BIN
EOF
}
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --port) PORT=${2:?--port needs a value}; shift 2 ;;
    --port=*) PORT=${1#--port=}; shift ;;
    --host) HOST=${2:?--host needs a value}; shift 2 ;;
    --host=*) HOST=${1#--host=}; shift ;;
    --) shift; EXTRA=("$@"); break ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$PORT" in
  '' | *[!0-9]*) echo "error: port must be numeric (got $PORT)" >&2; exit 2 ;;
esac
if [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
  echo "error: port must be 1024-65535 (got $PORT)" >&2
  exit 2
fi

resolve_and_guard_test_home
require_dsh_bin
print_header "launch-test-profile (apply=$APPLY)"
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "error: test profile not initialized at $PROFILE_DIR" >&2
  echo "       run: scripts/create-test-profile.sh --apply && scripts/install-plugin.sh --apply" >&2
  exit 1
fi
if node -e '
  const fs = require("node:fs");
  const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const deps = p.dependencies || {};
  const bundles = (p.dsh && p.dsh.profile && p.dsh.profile.bundles) || [];
  process.exit(Object.keys(deps).some((n) => bundles.includes(n)) ? 0 : 1);
' "$PROFILE_DIR/package.json"; then
  echo "   plugin        : installed in this test profile"
else
  echo "   warning       : no local plugin bundle is installed yet (run scripts/install-plugin.sh --apply)"
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "   port $PORT    : IN USE"
  if [ "$APPLY" -eq 1 ]; then
    echo "error: port $PORT is already in use; pick another with --port" >&2
    exit 1
  fi
else
  echo "   port $PORT    : free"
fi
echo

CMD=(env "DSH_HOME=$TEST_HOME_ABS" "$DSH_BIN" --profile "$KT_TEST_PROFILE" --no-open --host "$HOST" --port "$PORT")
if [ "${#EXTRA[@]}" -gt 0 ]; then
  CMD+=("${EXTRA[@]}")
fi

if [ "$APPLY" -ne 1 ]; then
  printf '[dry-run] would run:'
  printf ' %q' "${CMD[@]}"
  printf '\n'
  echo "          (dsh prints: dsh web: http://$HOST:$PORT/?token=<per-process-token>)"
  echo "dry-run only. Re-run with --apply to start the isolated test instance in the foreground."
  exit 0
fi

echo "starting isolated test instance (desktop app and desktop profile are untouched)."
echo "open the 'dsh web:' URL printed below in a browser; Ctrl-C stops this instance."
exec "${CMD[@]}"
