#!/bin/sh
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
usage() {
  echo 'Usage: setup.sh [--dsh-home <dir>] [--eval]' >&2
  exit 2
}
eval_plugin=false
dsh_home_set=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dsh-home)
      [ "$#" -ge 2 ] && [ "$dsh_home_set" = false ] || usage
      export DSH_HOME=$2
      dsh_home_set=true
      shift 2
      ;;
    --eval)
      [ "$eval_plugin" = false ] || usage
      eval_plugin=true
      shift
      ;;
    *) usage ;;
  esac
done
export DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
cli=${SYMPHONAI_DRIVE_CLI:-/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh}
pin=$(node -p 'require(process.argv[1]).engines.dsh' "$repo/bundle/package.json")
if [ ! -x "$cli" ] || [ "$("$cli" --version)" != "$pin" ]; then
  echo "Select the pinned Harness $pin CLI with SYMPHONAI_DRIVE_CLI." >&2
  exit 1
fi
archive="$repo/dist/symphonai-bundle-0.1.0.tgz"
if [ ! -f "$archive" ]; then
  echo 'Build the archive with pnpm run pack:bundle first.' >&2
  exit 1
fi
if [ "$eval_plugin" = true ]; then
  eval_archive="$repo/dist/symphonai-eval-ledger-0.1.0.tgz"
  if [ ! -f "$eval_archive" ]; then
    echo 'Pack the evaluation plugin with pnpm --dir eval/plugin pack --pack-destination ../../dist first.' >&2
    exit 1
  fi
fi
manifest="$DSH_HOME/profiles/symphonai-test/package.json"
if [ ! -f "$manifest" ]; then
  "$cli" --profile symphonai-test --from-default-profile web --dump-config >/dev/null
fi
install_archive() {
  if node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).dependencies?.[process.argv[2]] ? 0 : 1)' "$manifest" "$1"; then
    "$cli" plugin --profile symphonai-test remove "$1"
  fi
  "$cli" plugin --profile symphonai-test add "$2"
}
install_archive @symphonai/bundle "$archive"
if [ "$eval_plugin" = true ]; then
  install_archive @symphonai/eval-ledger "$eval_archive"
fi
