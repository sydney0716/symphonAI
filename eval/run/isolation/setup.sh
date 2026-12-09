#!/bin/sh
set -eu

export PATH=/usr/sbin:/usr/bin:/sbin:/bin
arm=symphonai-eval-arm
install_dir=/usr/local/lib/symphonai-eval-isolation
work_dir=/var/lib/symphonai-eval
owner=${SUDO_USER:-}
if [ "$(id -u)" -ne 0 ] || [ -z "$owner" ] || [ "$owner" = root ] || [ "$#" -ne 4 ]; then
  echo "Usage: sudo $0 /absolute/node /absolute/claude /absolute/codex /absolute/dsh" >&2
  exit 1
fi
case "$owner" in *[!a-zA-Z0-9_-]*) exit 1 ;; esac
for program in "$@"; do
  case "$program" in /*) test -f "$program" && test -x "$program" ;; *) exit 1 ;; esac
done
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
repo=$(CDPATH= cd -- "$here/../../.." && pwd -P)
owner_home=$(getent passwd "$owner" | cut -d: -f6)
test -d "$owner_home"

apt-get install -y --no-install-recommends acl curl nftables tinyproxy-bin
if ! id "$arm" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir "$work_dir/arm" --shell /usr/sbin/nologin "$arm"
fi
arm_uid=$(id -u "$arm")
arm_gid=$(id -g "$arm")
owner_uid=$(id -u "$owner")
owner_gid=$(id -g "$owner")
for hidden in "$owner_home/symphonai-eval" "$owner_home/symphonai-eval-tools" "$repo"; do
  if [ -d "$hidden" ]; then setfacl -n -m "u:$arm:---" "$(realpath -- "$hidden")"; fi
done
install -d -m 0755 "$install_dir" "$work_dir"
install -d -m 0700 -o "$arm" -g "$arm" "$work_dir/arm"
if ! mountpoint -q "$work_dir/view"; then install -d -m 0700 "$work_dir/view"; fi
install -m 0755 "$here/run-arm" "$here/check.sh" "$install_dir/"
install -m 0644 "$here/control.mjs" "$install_dir/"
install -m 0644 "$here/allowlist" "$here/tinyproxy.conf" "$install_dir/"
printf '%s\n' "$1" "$2" "$3" "$4" "$repo" "$owner_home" > "$install_dir/paths"

cat > "$install_dir/egress.nft" <<RULES
add table inet symphonai_eval
flush table inet symphonai_eval
table inet symphonai_eval {
  chain output {
    type filter hook output priority -10; policy accept;
    meta skuid $arm_uid oifname != "lo" reject
    meta skuid $arm_uid udp dport 53 reject
    meta skuid $arm_uid tcp dport 53 reject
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
cat > /etc/systemd/system/symphonai-eval-view.service <<UNIT
[Unit]
Description=Evaluator view of arm-owned files
RequiresMountsFor=$work_dir/arm

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/mount --bind -o "nosuid,nodev,X-mount.idmap=u:$owner_uid:$arm_uid:1 g:$owner_gid:$arm_gid:1" $work_dir/arm $work_dir/view
ExecStop=/usr/bin/umount $work_dir/view

[Install]
WantedBy=multi-user.target
UNIT

/usr/sbin/nft -c -f "$install_dir/egress.nft"
systemctl daemon-reload
systemctl enable symphonai-eval-firewall.service symphonai-eval-proxy.service symphonai-eval-view.service
systemctl restart symphonai-eval-firewall.service
systemctl restart symphonai-eval-proxy.service symphonai-eval-view.service
test "$(stat -c '%u:%g' "$work_dir/view")" = "$owner_uid:$owner_gid"

umask 077
sudoers=$(mktemp)
trap 'rm -f "$sudoers"' EXIT
cat > "$sudoers" <<RULES
Cmnd_Alias SYMPHONAI_EVAL_ARM = $install_dir/run-arm
Defaults!SYMPHONAI_EVAL_ARM !use_pty
$owner ALL=($arm) NOPASSWD: NOSETENV: SYMPHONAI_EVAL_ARM
RULES
visudo -cf "$sudoers"
install -m 0440 "$sudoers" /etc/sudoers.d/symphonai-eval-arm
