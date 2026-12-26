#!/usr/bin/env bash
# Runs the Intercord TURN relay and the private link to the SFU behind it.
#
#   link-up    create the link, the SFU's network namespace and the firewall (root)
#   firewall   load the firewall table again (root)
#   link-down  remove all of it (root)
#   serve      write coturn's configuration and become coturn (relay user)
#
#   host: icturn0, LINK+1  <--- veth --->  icsfu0, LINK+2 :netns intercord-sfu
#
# The SFU has no other network. The firewall lets one user on this host send UDP
# to it, the one coturn runs as, and never forwards a packet either way.
set -euo pipefail

netns=intercord-sfu
user=${INTERCORD_TURN_USER:-intercord-turn}
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")

fail() { echo "intercord-turn: $*" >&2; exit 1; }

ipv4() {
    local IFS=. part parts
    [[ $1 =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
    read -ra parts <<<"$1"
    for part in "${parts[@]}"; do [[ $part =~ ^(0|[1-9][0-9]*)$ ]] && (( part <= 255 )) || return 1; done
}

# INTERCORD_TURN_LINK is the first address of a private /30.
link=${INTERCORD_TURN_LINK:-}
ipv4 "$link" && [[ $link =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]] && (( ${link##*.} % 4 == 0 )) ||
    fail 'INTERCORD_TURN_LINK must be the first address of a private /30, such as 10.213.77.0'
relay=${link%.*}.$(( ${link##*.} + 1 ))
sfu=${link%.*}.$(( ${link##*.} + 2 ))

firewall() {
    local uid
    uid=$(id -u -- "$user") || fail "there is no user $user"
    # One transaction, so there is no moment without rules.
    nft -f - <<NFT
table inet intercord_turn
delete table inet intercord_turn
table inet intercord_turn {
    chain output {
        type filter hook output priority filter; policy accept;
        oifname "icturn0" meta skuid $uid ip saddr $relay ip daddr $sfu meta l4proto udp accept
        oifname "icturn0" drop
        ip daddr $sfu drop
    }
    chain input {
        type filter hook input priority filter; policy accept;
        iifname "icturn0" ip saddr $sfu ip daddr $relay udp dport 50000-50399 accept
        iifname "icturn0" drop
        ip daddr $relay drop
        ip saddr $sfu drop
    }
    chain forward {
        type filter hook forward priority filter; policy accept;
        iifname "icturn0" drop
        oifname "icturn0" drop
        ip daddr { $relay, $sfu } drop
    }
}
NFT
}

link_down() {
    ip netns delete "$netns" 2>/dev/null || true
    ip link delete icturn0 2>/dev/null || true
    nft delete table inet intercord_turn 2>/dev/null || true
}

link_up() {
    link_down
    trap link_down ERR
    firewall
    ip netns add "$netns"
    ip link add icturn0 type veth peer name icsfu0 netns "$netns"
    ip link set icturn0 addrgenmode none
    ip -n "$netns" link set icsfu0 addrgenmode none
    ip address add "$relay/30" dev icturn0
    ip -n "$netns" address add "$sfu/30" dev icsfu0
    ip -n "$netns" link set lo up
    ip -n "$netns" link set icsfu0 up
    ip link set icturn0 up
}

serve() {
    local conf=${RUNTIME_DIRECTORY:?}/turnserver.conf secret address label
    local cert=${INTERCORD_TURN_CERT:-} key=${INTERCORD_TURN_KEY:-} realm=${INTERCORD_TURN_REALM:-}
    local -a listen

    secret=$(cat -- "${CREDENTIALS_DIRECTORY:?}/secret") || fail 'the secret is missing'
    [[ $secret =~ ^[0-9a-f]{64}$ && $secret =~ [1-9a-f] ]] || fail 'the secret must be 64 lowercase hex digits'

    (( ${#realm} <= 127 )) && [[ $realm == *.* ]] || fail 'INTERCORD_TURN_REALM must be the DNS name of this relay'
    while IFS= read -r label; do
        [[ $label =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || fail 'INTERCORD_TURN_REALM must be the DNS name of this relay'
    done <<<"${realm//./$'\n'}"

    # Never the wildcard. It would put the listener on the private link too.
    read -ra listen <<<"${INTERCORD_TURN_LISTEN:-}"
    (( ${#listen[@]} )) || fail 'INTERCORD_TURN_LISTEN must name the public addresses of this host'
    for address in "${listen[@]}"; do
        if [[ $address == *:* ]]; then
            [[ $address =~ ^[0-9a-f:]{3,39}$ && $address != :: ]] || fail "$address is not a usable IPv6 address"
        else
            ipv4 "$address" && [[ $address != 0.* && $address != 127.* && $address != "$relay" ]] ||
                fail "$address is not a usable IPv4 address"
        fi
    done

    # Both, or an explicit choice to go without turns: URLs.
    if [[ $cert == none && -z $key ]]; then
        cert=
    else
        [[ $cert == /* && $key == /* && $cert$key != *[[:space:]]* ]] ||
            fail 'INTERCORD_TURN_CERT and INTERCORD_TURN_KEY must be absolute paths, or INTERCORD_TURN_CERT=none'
        [[ -f $cert && -r $cert && -f $key && -r $key ]] || fail 'cannot read the certificate or its key'
    fi

    umask 077
    {
        cat -- "$here/turnserver.conf"
        echo "static-auth-secret=$secret"
        echo "realm=$realm"
        printf 'listening-ip=%s\n' "${listen[@]}"
        echo "relay-ip=$relay"
        echo "allowed-peer-ip=$sfu"
        echo "pidfile=$RUNTIME_DIRECTORY/turnserver.pid"
        if [[ $cert ]]; then printf 'cert=%s\npkey=%s\n' "$cert" "$key"; else echo no-tls; fi
    } >"$conf"

    # Coturn only warns about a configuration it cannot read. The option here
    # keeps that case closed as well.
    exec "$here/turnserver" -c "$conf" --use-auth-secret
}

case ${1:-} in
    link-up) link_up ;;
    link-down) link_down ;;
    firewall) firewall ;;
    serve) serve ;;
    *) fail 'usage: intercord-turn.sh link-up | link-down | firewall | serve' ;;
esac
