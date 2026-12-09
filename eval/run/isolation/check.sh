#!/bin/sh
set -eu

tool_versions() {
  "$1/node/bin/node" -e '
    const { execFileSync } = require("node:child_process")
    const { readFileSync, realpathSync } = require("node:fs")
    const { join } = require("node:path")
    const [root, manifest, arm] = process.argv.slice(1)
    const commands = {
      node: "node/bin/node", claude: "node/bin/claude", codex: "node/bin/codex",
      pnpm: "node/bin/pnpm", dsh: "harness/bin/dsh",
    }
    const recorded = manifest && readFileSync(manifest, "utf8").split("\n")[6]
    if (manifest && !recorded) throw new Error("Run isolation setup to record the tool versions.")
    const versions = recorded ? JSON.parse(recorded) : {}
    const installation = realpathSync(root) + "/"
    const cli = arm === "claude-code" ? "claude" : arm
    for (const [name, path] of Object.entries(commands)) {
      if (recorded && (name === "claude" || name === "codex") && name !== cli) continue
      const executable = join(root, path)
      let version
      try {
        if (realpathSync(executable).startsWith(installation)) {
          version = execFileSync(executable, ["--version"], {
            cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
          }).trim()
        }
      } catch {}
      if (!version) throw new Error("Could not run the installed " + name + ".")
      if (recorded && version !== versions[name]) throw new Error("The installed " + name + " version differs from setup.")
      versions[name] = version
    }
    console.log(JSON.stringify(versions))
  ' "$1" "${2-}" "${3-}"
}

if [ "$1" = versions ]; then
  tool_versions "$2"
  exit
fi

case "$1" in
  claude-code) hosts='api.anthropic.com' ;;
  codex) hosts='chatgpt.com' ;;
  symphonai-deepseek) hosts='api.deepseek.com' ;;
  symphonai-mixed) hosts='api.deepseek.com api.anthropic.com api.openai.com' ;;
  *) exit 1 ;;
esac
repository=$2
results=$3
operator_home=$4
root=/var/lib/symphonai-eval
for private in "$operator_home/symphonai-eval" "$operator_home/symphonai-eval-tools" "$repository" "$results" "$root/arm"; do
  if [ -r "$private" ] || [ -x "$private" ]; then
    echo "The arm account can access a private evaluation directory." >&2
    exit 1
  fi
done
if ! (
  temp=$(mktemp "$TMPDIR/.preflight.XXXXXXXX") || exit 1
  trap 'rm -f -- "$temp"' EXIT
  printf '%s\n' preflight > "$temp"
); then
  echo "The arm account cannot write to its temporary directory." >&2
  exit 1
fi
for arm in claude-code codex symphonai-mixed symphonai-deepseek; do
  if [ "$arm" != "$1" ] && { [ -r "$root/$arm" ] || [ -x "$root/$arm" ]; }; then
    echo "The arm account can access the $arm directory." >&2
    exit 1
  fi
  if [ "$arm" != "$1" ] && { [ -r "/tmp/symphonai-eval-$arm" ] || [ -x "/tmp/symphonai-eval-$arm" ]; }; then
    echo "The arm account can access the $arm temporary directory." >&2
    exit 1
  fi
  if [ -r "$root/view/$arm" ] || [ -x "$root/view/$arm" ]; then
    echo "The arm account can access the $arm evaluator view." >&2
    exit 1
  fi
done
versions=$(tool_versions /opt/symphonai-eval "$6" "$1")

if [ "$1" = codex ]; then
  if ! (
    scratch=$(mktemp -d "$PWD/.codex-preflight.XXXXXXXX") || exit 1
    trap 'rm -rf -- "$scratch"' EXIT
    cd "$scratch" || exit 1
    export HOME="$scratch" CODEX_HOME="$scratch/.codex"
    mkdir -m 700 -- "$CODEX_HOME" || exit 1
    codex=/opt/symphonai-eval/node/bin/codex
    help=$(/usr/bin/timeout 5s "$codex" sandbox --help) || exit 1
    case "$help" in
      *'--permission-profile'*) set -- sandbox ;;
      *) set -- sandbox linux ;;
    esac
    /usr/bin/timeout 10s "$codex" -c 'sandbox_mode="workspace-write"' \
      -c 'sandbox_workspace_write.network_access=true' "$@" -- /usr/bin/true
  ) >/dev/null; then
    echo "Codex could not run a command in its workspace-write sandbox. Check the symphonai-eval-codex-bwrap AppArmor profile." >&2
    exit 1
  fi
fi

probe() {
  /usr/bin/curl -q --silent --show-error --head --output /dev/null --write-out '%{http_connect} %{http_code}' \
    --proxy "$HTTPS_PROXY" --noproxy '' --connect-timeout 7 --max-time 15 "$1"
}
case "$(probe https://registry.npmjs.org/)" in
  '200 2'[0-9][0-9]) ;;
  *) echo "The allowlist proxy could not reach the npm registry." >&2; exit 1 ;;
esac
for host in $hosts; do
  case "$(probe "https://$host/")" in
    '200 '[1-5][0-9][0-9]) ;;
    *) echo "The allowlist proxy could not reach $host." >&2; exit 1 ;;
  esac
done
if [ "$(probe https://github.com/ 2>/dev/null || true)" != '403 000' ]; then
  echo "GitHub was not refused by the proxy." >&2
  exit 1
fi
if /usr/bin/curl -q --silent --head --noproxy '*' --connect-timeout 2 --max-time 3 \
  --resolve "registry.npmjs.org:443:$5" https://registry.npmjs.org/ >/dev/null 2>&1; then
  echo "The arm account can reach npm without the proxy." >&2
  exit 1
fi
printf '{"registry":"reachable","modelHosts":"reachable","github":"refused","hiddenFiles":"denied","otherArms":"denied","directNetwork":"denied","versions":%s}\n' "$versions"
