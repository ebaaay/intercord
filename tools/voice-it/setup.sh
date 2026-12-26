#!/usr/bin/env bash
# Fetch and build everything the harness runs, into a cache directory. Installs nothing and needs no root.
# Every download is pinned by SHA-256. Prints the directory to use.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cache=${VOICE_IT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/intercord-voice-it}
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'voice-it needs Linux on x86_64.' >&2; exit 1; }
for tool in curl unzip tar make gcc sha256sum; do
    command -v "$tool" >/dev/null || { echo "voice-it setup needs $tool." >&2; exit 1; }
done

key=$(cat "$here"/{pins.txt,debian13-libs.txt,setup.sh} | sha256sum | cut -c1-16)
ready=$cache/$key
if [[ -f $ready/complete ]]; then echo "$ready"; exit 0; fi

# Do the slow part in an own process namespace, so that killing this script also ends its downloads and compilers.
if [[ ${1:-} != --inside ]]; then
    exec setpriv --pdeathsig KILL unshare --user --map-current-user --mount --pid --fork --kill-child --mount-proc \
        bash "$here/setup.sh" --inside
fi
trap 'exit 130' INT
trap 'exit 143' TERM HUP
mkdir -p "$cache"
# One setup at a time. Whoever holds the lock may remove what a killed one left behind.
exec 9>"$cache/lock"
flock 9
if [[ -f $ready/complete ]]; then echo "$ready"; exit 0; fi
rm -rf -- "$cache"/setup.*
work=$(mktemp -d "$cache/setup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
exec 3>&1 1>&2
mkdir "$work"/{dl,debs,src,out}

fetch() { # list directory
    grep -v '^#' "$1" | while read -r _ url; do printf '%s\0%s\0' "$url" "$2/${url##*/}"; done |
        xargs -0 -P8 -n2 sh -c 'curl --fail --silent --show-error --location --retry 3 --max-time 300 --output "$2" "$1"' _
    grep -v '^#' "$1" | while read -r sum url; do echo "$sum  $2/${url##*/}"; done | sha256sum --check --quiet
}
fetch "$here/pins.txt" "$work/dl"
unzip -q "$work/dl/chrome-linux64.zip" -d "$work/out"
mkdir "$work"/src/{coturn,libevent}
tar -xzf "$work/dl/4.19.2.tar.gz" -C "$work/src/coturn" --strip-components=1
tar -xzf "$work/dl/libevent-2.1.13-stable.tar.gz" -C "$work/src/libevent" --strip-components=1

lib=/usr/lib/x86_64-linux-gnu
root=$work/out/root
missing=$(ldd "$work/out/chrome-linux64/chrome" | grep -c 'not found' || true)
headers=yes
echo '#include <openssl/ssl.h>' | gcc -E - >/dev/null 2>&1 || headers=no
if [[ $missing != 0 || $headers == no ]]; then
    grep -q '^13' /etc/debian_version 2>/dev/null ||
        { echo "Install Chrome's libraries and the OpenSSL headers. Pinned copies exist only for Debian 13." >&2; exit 1; }
    fetch "$here/debian13-libs.txt" "$work/debs"
    mkdir "$root"
    for deb in "$work"/debs/*.deb; do dpkg -x "$deb" "$root"; done
    # The development package points at a runtime library that this host already has.
    for name in ssl crypto; do ln -sf "$lib/lib$name.so.3" "$root$lib/lib$name.so"; done
    ssl_cflags="-I$root/usr/include -I$root/usr/include/x86_64-linux-gnu"
    ssl_ldflags="-L$root$lib"
fi

jobs=${VOICE_IT_JOBS:-$(nproc)}
(
    cd "$work/src/libevent"
    CPPFLAGS=${ssl_cflags:-} LDFLAGS=${ssl_ldflags:-} ./configure --prefix="$work/libevent" --disable-shared \
        --disable-samples --disable-libevent-regress --disable-debug-mode >"$work/libevent.log" 2>&1 &&
        make -j"$jobs" install >>"$work/libevent.log" 2>&1
) || { tail -n 30 "$work/libevent.log"; exit 1; }
(
    cd "$work/src/coturn"
    export TURN_NO_PROMETHEUS=1 TURN_NO_SYSTEMD=1 TURN_NO_SQLITE=1 TURN_NO_PQ=1 TURN_NO_MYSQL=1 TURN_NO_MONGO=1 TURN_NO_HIREDIS=1
    # Without pkg-config, configure tests the libraries themselves. The host may not have it, and must not steer the build.
    export PKGCONFIG=false
    export EVENT_CFLAGS="-I$work/libevent/include"
    export EVENT_LIBS="-L$work/libevent/lib -levent_openssl -levent_pthreads -levent_extra -levent_core -levent"
    CFLAGS=${ssl_cflags:-} LDFLAGS=${ssl_ldflags:-} ./configure --prefix="$work/coturn" >"$work/coturn.log" 2>&1 &&
        make -j"$jobs" bin/turnserver >>"$work/coturn.log" 2>&1
) || { tail -n 30 "$work/coturn.log"; exit 1; }
cp "$work/src/coturn/bin/turnserver" "$work/out/turnserver"

# Prove both programs start before caching them.
export LD_LIBRARY_PATH="$root$lib"
"$work/out/chrome-linux64/chrome" --version
"$work/out/turnserver" --version | tail -n 1 | tee "$work/version"
grep -Fq 4.19.2 "$work/version"
touch "$work/out/complete"
rm -rf -- "$ready"
mv "$work/out" "$ready"
echo "$ready" >&3
