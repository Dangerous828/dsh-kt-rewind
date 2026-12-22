#!/usr/bin/env bash
# Install the local KT Rewind plugin into the isolated test profile (idempotent;
# dry-run by default). Reads the plugin package name from plugin/package.json, so
# renames (dsh-checkpoint-rewind -> dsh-kt-rewind) need no script edits.
#
#   scripts/install-plugin.sh            # show the pnpm/dsh command, change nothing
#   scripts/install-plugin.sh --apply    # link plugin into the test profile
#   scripts/install-plugin.sh --apply --remove

set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"

APPLY=0
REMOVE=0
usage() {
  cat <<'EOF'
usage: install-plugin.sh [--apply] [--remove]

  (no flag)     dry-run: show the dsh plugin command that would run
  --apply       run `dsh plugin --profile kt-rewind-test add link:<plugin>` and verify
  --remove      with --apply: remove the plugin from the test profile instead

env: KT_TEST_HOME, KT_PLUGIN_DIR (default <repo>/plugin), DSH_APP, DSH_BIN
EOF
}
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --remove) REMOVE=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

resolve_and_guard_test_home
require_dsh_bin
print_header "install-plugin (apply=$APPLY remove=$REMOVE)"
echo "   plugin dir    : $PLUGIN_DIR"
if [ ! -f "$PLUGIN_DIR/package.json" ]; then
  echo "error: plugin package not found: $PLUGIN_DIR/package.json" >&2
  exit 1
fi
PLUGIN_NAME=$(node -e 'const p = require(process.argv[1]); if (!p.name) process.exit(1); process.stdout.write(p.name)' "$PLUGIN_DIR/package.json")
PLUGIN_VERSION=$(node -e 'const p = require(process.argv[1]); process.stdout.write(p.version || "?")' "$PLUGIN_DIR/package.json")
BUNDLE_PATCH=$(node -e 'const p = require(process.argv[1]); const v = p.dsh && p.dsh.bundle && p.dsh.bundle.patch; process.stdout.write(typeof v === "string" ? v : Array.isArray(v) ? v.join(",") : "")' "$PLUGIN_DIR/package.json")
if [ -z "$BUNDLE_PATCH" ]; then
  echo "error: $PLUGIN_DIR/package.json declares no dsh.bundle.patch; not a DSH profile bundle" >&2
  exit 1
fi
echo "   plugin        : $PLUGIN_NAME@$PLUGIN_VERSION (bundle patch: $BUNDLE_PATCH)"
echo

PROFILE_READY=1
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  if [ "$APPLY" -eq 1 ]; then
    echo "error: test profile not initialized at $PROFILE_DIR" >&2
    echo "       run: scripts/create-test-profile.sh --apply" >&2
    exit 1
  fi
  PROFILE_READY=0
  echo "note: test profile is not initialized yet at $PROFILE_DIR"
  echo "      create it first with: scripts/create-test-profile.sh --apply"
fi

if [ "$REMOVE" -eq 1 ]; then
  CMD=(env "DSH_HOME=$TEST_HOME_ABS" "$DSH_BIN" plugin --profile "$KT_TEST_PROFILE" remove "$PLUGIN_NAME")
  if [ "$APPLY" -ne 1 ]; then
    echo "[dry-run] would run: DSH_HOME=$TEST_HOME_ABS $DSH_BIN plugin --profile $KT_TEST_PROFILE remove $PLUGIN_NAME"
    echo "dry-run only. Re-run with --apply --remove to execute."
    exit 0
  fi
  "${CMD[@]}"
  echo "removed $PLUGIN_NAME from $KT_TEST_PROFILE (if it was present)"
  exit 0
fi

# A previous run under an older package name may have left a dependency that
# points at this same plugin directory. Remove it so two rewind bundles never
# mount together.
STALE=""
if [ "$PROFILE_READY" -eq 1 ]; then
while IFS=$'\t' read -r dep_name dep_spec; do
  [ -n "$dep_name" ] && STALE="$STALE $dep_name"
