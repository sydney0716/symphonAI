#!/bin/sh
set -eu

export PATH=/usr/sbin:/usr/bin:/sbin:/bin
arms='claude-code codex symphonai-mixed symphonai-deepseek'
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
ExecStart=/usr/bin/mount --bind -o "nosuid,nodev,X-mount.idmap=u:$owner_uid:$arm_uid:1 g:$owner_gid:$arm_gid:1" $arm_dir $view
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
printf '%s\n' "$1" "$2" "$3" "$4" "$repo" "$owner_home" > "$install_dir/paths"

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
sudoers=$(mktemp)
trap 'rm -f "$sudoers"' EXIT
cat > "$sudoers" <<RULES
Cmnd_Alias SYMPHONAI_EVAL_ARM = $install_dir/run-arm
Defaults!SYMPHONAI_EVAL_ARM !use_pty
$owner ALL=($users) NOPASSWD: NOSETENV: SYMPHONAI_EVAL_ARM
RULES
visudo -cf "$sudoers"
install -m 0440 "$sudoers" /etc/sudoers.d/symphonai-eval-arm
