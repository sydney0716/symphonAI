#!/bin/sh
set -eu

export PATH=/usr/sbin:/usr/bin:/sbin:/bin
arms='claude-code codex symphonai-mixed symphonai-deepseek'
install_dir=/usr/local/lib/symphonai-eval-isolation
work_dir=/var/lib/symphonai-eval
toolchain=/opt/symphonai-eval
owner=${SUDO_USER:-}
if [ "$(id -u)" -ne 0 ] || [ -z "$owner" ] || [ "$owner" = root ] || [ "$#" -ne 1 ]; then
  echo "Usage: sudo $0 \"\$(command -v node)\"" >&2
  exit 1
fi
case "$owner" in *[!a-zA-Z0-9_-]*) exit 1 ;; esac
case "$1" in /*) test -f "$1" && test -x "$1" ;; *) exit 1 ;; esac
source_node=$(realpath -e -- "$1")
case "$source_node" in */bin/node) ;; *) echo "Pass a Node executable from an installation's bin directory." >&2; exit 1 ;; esac
node_source=${source_node%/bin/node}
test -n "$node_source"
for program in claude codex pnpm; do
  if [ ! -x "$node_source/bin/$program" ]; then
    echo "Install $program in the selected Node installation before running setup." >&2
    exit 1
  fi
done
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
repo=$(CDPATH= cd -- "$here/../../.." && pwd -P)
owner_home=$(getent passwd "$owner" | cut -d: -f6)
test -d "$owner_home"

staging=$(mktemp -d /opt/.symphonai-eval.XXXXXXXX)
trap 'rm -rf -- "$staging"' EXIT
chmod 0755 "$staging"
install -d -m 0755 "$staging/runtime/node"
install -d -m 0755 -o "$owner" "$staging/runtime/harness"
install -d -m 0700 -o "$owner" "$staging/home"
/bin/bash -o pipefail -c '
  tar --exclude=./etc/npmrc --exclude=.npmrc -C "$1" -cf - . | tar -C "$2" -xf -
' sh "$node_source" "$staging/runtime/node"
chown -hR root:root "$staging/runtime/node"
chmod -R a-s,a+rX,go-w "$staging/runtime/node"
bin=$staging/runtime/node/bin
case "$(realpath -e -- "$bin/node")" in
  "$staging/runtime/node/"*) ;;
  *) echo "The copied Node executable points outside the Node installation." >&2; exit 1 ;;
esac
bwrap=$(find "$staging/runtime/node" -type f \( \
  -path '*/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap' -o \
  -path '*/@openai/codex/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap' \))
bwrap=${bwrap#"$staging/runtime"}
case "$bwrap" in
  ''|*[!a-zA-Z0-9_./@+-]*)
    echo "Could not identify exactly one bundled Codex bwrap in the copied Node installation." >&2
    exit 1
    ;;
esac
if [ ! -x "$staging/runtime$bwrap" ]; then
  echo "The copied Codex bwrap is not executable." >&2
  exit 1
fi
install -d -m 0755 "$staging/runtime/codex-bin"
ln -s -- "..$bwrap" "$staging/runtime/codex-bin/bwrap"
profile=$staging/symphonai-eval-codex-bwrap
cat > "$profile" <<PROFILE
abi <abi/4.0>,
profile symphonai-eval-codex-bwrap "$toolchain$bwrap" flags=(unconfined) {
  userns,
}
PROFILE
as_operator() {
  runuser -u "$owner" -- /usr/bin/env -i HOME="$staging/home" PATH="$bin:$PATH" "$@"
}
if [ "$(as_operator "$bin/node" -p 'process.versions.node.split(".")[0]')" != 24 ]; then
  echo "Select Node 24 before running setup." >&2
  exit 1
