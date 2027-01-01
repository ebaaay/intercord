#!/usr/bin/env bash
# Runs the Intercord TURN relay and the private link to the SFU behind it.
#
#   link-up    create the link, the SFU's network namespace and its guards (root)
#   guard      set the routing rules and the firewall table again (root)
#   link-down  remove all of it, whatever the settings say (root)
#   serve      write coturn's configuration and become coturn (relay user)
#
#   host: icturn0, LINK+1  <--- veth --->  icsfu0, LINK+2 :netns intercord-sfu
#
# Two guards keep everyone but coturn away from the SFU, and each is enough
# without the other:
#   Routing.  Only packets that coturn's user sends have a route to the SFU, and
#             packets of root that carry the relay's address.
#             Without these rules nobody has one.
#   nftables. The same by user, address and protocol. It also limits what the SFU
#             can send back, and the TCP connections of each outside address.
#             Anyone who flushes all tables removes this one.
set -euo pipefail

netns=intercord-sfu
table=7477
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
read_link() {
    link=${INTERCORD_TURN_LINK:-}
    ipv4 "$link" && [[ $link =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]] && (( ${link##*.} % 4 == 0 )) ||
        fail 'INTERCORD_TURN_LINK must be the first address of a private /30, such as 10.213.77.0'
    relay=${link%.*}.$(( ${link##*.} + 1 ))
    sfu=${link%.*}.$(( ${link##*.} + 2 ))
}

remove_rules() {
    local rule
    for rule in "7701 table $table" "7702 table $table" '7703 unreachable' '7704 unreachable'; do
        # shellcheck disable=SC2086
        while ip rule delete pref $rule 2>/dev/null; do :; done
    done
}

guard() {
    local uid
    uid=$(id -u -- "$user") || fail "there is no user $user"

    # "iif lo" means sent by this host. A forwarded packet never matches it.
    remove_rules
    ip rule add pref 7703 to "$link/30" unreachable
    ip rule add pref 7704 iif icturn0 unreachable
    ip rule add pref 7701 iif lo to "$sfu" uidrange "$uid-$uid" table "$table"
    # The kernel's reverse path check asks for the way back to the SFU as root.
    ip rule add pref 7702 iif lo from "$relay" to "$sfu" uidrange 0-0 table "$table"
    ip route replace "$sfu" dev icturn0 src "$relay" table "$table"

    # One transaction, so there is no moment without the table.
    nft -f - <<NFT
table inet intercord_turn
delete table inet intercord_turn
table inet intercord_turn {
    set sources4 { type ipv4_addr; size 65535; flags dynamic; }
    set sources6 { type ipv6_addr; size 65535; flags dynamic; }
    set homes6 { type ipv6_addr; size 65535; flags dynamic; }
    # The open TCP connections of everyone. The unit allows coturn 8192 files and 1 GB.
    # Besides this many, all 800 relays fit, so a call over UDP always finds room.
    set connected { typeof ct id; size 5000; flags dynamic,timeout; timeout 1m; gc-interval 100ms; }
    chain output {
        type filter hook output priority filter; policy accept;
        tcp sport { 3478, 5349 } tcp flags & (fin | rst) != 0 delete @connected { ct id }
        oifname "icturn0" meta skuid $uid ip saddr $relay ip daddr $sfu meta l4proto udp accept
        oifname "icturn0" drop
        # Without the routing rules, packets for the SFU follow the default route.
        ip daddr $sfu drop
    }
    chain input {
        type filter hook input priority filter; policy accept;
        iifname "icturn0" ip saddr $sfu ip daddr $relay udp dport 50000-50999 accept
        iifname "icturn0" drop
        ip daddr $relay drop
        # Idle connections need no password and use up coturn's files and memory.
        # Many members can share one IPv4 address. One host has a whole /64, and one
        # home line often a /56 with 256 of them.
        tcp dport { 3478, 5349 } ct state new add @sources4 { ip saddr ct count over 64 } reject with tcp reset
        tcp dport { 3478, 5349 } ct state new add @sources6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over 64 } reject with tcp reset
        tcp dport { 3478, 5349 } ct state new add @homes6 { ip6 saddr & ffff:ffff:ffff:ff00:: ct count over 256 } reject with tcp reset
        # A connection takes its place when the sender has answered, not with its first
        # packet or a repeated one. Otherwise forged addresses could take all places.
        # Every later packet keeps the place, until either side closes the connection.
        tcp dport { 3478, 5349 } tcp flags & (fin | syn | rst | ack) != syn ct state new reject with tcp reset
        tcp dport { 3478, 5349 } tcp flags & syn != 0 accept
        tcp dport { 3478, 5349 } tcp flags & rst != 0 delete @connected { ct id } accept
        tcp dport { 3478, 5349 } ct state established update @connected { ct id } accept
        tcp dport { 3478, 5349 } ct state established reject with tcp reset
    }
    chain forward {
        type filter hook forward priority filter; policy accept;
        iifname "icturn0" drop
        oifname "icturn0" drop
    }
}
NFT
}

link_down() {
    remove_rules
    ip netns delete "$netns" 2>/dev/null || true
    ip link delete icturn0 2>/dev/null || true
    nft delete table inet intercord_turn 2>/dev/null || true
}

link_up() {
    local used
    link_down
    used=$({ ip route show table all to match "$link/30"; ip route show table all to root "$link/30"; } |
        grep -vE '^((unreachable|blackhole|prohibit|throw) )?(default|0\.0\.0\.0/1|128\.0\.0\.0/1) ' || true)
    [[ -z $used ]] || fail "$link/30 is already in use on this host: ${used%%$'\n'*}"

    trap link_down EXIT
    ip netns add "$netns"
    ip link add icturn0 type veth peer name icsfu0 netns "$netns"
    ip link set icturn0 addrgenmode none
    ip -n "$netns" link set icsfu0 addrgenmode none
    # No route of its own on the host. In the namespace, only the relay's address.
    ip address add "$relay/32" dev icturn0 noprefixroute
    ip -n "$netns" address add "$sfu" peer "$relay" dev icsfu0
    ip -n "$netns" link set lo up
    ip -n "$netns" link set icsfu0 up
    ip link set icturn0 up
    guard
    trap - EXIT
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

    # Never the wildcard, which has many IPv6 spellings. It would put the listener
    # on the private link too. So accept only global and unique local addresses.
    read -ra listen <<<"${INTERCORD_TURN_LISTEN:-}"
    (( ${#listen[@]} )) || fail 'INTERCORD_TURN_LISTEN must name the public addresses of this host'
    for address in "${listen[@]}"; do
        if [[ $address == *:* ]]; then
            [[ $address =~ ^([23][0-9a-f]{3}|f[cd][0-9a-f]{2}):[0-9a-f:]{1,34}$ ]] || fail "$address is not a usable IPv6 address"
        else
            ipv4 "$address" && [[ $address != 0.* && $address != 127.* && $address != "$relay" && $address != "$sfu" ]] ||
                fail "$address is not a usable IPv4 address"
        fi
        # Coturn skips an address it cannot parse. With none left, it listens on
        # every address of the host.
        [[ -n $(ip -o address show to "$address" 2>/dev/null) ]] || fail "$address is not an address of this host"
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
    link-up) read_link; link_up ;;
    link-down) link_down ;;
    guard) read_link; guard ;;
    serve) read_link; serve ;;
    *) fail 'usage: intercord-turn.sh link-up | guard | link-down | serve' ;;
esac
