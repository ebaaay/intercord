# shellcheck shell=bash
# For the tests that run the command blocks of the guides as they are written.
# Needs $root, $work and fail(). $here is the folder in which the blocks run.
BACKUP='' CODE=''
# The block with these commands, found by its first words, as this user.
block() { # PAGE USER FIRST-WORDS
    local block
    block=$(FIRST=$3 python3 - "$root/docs/$1" <<'PY'
import os, re, sys, textwrap
blocks = re.findall(r"^( *)```sh\n(.*?)^ *```$", open(sys.argv[1]).read(), re.M | re.S)
found = [text for text in (textwrap.dedent(body) for _, body in blocks) if text.startswith(os.environ["FIRST"])]
assert len(found) == 1, found
print(found[0], end="")
PY
    ) || fail "no single block: $3"
    printf '%s\n' "${3//$'\n'/ }" >>"$work/used"
    block=${block//BACKUP/$BACKUP}
    block=${block//CODE/$CODE}
    echo "== $block"
    # Like somebody who goes on only if each command succeeds.
    (cd "$here" && runuser -u "$2" -- env "HOME=$(getent passwd "$2" | cut -d: -f6)" "PATH=$PATH" bash -ec "$block") >"$work/said" 2>&1
}
guide() { block backup-and-restore.md "$@"; }
said() { grep -F -- "$1" "$work/said" >/dev/null || fail "it does not say: $1"; }
answers() { curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -o /dev/null --unix-socket /run/intercord-gateway/web.sock http://localhost/health 2>/dev/null; }
# The user of the guides, who also plays the machine that keeps the copy, and
# reaches this one as root@community.example.
add_you() {
    useradd --create-home --shell /bin/bash you
    chmod 755 /home/you
    runuser -u you -- sh -c 'mkdir -m 700 ~/.ssh && ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519 && chmod 600 ~/.ssh/id_ed25519 && echo "StrictHostKeyChecking accept-new" >~/.ssh/config'
    mkdir -p /root/.ssh /path/to
    cat /home/you/.ssh/id_ed25519.pub >>/root/.ssh/authorized_keys
    chmod 700 /root /root/.ssh
    chmod 600 /root/.ssh/authorized_keys
    echo '127.0.0.1 community.example' >>/etc/hosts
    systemctl start ssh
}