fi
pin=$(as_operator "$bin/node" -p 'require(process.argv[1]).engines.dsh' "$repo/bundle/package.json")
if ! checkout_version=$(as_operator "$repo/node_modules/.bin/dsh" --version) || [ "$checkout_version" != "$pin" ]; then
  echo "The checkout's Harness CLI does not match the bundle pin ($pin). Run pnpm install --frozen-lockfile from the checkout and retry." >&2
  exit 1
fi
as_operator "$bin/node" - "$repo/node_modules" "$staging/runtime/harness/node_modules" <<'JS'
const { cpSync, lstatSync, realpathSync, symlinkSync } = require("node:fs")
const { dirname, join, relative, sep } = require("node:path")
const source = realpathSync(process.argv[2])
const target = process.argv[3]
const links = []
cpSync(source, target, {
  recursive: true,
  filter(from, to) {
    if (!lstatSync(from).isSymbolicLink()) return true
    let destination
    try {
      destination = relative(source, realpathSync(from))
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) return false
      throw error
    }
    if (destination !== ".." && !destination.startsWith(".." + sep)) {
      links.push([relative(dirname(to), join(target, destination)) || ".", to])
    }
    return false
  },
})
for (const [destination, link] of links) symlinkSync(destination, link)
JS
install -d -m 0755 "$staging/runtime/harness/bin"
harness=$staging/runtime/harness/bin/dsh
cat > "$harness" <<'SH'
#!/bin/sh
bin=$(/usr/bin/dirname "$0")
exec "$bin/../../node/bin/node" "$bin/../node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"
SH
chmod 0755 "$harness"
if ! copied_version=$(as_operator "$harness" --version) || [ "$copied_version" != "$pin" ]; then
  echo "The copied Harness CLI does not match the bundle pin ($pin)." >&2
  exit 1
fi
versions=$(as_operator "$here/check.sh" versions "$staging/runtime")
chown -hR root:root "$staging/runtime"
chmod -R a-s,a+rX,go-w "$staging/runtime"

apt-get install -y --no-install-recommends acl apparmor curl nftables tinyproxy-bin
owner_uid=$(id -u "$owner")
owner_gid=$(id -g "$owner")
install -d -m 0755 "$install_dir" "$work_dir"
if [ -f /etc/systemd/system/symphonai-eval-view.service ]; then
  systemctl disable --now symphonai-eval-view.service
fi
if mountpoint -q "$work_dir/view"; then
  echo "Unmount the previous shared evaluator view before setting up per-arm views." >&2
  exit 1
fi
install -d -m 0755 "$work_dir/view"

users=''
uids=''
views=''
for arm in $arms; do
  user=eval-$arm
  arm_dir=$work_dir/$arm
  view=$work_dir/view/$arm
  if ! id "$user" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir "$arm_dir" --shell /usr/sbin/nologin "$user"
  fi
  if [ "$(getent passwd "$user" | cut -d: -f6,7)" != "$arm_dir:/usr/sbin/nologin" ]; then
    echo "The account $user already exists with a different home or shell." >&2
    exit 1
  fi
  arm_uid=$(id -u "$user")
  arm_gid=$(id -g "$user")
  case ",0,$owner_uid,$uids," in
    *,"$arm_uid",*) echo "The account $user must have a dedicated UID." >&2; exit 1 ;;
  esac
  users=${users:+$users,}$user
  uids=${uids:+$uids,}$arm_uid
  unit=symphonai-eval-view-$arm.service
  views="$views $unit"
  for hidden in "$owner_home/symphonai-eval" "$owner_home/symphonai-eval-tools" "$repo"; do
    if [ -d "$hidden" ]; then setfacl -n -m "u:$user:---" "$(realpath -- "$hidden")"; fi
  done
  install -d -m 0700 -o "$user" -g "$arm_gid" "$arm_dir"
  if ! mountpoint -q "$view"; then install -d -m 0700 "$view"; fi
  cat > "/etc/systemd/system/$unit" <<UNIT
