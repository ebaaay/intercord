#!/usr/bin/env bash
# Set up or remove the tunnel. Run as root. See README.md in this folder.
set -euo pipefail

unit=/etc/systemd/system/intercord-tunnel.service
etc=/etc/intercord-tunnel
opt=/opt/intercord-tunnel

fail() { echo "$*" >&2; exit 1; }
usage() {
    fail 'Usage: intercord-tunnel.sh COMMAND
  install CLOUDFLARED [MINUTES]   copy this cloudflared and set up the unit. With
                                  MINUTES, the tunnel closes by itself after each
                                  start and does not open again
  token                           read the token of the tunnel from the terminal
                                  or standard input and save it
  remove                          remove the tunnel and its token from this machine'
}
[[ $EUID == 0 ]] || fail 'Run this as root.'
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")

# The unit keeps the tunnel away from private addresses, but the name server of
# this machine often has one.
name_servers() {
    local word address rest allowed=''
    [[ -r /etc/resolv.conf ]] || return 0
    while read -r word address rest; do
        address=${address%%%*}
        [[ $word == nameserver && $address =~ ^[0-9a-fA-F:.]+$ ]] || continue
        case $address in
        169.254.* | 168.63.129.16)
            echo "The tunnel does not use the name server $address, because cloud providers hand out credentials of the machine there. Set another one if the tunnel does not open." >&2
            ;;
        *) allowed+=" $address" ;;
        esac
    done </etc/resolv.conf
    printf '[Service]\nIPAddressAllow=%s\n' "${allowed# }"
}

case ${1:-} in
install)
    (($# == 2 || $# == 3)) || usage
    [[ -x $2 ]] || fail "$2 is not a program."
    [[ -e /etc/systemd/system/intercord-web.service ]] || fail 'Set up the web server first, with intercord-web.sh behind. The tunnel never runs without it.'
    [[ -z ${3:-} || ( $3 =~ ^[1-9][0-9]{0,4}$ ) ]] || fail 'MINUTES must be a whole number.'
    command -v ss >/dev/null || fail 'ss is needed. Install the package iproute2.'
    # New settings, above all a missing time limit, would apply to an open tunnel.
    case $(systemctl show -p ActiveState --value intercord-tunnel) in
    inactive | failed) ;;
    *) fail 'The tunnel is open. Close it first with: systemctl stop intercord-tunnel. Nothing was changed.' ;;
    esac
    "$2" tunnel run --help 2>&1 | grep -F -- --token-file >/dev/null || fail 'This cloudflared is too old. It must know --token-file.'
    umask 022
    install -d -m 755 "$opt" "$unit.d"
    install -m 755 "$2" "$opt/cloudflared"
    install -m 755 "$here/check.sh" "$opt/"
    if [[ -n ${3:-} && -e $unit ]]; then systemctl disable --quiet intercord-tunnel 2>/dev/null || true; fi
    install -m 644 "$here/../intercord-tunnel.service" "$unit"
    # An empty value would take back the addresses of the unit itself.
    name_servers | sed '/=$/d' >"$unit.d/name-servers.conf"
    rm -f -- "$unit.d/limit.conf"
    if [[ -n ${3:-} ]]; then
        # systemd counts the end of the time as a failure, so a restart would
        # open the tunnel again.
        printf '[Service]\nRuntimeMaxSec=%smin\nRestart=no\n' "$3" >"$unit.d/limit.conf"
        # Each boot would open it again with new time, so it cannot be enabled.
        sed -i '/^\[Install\]/,$d' "$unit"
    fi
    systemctl daemon-reload
    echo "Installed. ${3:+It closes $3 minutes after each start and never opens by itself. }It is closed now."
    ;;
token)
    (($# == 1)) || usage
    [[ -e $unit ]] || fail 'Run intercord-tunnel.sh install first.'
    [[ ! -t 0 ]] || echo 'Paste the token. It is not shown.' >&2
    IFS= read -rs token || [[ -n $token ]] || fail 'There was no token.'
    # Three fields in base64. Never show what was wrong with it.
    [[ $token =~ ^[A-Za-z0-9+/=_-]{80,2000}$ ]] || fail 'This is not a tunnel token. Nothing was saved.'
    install -d -m 700 "$etc"
    (umask 377 && printf %s "$token" >"$etc/.new")
    mv -f "$etc/.new" "$etc/token"
    unset token
    echo 'Saved. Open the tunnel with: systemctl start intercord-tunnel'
    ;;
remove)
    (($# == 1)) || usage
    # Also when somebody has deleted the unit file while it runs.
    systemctl stop intercord-tunnel 2>/dev/null || true
    if systemctl is-active --quiet intercord-tunnel; then fail 'The tunnel does not close. Nothing was removed.'; fi
    [[ ! -e $unit ]] || systemctl disable --quiet intercord-tunnel 2>/dev/null || true
    rm -f -- "$unit"
    rm -rf -- /etc/systemd/system/intercord-tunnel.service.d /etc/intercord-tunnel /opt/intercord-tunnel /run/intercord-tunnel-opened
    systemctl daemon-reload
    systemctl reset-failed intercord-tunnel 2>/dev/null || true
    echo 'Removed the tunnel from this machine. Delete it at your provider too, so that its token is worth nothing.'
    ;;
*) usage ;;
esac
