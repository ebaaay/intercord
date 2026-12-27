#!/usr/bin/env bash
# Set up or remove the web server in front of the sign-in service, a community
# host or both. Run as root. See README.md in this folder.
set -euo pipefail

unit=/etc/systemd/system/intercord-web.service
etc=/etc/intercord-web
keys=/run/intercord-web-keys

fail() { echo "$*" >&2; exit 1; }
usage() {
    fail 'Usage: intercord-web.sh COMMAND
  public [sign-in=NAME] [community=NAME]
        answer on port 443 with the certificates in /etc/letsencrypt/live/NAME
  behind HEADER [sign-in=NAME] [community=NAME]
        answer on 127.0.0.1:418, behind a tunnel or web server on this machine
        that puts the address of the client into HEADER, such as
        CF-Connecting-IP or X-Real-IP
  remove
        remove the web server and its settings. Certificates stay'
}
[[ $EUID == 0 ]] || fail 'Run this as root.'
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")

# systemd copies the certificates at each start and reload, so that the user of
# nginx needs no other access. The folder belongs to root, so nginx cannot put a
# link into it.
certificates() { # NAME:FILE...
    local item action
    echo '[Service]'
    (($#)) || return 0
    echo 'ExecReload='
    for action in ExecStartPre ExecReload; do
        echo "$action=+/usr/bin/install -d -g intercord-web -m 750 $keys"
        for item in "$@"; do echo "$action=+/usr/bin/install -g intercord-web -m 440 ${item#*:} $keys/${item%%:*}"; done
    done
    # shellcheck disable=SC2016 # systemd fills this in.
    echo 'ExecReload=+/usr/bin/kill -HUP $MAINPID'
    echo "ExecStopPost=+/usr/bin/rm -rf $keys"
}

setup() {
    local mode=$1 header=$2 listen reject scheme client servers='' copies='' groups='' used=' ' text name part service certificate other
    shift 2
    (($#)) || usage
    command -v /usr/sbin/nginx >/dev/null || fail 'nginx is needed. Install the package nginx-light or nginx.'
    if [[ $mode == public ]]; then
        listen='443 ssl' reject='ssl_reject_handshake on;' scheme=''
        client='ssl_protocols TLSv1.2 TLSv1.3;'
        other=$(ss -Hltnp 'sport = :443' | grep -vF "pid=$(systemctl show -p MainPID --value intercord-web)," || true)
        [[ -z $other ]] || fail "Another program already uses port 443. Stop it first: $(sed -n 's/.*users:(("\([^"]*\)".*/\1/p' <<<"$other" | sort -u | tr '\n' ' ')"
    else
        [[ $header =~ ^[A-Za-z][A-Za-z0-9-]{1,40}$ ]] || fail 'HEADER must be the name of a header, such as CF-Connecting-IP.'
        listen=127.0.0.1:418 reject=''
        # Only root gives out ports below 1024. Any user could take another one
        # while nginx is stopped, and would receive all requests.
        [[ $(</proc/sys/net/ipv4/ip_unprivileged_port_start) -gt 418 ]] ||
            fail 'Every user of this machine may use port 418, so another program could take the place of the web server. Set net.ipv4.ip_unprivileged_port_start to 1024 first.'
        # Whoever forwards here says whether the client came over HTTPS.
        scheme='if ($http_x_forwarded_proto != https) { return 404; }'
        client="set_real_ip_from 127.0.0.1; real_ip_header $header;"
    fi
    for part in "$@"; do
        name=${part#*=}
        [[ $name =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$ && ${#name} -le 253 ]] ||
            fail "$name is not a name such as community.example."
        case $part in
        sign-in=*) text=$(<"$here/sign-in.conf") part=sign-in service=intercord-id ;;
        community=*) text=$(<"$here/community.conf") part=community service=intercord-host ;;
        *) usage ;;
        esac
        [[ $used != *" $name "* && $used != *" $part "* ]] || fail 'Give each part once, with its own name.'
        used+="$name $part "
        # The group may enter the folder with the socket of the service.
        getent group $service >/dev/null || fail "Install the part for $part on this machine first."
        groups+="$service "
        certificate=''
        if [[ $mode == public ]]; then
            [[ -r /etc/letsencrypt/live/$name/privkey.pem ]] || fail "There is no certificate in /etc/letsencrypt/live/$name."
            copies+="$part-cert:/etc/letsencrypt/live/$name/fullchain.pem $part-key:/etc/letsencrypt/live/$name/privkey.pem "
            certificate="ssl_certificate $keys/$part-cert; ssl_certificate_key $keys/$part-key;"
        fi
        text=${text//@NAME@/$name} text=${text//@PATTERN@/${name//./\\.}}
        servers+=${text//@CERTIFICATE@/$certificate}$'\n'
    done
    text=$(<"$here/nginx.conf")
    text=${text//@SERVERS@/$servers} text=${text//@CLIENT@/$client} text=${text//@REJECT@/$reject}
    text=${text//@SCHEME@/$scheme} text=${text//@LISTEN@/$listen}
    # IPv6 as well when the machine is reached directly.
    if [[ $mode == public && -e /proc/net/if_inet6 ]]; then
        text=${text//listen 443 ssl default_server;/listen 443 ssl default_server; listen [::]:443 ssl default_server;}
        text=${text//listen 443 ssl;/listen 443 ssl; listen [::]:443 ssl;}
    fi

    # Try it before anything changes, as root and with folders of its own.
    trial=$(mktemp -d)
    trap 'rm -rf -- "${trial:?}"' EXIT
    tried=${text//\/var\/cache\/intercord-web/$trial}
    tried=${tried//\/run\/intercord-web\//$trial\/}
    for part in "$@"; do
        tried=${tried//$keys\/${part%%=*}-cert/\/etc\/letsencrypt\/live\/${part#*=}\/fullchain.pem}
        tried=${tried//$keys\/${part%%=*}-key/\/etc\/letsencrypt\/live\/${part#*=}\/privkey.pem}
    done
    printf '%s\n' "$tried" >"$trial/nginx.conf"
    /usr/sbin/nginx -t -q -e stderr -c "$trial/nginx.conf" || fail 'nginx does not accept these settings. Nothing was changed.'

    getent passwd intercord-web >/dev/null ||
        useradd --system --no-create-home --home-dir / --shell /usr/sbin/nologin intercord-web
    umask 022
    install -d -m 755 "$etc" "$unit.d"
    [[ ! -e $etc/nginx.conf ]] || cp -p "$etc/nginx.conf" "$etc/nginx.conf.before"
    printf '%s\n' "$text" >"$etc/nginx.conf"
    # shellcheck disable=SC2086 # Several words.
    certificates $copies >"$unit.d/certificates.conf"
    printf '[Service]\nSupplementaryGroups=%s\n' "$groups" >"$unit.d/services.conf"
    install -m 644 "$here/../intercord-web.service" "$unit"
    systemctl daemon-reload
    if systemctl is-active --quiet intercord-web; then
        systemctl restart intercord-web
        sleep 1
        systemctl is-active --quiet intercord-web ||
            fail "It does not start. See: journalctl -u intercord-web. The settings before are in $etc/nginx.conf.before"
        echo 'Restarted the web server.'
    else
        echo 'Set up. Start it with: systemctl enable --now intercord-web'
    fi
}

case ${1:-} in
public) setup public '' "${@:2}" ;;
behind)
    (($# >= 3)) || usage
    setup behind "${@:2}"
    ;;
remove)
    (($# == 1)) || usage
    # Also when somebody has deleted the unit file while it runs.
    systemctl stop intercord-web 2>/dev/null || true
    if systemctl is-active --quiet intercord-web; then fail 'The web server does not stop. Nothing was removed.'; fi
    [[ ! -e $unit ]] || systemctl disable intercord-web
    rm -f -- "$unit"
    rm -rf -- /etc/systemd/system/intercord-web.service.d /etc/intercord-web /var/cache/intercord-web /run/intercord-web-keys
    systemctl daemon-reload
    systemctl reset-failed intercord-web 2>/dev/null || true
    if getent passwd intercord-web >/dev/null; then userdel intercord-web; fi
    echo 'Removed the web server. The services behind it and the certificates are unchanged.'
    ;;
*) usage ;;
esac