[Unit]
Description=Evaluator view of $arm files
RequiresMountsFor=$arm_dir

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/mount --bind -o "nosuid,nodev,X-mount.idmap=u:$arm_uid:$owner_uid:1 g:$arm_gid:$owner_gid:1" $arm_dir $view
ExecStop=/usr/bin/umount $view

[Install]
WantedBy=multi-user.target
UNIT
done
if [ "$(getent passwd symphonai-eval-arm | cut -d: -f6,7)" = "$work_dir/arm:/usr/sbin/nologin" ]; then
  legacy_uid=$(id -u symphonai-eval-arm)
  case ",0,$owner_uid,$uids," in
    *,"$legacy_uid",*) echo "The previous shared arm account must have a dedicated UID." >&2; exit 1 ;;
  esac
  uids="$uids,$legacy_uid"
fi

install -m 0755 "$here/run-arm" "$here/check.sh" "$install_dir/"
install -m 0644 "$here/control.mjs" "$install_dir/"
install -m 0644 "$here/allowlist" "$here/tinyproxy.conf" "$install_dir/"
printf '%s\n' "$toolchain/node/bin/node" "$toolchain/node/bin/claude" "$toolchain/node/bin/codex" \
  "$toolchain/harness/bin/dsh" "$repo" "$owner_home" "$versions" > "$staging/paths"

cat > "$install_dir/egress.nft" <<RULES
add table inet symphonai_eval
flush table inet symphonai_eval
table inet symphonai_eval {
  chain output {
    type filter hook output priority -10; policy accept;
    meta skuid { $uids } oifname != "lo" reject
    meta skuid { $uids } udp dport 53 reject
    meta skuid { $uids } tcp dport 53 reject
  }
}
RULES

cat > /etc/systemd/system/symphonai-eval-firewall.service <<UNIT
[Unit]
Description=SymphonAI evaluation arm egress
After=nftables.service ufw.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f $install_dir/egress.nft

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/symphonai-eval-proxy.service <<UNIT
[Unit]
Description=SymphonAI evaluation allowlist proxy
Requires=symphonai-eval-firewall.service
After=symphonai-eval-firewall.service network.target

[Service]
DynamicUser=yes
RuntimeDirectory=symphonai-eval-proxy
ExecStart=/usr/bin/tinyproxy -d -c $install_dir/tinyproxy.conf
Restart=on-failure

[Install]
WantedBy=multi-user.target
UNIT
/usr/sbin/nft -c -f "$install_dir/egress.nft"
systemctl daemon-reload
systemctl enable symphonai-eval-firewall.service symphonai-eval-proxy.service $views
systemctl restart symphonai-eval-firewall.service
systemctl restart symphonai-eval-proxy.service $views
for arm in $arms; do
  test "$(stat -c '%u:%g' "$work_dir/view/$arm")" = "$owner_uid:$owner_gid"
done

umask 077
sudoers=$staging/sudoers
cat > "$sudoers" <<RULES
Cmnd_Alias SYMPHONAI_EVAL_ARM = $install_dir/run-arm
Defaults!SYMPHONAI_EVAL_ARM !use_pty
$owner ALL=($users) NOPASSWD: NOSETENV: SYMPHONAI_EVAL_ARM
RULES
visudo -cf "$sudoers"
if [ -e "$toolchain" ]; then mv -T -- "$toolchain" "$staging/previous"; fi
if ! mv -T -- "$staging/runtime" "$toolchain"; then
  if [ -e "$staging/previous" ]; then mv -T -- "$staging/previous" "$toolchain"; fi
  exit 1
fi
if ! apparmor_parser -r "$profile"; then
  mv -T -- "$toolchain" "$staging/runtime"
  if [ -e "$staging/previous" ]; then mv -T -- "$staging/previous" "$toolchain"; fi
  exit 1
fi
install -m 0644 "$profile" /etc/apparmor.d/symphonai-eval-codex-bwrap
install -m 0644 "$staging/paths" "$install_dir/paths"
install -m 0440 "$sudoers" /etc/sudoers.d/symphonai-eval-arm
