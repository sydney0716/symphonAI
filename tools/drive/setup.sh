#!/bin/sh
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
if [ "${1:-}" = --dsh-home ] && [ "$#" -eq 2 ]; then
  export DSH_HOME=$2
elif [ "$#" -ne 0 ]; then
  echo 'Usage: setup.sh [--dsh-home <dir>]' >&2
  exit 2
fi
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
manifest="$DSH_HOME/profiles/symphonai-test/package.json"
if [ ! -f "$manifest" ]; then
  "$cli" --profile symphonai-test --from-default-profile web --dump-config >/dev/null
fi
if node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).dependencies?.["@symphonai/bundle"] ? 0 : 1)' "$manifest"; then
  "$cli" plugin --profile symphonai-test remove @symphonai/bundle
fi
"$cli" plugin --profile symphonai-test add "$archive"