done < <(node -e '
  const fs = require("node:fs");
  const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const want = process.argv[2];
  const dir = process.argv[3];
  for (const [name, spec] of Object.entries(p.dependencies || {})) {
    if (name !== want && typeof spec === "string" && spec.includes(dir)) process.stdout.write(`${name}\t${spec}\n`);
  }
' "$PROFILE_DIR/package.json" "$PLUGIN_NAME" "$PLUGIN_DIR")
fi

if [ "$APPLY" -ne 1 ]; then
  for old in $STALE; do
    echo "[dry-run] stale dependency found: $old (would be removed first)"
    echo "[dry-run] would run: DSH_HOME=$TEST_HOME_ABS $DSH_BIN plugin --profile $KT_TEST_PROFILE remove $old"
  done
  echo "[dry-run] would run: DSH_HOME=$TEST_HOME_ABS $DSH_BIN plugin --profile $KT_TEST_PROFILE add link:$PLUGIN_DIR"
  echo "dry-run only. Re-run with --apply to install the plugin into the isolated test profile."
  exit 0
fi

for old in $STALE; do
  echo "+ remove stale dependency $old"
  env "DSH_HOME=$TEST_HOME_ABS" "$DSH_BIN" plugin --profile "$KT_TEST_PROFILE" remove "$old"
done

echo "+ DSH_HOME=$TEST_HOME_ABS $DSH_BIN plugin --profile $KT_TEST_PROFILE add link:$PLUGIN_DIR"
env "DSH_HOME=$TEST_HOME_ABS" "$DSH_BIN" plugin --profile "$KT_TEST_PROFILE" add "link:$PLUGIN_DIR"

node -e '
  const fs = require("node:fs");
  const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const name = process.argv[2];
  const link = process.argv[3];
  const deps = p.dependencies || {};
  const bundles = (p.dsh && p.dsh.profile && p.dsh.profile.bundles) || [];
  const problems = [];
  if (deps[name] !== "link:" + link) problems.push(`dependencies["${name}"] = ${JSON.stringify(deps[name])}, expected "link:${link}"`);
  if (!bundles.includes(name)) problems.push(`dsh.profile.bundles does not include "${name}"`);
  if (problems.length) { console.error("verification failed:\n  " + problems.join("\n  ")); process.exit(1); }
  console.log(`verified manifest: dependency ${name} -> link:${link}; bundles includes ${name}`);
' "$PROFILE_DIR/package.json" "$PLUGIN_NAME" "$PLUGIN_DIR"

TMP_OUT=$(mktemp "${TMPDIR:-/tmp}/kt-rewind-dump.XXXXXX")
TMP_ERR=$(mktemp "${TMPDIR:-/tmp}/kt-rewind-dump-err.XXXXXX")
trap 'rm -f "$TMP_OUT" "$TMP_ERR"' EXIT
if DSH_HOME="$TEST_HOME_ABS" "$DSH_BIN" --profile "$KT_TEST_PROFILE" --dump-config >"$TMP_OUT" 2>"$TMP_ERR"; then
  if grep -q -- "$PLUGIN_NAME" "$TMP_OUT"; then
    echo "verified composed config: $PLUGIN_NAME appears in --dump-config output"
  else
    echo "warning: $PLUGIN_NAME not found in composed --dump-config output; inspect: DSH_HOME=$TEST_HOME_ABS $DSH_BIN --profile $KT_TEST_PROFILE --dump-config" >&2
    exit 1
  fi
  if [ -s "$TMP_ERR" ]; then
    echo "note: dsh printed diagnostics while dumping config:"
    sed -n '1,10p' "$TMP_ERR"
  fi
else
  echo "error: --dump-config failed for $KT_TEST_PROFILE:" >&2
  sed -n '1,20p' "$TMP_ERR" >&2
  exit 1
fi

echo
echo "done. next: scripts/launch-test-profile.sh --apply"
