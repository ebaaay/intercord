#!/usr/bin/env bash
# Install, update, go back or remove the sign-in service. Run as root from a
# checkout. See README.md in this folder.
set -euo pipefail

here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
opt=/opt/intercord-id
etc=/etc/intercord-id
units=(intercord-id.service)
# What startIdentity.mjs imports. The rest of that folder is for tests and labs.
sources=(startIdentity discordIdentity discordGrant discordRevocation intercordIssuer nativeHandoff profile)
# shellcheck source=../lib/releases.sh
. "$here/../lib/releases.sh"

usage() {
    fail 'Usage: intercord-id.sh COMMAND
  install [NODE]            copy this checkout and Node 24, then switch to it
  create-keys SETTINGS      make the keys, once
  update-settings SETTINGS  use other settings with the same keys
  rollback                  switch back to the last version that worked
  remove                    remove the program and unit, keep keys and settings
  delete-keys ISSUER        after remove: delete these keys for good'
}
[[ $EUID == 0 ]] || fail 'Run this as root.'

state() { systemctl show -p "$1" --value intercord-id; }
stopped() { [[ $(state ActiveState) == inactive ]]; }
# One that ends right after each start is active for a moment again and again. One
# that crashed once and has run for half a minute since is not like that.
works() {
    [[ $(state ActiveState) == active ]] || return 1
    [[ $(state NRestarts) == 0 ]] || (($(date +%s) - $(date -d "$(state ActiveEnterTimestamp)" +%s) >= 30))
}
restart() {
    # Stop first. A restart would keep counting the failures of the old version.
    systemctl stop intercord-id
    systemctl reset-failed intercord-id 2>/dev/null || true
    systemctl start intercord-id
    sleep 3
    works
}

install_release() {
    local node=${1:-$(command -v node || true)} file
    [[ -x $node ]] || fail 'Node 24 or newer is needed. Give its path as the argument.'
    node=$(readlink -f -- "$node")
    [[ $("$node" -p 'process.versions.node.split(".")[0] >= 24') == true ]] || fail "$node is older than Node 24."
    getent passwd intercord-id >/dev/null ||
        useradd --system --no-create-home --home-dir / --shell /usr/sbin/nologin intercord-id
    own_folder "$etc"
    begin_release
    mkdir "$staging/src"
    for file in "${sources[@]}"; do install -m 644 "$here/../../services/identity/src/$file.mjs" "$staging/src/"; done
    install -m 644 "$here"/../../services/identity/package{,-lock}.json "$here/keys.mjs" "$staging/"
    install -m 755 "$node" "$staging/node"
    "$staging/node" --version >/dev/null || fail 'The copied Node does not run on its own. Use the build from nodejs.org.'
    (cd "$staging" && PATH="$(dirname -- "$node"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
        --cache "$staging/.npm" >/dev/null) || fail 'The locked dependency could not be installed.'
    rm -rf -- "${staging:?}/.npm"
    finish_release "$here/.."
}

keys() {
    [[ -x $opt/current/node ]] || fail 'Run intercord-id.sh install first.'
    own_folder "$etc"
    lock "$etc"
    "$opt/current/node" "$opt/current/keys.mjs" "$@"
}

delete_keys() {
    [[ ! -e /etc/systemd/system/intercord-id.service && ! -e $opt ]] || fail 'Run intercord-id.sh remove first. Nothing was deleted.'
    if [[ -e $etc/keys ]]; then
        grep -F "\"issuer\":\"$1\"," "$etc/keys/identity.json" >/dev/null || fail 'These keys belong to another issuer. Nothing was deleted.'
    fi
    rm -rf -- /etc/intercord-id
    remove_overrides
    if getent passwd intercord-id >/dev/null; then userdel intercord-id; fi
    echo "Deleted the keys of $1, the settings and the user."
}

case "${1:-} $#" in
'install 1' | 'install 2') install_release "${2:-}" ;;
'create-keys 2') keys create "$2" ;;
'update-settings 2') keys update "$2" ;;
'rollback 1') rollback ;;
'remove 1')
    remove_releases
    echo "Removed the program. Keys and settings are still in $etc."
    ;;
'delete-keys 2') delete_keys "$2" ;;
*) usage ;;
esac
