#!/usr/bin/env bash
# 构建 kt-rewind-vacuum（Go CLI：inspect / vacuum / tidy-scan / tidy-purge-trash）。
# 用法：
#   scripts/build-vacuum.sh [--install] [--data-dir DIR] [--out FILE]
# 不带 --install 只构建到 vacuum/bin/kt-rewind-vacuum；带 --install 额外复制到
# <dataDir>/bin/kt-rewind-vacuum（插件 resolveGoCliPath 的默认查找位置）。
# dataDir 优先级：--data-dir > KT_REWIND_DATA_DIR > ${DSH_HOME:-$HOME/.dsh}/kt-rewind
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OUT="$REPO_ROOT/vacuum/bin/kt-rewind-vacuum"
INSTALL=0
DATA_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --install) INSTALL=1; shift ;;
    --data-dir)
      [ $# -ge 2 ] || { echo "build-vacuum.sh: --data-dir 需要参数" >&2; exit 2; }
      DATA_DIR="$2"; shift 2 ;;
    --out)
      [ $# -ge 2 ] || { echo "build-vacuum.sh: --out 需要参数" >&2; exit 2; }
      OUT="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-vacuum.sh: 未知参数 $1" >&2; exit 2 ;;
  esac
done

command -v go >/dev/null 2>&1 || { echo "build-vacuum.sh: 找不到 go，请先安装 Go 工具链" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"
( cd "$REPO_ROOT/vacuum" && go build -o "$OUT" ./cmd/kt-rewind-vacuum )
chmod +x "$OUT"
echo "built: $OUT"

if [ "$INSTALL" = "1" ]; then
  if [ -z "$DATA_DIR" ]; then
    DATA_DIR="${KT_REWIND_DATA_DIR:-${DSH_HOME:-$HOME/.dsh}/kt-rewind}"
  fi
  mkdir -p "$DATA_DIR/bin"
  cp "$OUT" "$DATA_DIR/bin/kt-rewind-vacuum"
  chmod +x "$DATA_DIR/bin/kt-rewind-vacuum"
  echo "installed: $DATA_DIR/bin/kt-rewind-vacuum"
  echo "提示：设置环境变量 KT_REWIND_VACUUM_BIN 或插件配置 goCliPath 可覆盖该位置。"
fi
