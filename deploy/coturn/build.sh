#!/usr/bin/env bash
# Build the pinned coturn release and copy its server into a directory.
#   deploy/coturn/build.sh DIRECTORY
# Needs a C compiler, make, curl, pkg-config and the headers of OpenSSL, libevent
# and libsystemd. It installs nothing else and never needs root.
set -euo pipefail

dest=${1:?usage: build.sh DIRECTORY}

# Pin both fields together. The archive holds the 410 files of commit
# 32d62f3be6180bd9e870e5d5bb4c047075b4627c, the target of the 4.19.2 tag.
version=4.19.2
sha256=2c80e4dffd0eb410951ba469f5cf8bd9b4a0658afc72d816f5c519c0c988d75c

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
curl --fail --silent --show-error --location --proto =https --retry 2 --max-time 120 \
    "https://github.com/coturn/coturn/archive/refs/tags/$version.tar.gz" --output "$work/coturn.tar.gz"
echo "$sha256  $work/coturn.tar.gz" | sha256sum --check --quiet
tar -xzf "$work/coturn.tar.gz" -C "$work" --no-same-owner

# Leave out every database driver and the metrics endpoint. Without them coturn
# has no account store to misconfigure and no extra parser to attack.
export TURN_NO_SQLITE=1 TURN_NO_PQ=1 TURN_NO_MYSQL=1 TURN_NO_MONGO=1 TURN_NO_HIREDIS=1
export TURN_NO_PROMETHEUS=1 TURN_NO_SCTP=1
export CFLAGS="-O2 -fPIE -fstack-protector-strong -D_FORTIFY_SOURCE=3 ${CFLAGS:-}"
export LDFLAGS="-pie -Wl,-z,relro,-z,now ${LDFLAGS:-}"

cd "$work/coturn-$version"
if ! { ./configure --prefix="$work/prefix" && make -j"$(nproc)" bin/turnserver; } >"$work/build.log" 2>&1; then
    tail -n 40 "$work/build.log" >&2
    exit 1
fi
if ! grep -q '^Systemd library found' "$work/build.log"; then
    echo 'libsystemd headers are missing. The service would never report that it is ready.' >&2
    exit 1
fi

[[ $(./bin/turnserver --version) == "$version"* ]]
cd "$OLDPWD"
install -D -m 755 "$work/coturn-$version/bin/turnserver" "$dest/turnserver"
install -m 644 "$work/coturn-$version/LICENSE" "$dest/LICENSE.coturn"
echo "coturn $version is in $dest"
