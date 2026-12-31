#!/usr/bin/env bash
# Runs a test of deploy/ in an unprivileged Debian 13 container, made the way
# Proxmox makes one with "nesting": its own user IDs, a generated AppArmor
# profile, 2 cores and 3 GB. For a disposable hosted runner with sudo.
#   deploy/lib/test/container.sh COMMAND...
# The checkout is at the same path inside, and so is every folder that is named
# in CONTAINER_FOLDERS, separated by colons.
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
    echo 'Run this on a hosted runner. It installs LXC.' >&2
    exit 1
fi
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../../..")

if sudo test -e /var/lib/lxc/intercord; then echo 'There is a container already.' >&2; exit 1; fi
# A download that hangs would otherwise use up the time of the whole run and say
# nothing.
twice() { # WHAT COMMAND...
    local try
    for try in 1 2; do
        echo "== $1"
        if "${@:2}" >/dev/null; then return; fi
        echo "No success, try $try of 2." >&2
    done
    return 1
}
packages='dpkg --configure -a
    timeout -k 10 90 apt-get update -qq
    DEBIAN_FRONTEND=noninteractive timeout -k 10 180 apt-get install -qq -y'
twice 'install LXC' sudo sh -ec "$packages lxc uidmap"
for file in /etc/subuid /etc/subgid; do
    grep -q '^root:100000:65536$' $file || echo root:100000:65536 | sudo tee -a $file >/dev/null
done
sudo systemctl start lxc-net
# Docker on the runner blocks everything that is forwarded.
for way in -i -o; do sudo iptables -I FORWARD $way lxcbr0 -j ACCEPT; done
sudo tee /etc/lxc/intercord.conf >/dev/null <<'CONF'
lxc.net.0.type = veth
lxc.net.0.link = lxcbr0
lxc.net.0.flags = up
lxc.idmap = u 0 100000 65536
lxc.idmap = g 0 100000 65536
lxc.apparmor.profile = generated
lxc.apparmor.allow_nesting = 1
lxc.cgroup2.memory.max = 3221225472
lxc.cgroup2.cpuset.cpus = 0-1
CONF
twice 'get the image of Debian 13' sudo sh -ec 'rm -rf /var/lib/lxc/intercord
    timeout -k 10 120 lxc-create -n intercord -f /etc/lxc/intercord.conf -t download -- \
        -d debian -r trixie -a amd64'
sudo chmod 755 /var/lib/lxc /var/lib/lxc/intercord

inside=/var/lib/lxc/intercord/rootfs
# This image switches parts of every service's sandbox off, for containers
# without nesting. Proxmox's own templates do not.
sudo rm "$inside/etc/systemd/system-generators/lxc"
IFS=: read -ra folders <<<"${CONTAINER_FOLDERS:-}"
for folder in "$root" "${folders[@]}"; do
    [[ -n $folder ]] || continue
    sudo mkdir -p "$inside$folder"
    sudo cp -a "$folder/." "$inside$folder/"
    # Root inside is another user outside.
    sudo chown -R 100000:100000 "$inside$folder"
    parent=$(dirname "$folder")
    while [[ $parent != / ]]; do
        sudo chown 100000:100000 "$inside$parent"
        parent=$(dirname "$parent")
    done
    sudo chmod -R a+rX "$inside$folder"
done

in_container() {
    sudo lxc-attach -n intercord --clear-env -v RUNNER_ENVIRONMENT=github-hosted -v SUDO_USER=runner -v HOME=/root \
        -v "PATH=${CONTAINER_PATH:+$CONTAINER_PATH:}/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" -- "$@"
}
sudo lxc-start -n intercord
online() { in_container timeout 5 bash -c ': >/dev/tcp/deb.debian.org/80' 2>/dev/null; }
for _ in {1..60}; do if online; then break; fi; sleep 1; done
online || { echo 'The container has no network.' >&2; exit 1; }
twice 'install packages in the container' in_container sh -ec "$packages \
    bsdutils ca-certificates curl iproute2 nginx openssl procps python3 util-linux xxd"
in_container sh -ec 'systemctl disable --now nginx >/dev/null 2>&1
    useradd -M -s /bin/bash runner
    mkdir -p /home/runner
    chown runner /home/runner
    . /etc/os-release
    echo "$PRETTY_NAME in $(systemd-detect-virt), $(systemctl --version | head -1)"'
cd /
in_container sh -c "cd '$root' && exec \"\$@\"" sh "$@"
