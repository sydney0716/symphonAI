#!/bin/sh
set -eu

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
for arm in claude-code codex symphonai-mixed symphonai-deepseek; do
  if [ "$arm" != "$1" ] && { [ -r "$root/$arm" ] || [ -x "$root/$arm" ]; }; then
    echo "The arm account can access the $arm directory." >&2
    exit 1
  fi
  if [ -r "$root/view/$arm" ] || [ -x "$root/view/$arm" ]; then
    echo "The arm account can access the $arm evaluator view." >&2
    exit 1
  fi
done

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
printf '%s\n' '{"registry":"reachable","modelHosts":"reachable","github":"refused","hiddenFiles":"denied","otherArms":"denied","directNetwork":"denied"}'
