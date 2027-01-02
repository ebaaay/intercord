#!/usr/bin/env bash
# Installs the voice service (SFU) beside a community host and its TURN relay, as
# docs/voice-turn.md describes. It opens no port and starts nothing by itself.
set -euo pipefail

unit=/etc/systemd/system/intercord-sfu.service
opt=/opt/intercord-sfu
etc=/etc/intercord-sfu
host=/etc/intercord-host/host.env
turn=/etc/intercord-turn/turn.env
gateway=/opt/intercord-host/current/gateway/bin/intercord_host

fail() { echo "$*" >&2; exit 1; }
usage() {
    fail 'Usage: intercord-sfu.sh COMMAND
  install PROGRAM   copy a built intercord-sfu, and make its user and settings from
                    those of the community host and the relay. Also after a change
                    of the community, its keys or the private link
  remove            remove the service, its settings and its user'
}
[[ $EUID == 0 ]] || fail 'Run this as root.'
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
setting() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

# The gateway works it out from its own key, which stays with it. The public half
# is no secret, but whoever can change it can let anybody into a call.
public_key() {
    # shellcheck disable=SC2016 # For Elixir.
    (cd / && setpriv --reuid=intercord-host --regid=intercord-host --clear-groups --no-new-privs env -i \
        PATH=/usr/bin:/bin LANG=C.UTF-8 RELEASE_DISTRIBUTION=none RELEASE_MODE=embedded ERL_CRASH_DUMP=/dev/null \
        INTERCORD_ORIGIN="$1" INTERCORD_COMMUNITY_ID="$2" "$gateway" eval '
            config = %{origin: System.fetch_env!("INTERCORD_ORIGIN"), community: System.fetch_env!("INTERCORD_COMMUNITY_ID"),
              key: <<_::256>> = File.read!("/etc/intercord-host/member-key")}
            IO.puts(Base.url_encode64(Intercord.Gateway.VoiceGrant.public_key(config), padding: false))')
}

install_sfu() {
    local origin community link key uid
    [[ -f $1 && -x $1 ]] || fail "$1 is not a built program."
    [[ -r $host && -x $gateway ]] || fail 'Set up the community on this machine first, see deploy/host/README.md.'
    [[ -r $turn ]] || fail 'Set up the relay on this machine first, see docs/voice-turn.md.'
    origin=$(setting "$host" INTERCORD_ORIGIN) community=$(setting "$host" INTERCORD_COMMUNITY_ID)
    [[ $origin =~ ^https://[a-z0-9.-]+$ && $community =~ ^[a-z0-9-]+$ ]] || fail "There is no community in $host."
    link=$(setting "$turn" INTERCORD_TURN_LINK)
    [[ $link =~ ^[0-9]+(\.[0-9]+){3}$ && $((${link##*.} % 4)) == 0 ]] || fail "INTERCORD_TURN_LINK in $turn is not the first address of a /30."
    key=$(public_key "$origin" "$community")
    [[ $key =~ ^[A-Za-z0-9_-]{43}$ ]] || fail 'The gateway did not say its public key. Nothing was changed.'

    getent group intercord-voice >/dev/null || groupadd --system intercord-voice
    getent passwd intercord-sfu >/dev/null ||
        useradd --system --no-create-home --home-dir / --shell /usr/sbin/nologin -g intercord-voice intercord-sfu
    # It may enter the folder of the socket, and nothing else belongs to the group.
    usermod -aG intercord-voice intercord-host
    uid=$(id -u intercord-host)
    umask 022
    install -d -m 755 "$opt" "$etc"
    install -m 755 "$1" "$opt/.new"
    mv -f "$opt/.new" "$opt/intercord-sfu"
    cat >"$etc/.new" <<JSON
{
  "version": 1,
  "socket": "/run/intercord-sfu/control.sock",
  "gateway_uid": $uid,
  "media": "${link%.*}.$((${link##*.} + 2)):3479",
  "relay": "${link%.*}.$((${link##*.} + 1))",
  "communities": [{"origin": "$origin", "community": "$community", "public_key": "$key"}]
}
JSON
    mv -f "$etc/.new" "$etc/config.json"
    install -m 644 "$here/../intercord-sfu.service" "$unit"
    systemctl daemon-reload
    if systemctl is-active --quiet intercord-sfu; then
        systemctl restart intercord-sfu
        echo 'Restarted the voice service. Calls ended, and the apps come back by themselves.'
    else
        echo 'Installed. Start it with: systemctl enable --now intercord-sfu'
    fi
}

remove_sfu() {
    systemctl disable --now intercord-sfu 2>/dev/null || true
    rm -f -- "$unit"
    systemctl daemon-reload
    rm -rf --one-file-system -- "$opt" "$etc"
    if getent passwd intercord-sfu >/dev/null; then userdel intercord-sfu; fi
    if getent group intercord-voice >/dev/null; then groupdel intercord-voice; fi
    echo 'Removed the voice service.'
}

case "${1:-} $#" in
'install 2') install_sfu "$2" ;;
'remove 1') remove_sfu ;;
*) usage ;;
esac
