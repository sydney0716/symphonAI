FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session openssh-server caddy ca-certificates curl git python3 sudo xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash fixture \
 && passwd -d fixture \
 && printf '%s\n' 'fixture ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/fixture \
 && chmod 0440 /etc/sudoers.d/fixture \
 && rm -f /etc/ssh/ssh_host_* \
 && systemctl enable ssh caddy
COPY Caddyfile /etc/caddy/Caddyfile
COPY fixture-init /usr/local/bin/fixture-init
STOPSIGNAL SIGRTMIN+3
ENTRYPOINT ["/usr/local/bin/fixture-init"]
