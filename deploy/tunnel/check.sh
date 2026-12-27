#!/usr/bin/env bash
# Run by intercord-tunnel.service as root, before each start.
set -euo pipefail

opened=/run/intercord-tunnel-opened

case ${1:-} in
again)
    # systemd tries a failed start again by itself. A tunnel that never opened
    # must not open later, when nobody expects it any more. One that was open
    # may come back after a crash, and so may one that opens at each boot.
    if [[ $(systemctl show -p NRestarts --value intercord-tunnel) == 0 ]]; then
        rm -f "$opened"
    elif [[ ! -e $opened && $(systemctl is-enabled intercord-tunnel) != enabled ]]; then
        echo 'The tunnel stays closed, because it could not open. Repair it and start it again.' >&2
        # Ends the attempts of systemd, too.
        systemctl stop --no-block intercord-tunnel
        exit 1
    fi
    ;;
web)
    # Somebody can have changed this since the web server was set up.
    if (($(</proc/sys/net/ipv4/ip_unprivileged_port_start) <= 418)); then
        echo 'The tunnel stays closed, because every user of this machine may use port 418 and could take the place of the web server. Set net.ipv4.ip_unprivileged_port_start to 1024 first.' >&2
        exit 1
    fi
    # The program that listens must be the web server of the unit itself.
    for _ in {1..20}; do
        pid=$(systemctl show -p MainPID --value intercord-web)
        if [[ $pid != 0 ]] && ss -Hltnp 'src 127.0.0.1 and sport = :418' | grep -F "pid=$pid," >/dev/null; then exit 0; fi
        sleep 0.5
    done
    echo 'The web server does not listen on 127.0.0.1:418. Set it up with "intercord-web.sh behind" and start it first: systemctl start intercord-web' >&2
    exit 1
    ;;
*) exit 1 ;;
esac
