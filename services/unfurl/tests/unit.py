#!/usr/bin/env python3
"""Runs the real systemd unit: python3 tests/unit.py --disposable-machine <program>

Needs root and installs files and a group, so it is for a CI machine only.
It makes one request to github.com through a public DNS server.
"""
import json
import os
import pathlib
import shutil
import socket
import stat
import struct
import subprocess
import sys

DEPLOY = pathlib.Path(__file__).resolve().parents[3] / "deploy"
SYSTEM = pathlib.Path("/etc/systemd/system")
LIBRARY = pathlib.Path("/usr/local/lib/intercord")
SOCKET = "/run/intercord-unfurl.sock"
HIDDEN = "/etc/intercord/unfurl-probe"

# io_uring opens, connects and binds sockets without the calls that seccomp watches.
URING = """
import ctypes
def uring():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.syscall(425, 1, ctypes.create_string_buffer(120)) < 0:
        raise OSError(ctypes.get_errno(), "io_uring_setup")
"""

# Runs in place of the program, inside the same sandbox, and tries what it must not do.
PROBE = URING + r"""
import json, os, resource, select, socket, sys, time
report = {"uid": os.getuid(), "connected": [], "done": []}
waiting = {}
for target in json.loads(sys.argv[1]):
    family = socket.AF_INET6 if ":" in target[0] else socket.AF_INET
    attempt = socket.socket(family, socket.SOCK_STREAM)
    attempt.setblocking(False)
    if attempt.connect_ex(tuple(target)) in (0, 115):
        waiting[attempt] = target
end = time.monotonic() + 4
while waiting and time.monotonic() < end:
    for attempt in select.select([], list(waiting), [], 0.5)[1]:
        target = waiting.pop(attempt)
        if attempt.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR) == 0:
            report["connected"].append(target)
def attempt(name, action):
    try:
        action()
        report["done"].append(name)
    except OSError:
        pass
def write(path):
    with open(path, "w") as file:
        file.write("x")
attempt("read hidden file", lambda: open(sys.argv[2]).read())
attempt("write to /etc", lambda: write("/etc/unfurl-probe"))
attempt("write to /tmp", lambda: write("/tmp/unfurl-probe"))
attempt("unix socket", lambda: socket.socket(socket.AF_UNIX))
attempt("bind", lambda: socket.socket().bind(("0.0.0.0", 8443)))
attempt("io_uring", uring)
with open("/proc/self/coredump_filter") as file:
    report["dump"] = file.read()
report["dump size"] = resource.getrlimit(resource.RLIMIT_CORE)
print(json.dumps(report), flush=True)
"""


def run(*command):
    subprocess.run(command, check=True)


def talk(data):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(20)
        client.connect(SOCKET)
        client.sendall(data)
        answer = b""
        while part := client.recv(65536):
            answer += part
    return answer


def ask(url):
    request = json.dumps({"version": 1, "url": url}).encode()
    answer, frames = talk(struct.pack(">I", len(request)) + request), []
    while answer:
        length = struct.unpack(">I", answer[:4])[0]
        frames.append(answer[4 : 4 + length])
        answer = answer[4 + length :]
    assert frames, "the unit sent no answer"
    return json.loads(frames[0]), frames[1:]


def install(program):
    subprocess.run(["groupadd", "--system", "--force", "intercord"], check=True)
    LIBRARY.mkdir(parents=True, exist_ok=True)
    shutil.copy(program, LIBRARY / "intercord-unfurl")
    os.chmod(LIBRARY / "intercord-unfurl", 0o755)
    (LIBRARY / "probe.py").write_text(PROBE)
    config = pathlib.Path("/etc/intercord-unfurl")
    config.mkdir(exist_ok=True)
    (config / "resolv.conf").write_text("nameserver 1.1.1.1\nnameserver 8.8.8.8\n")
    pathlib.Path(HIDDEN).parent.mkdir(exist_ok=True)
    # Readable by everyone, so only the sandbox can hide it.
    pathlib.Path(HIDDEN).write_text("hidden")
    for unit in ("intercord-unfurl.socket", "intercord-unfurl@.service"):
        shutil.copy(DEPLOY / unit, SYSTEM / unit)
    run("systemd-analyze", "verify", str(SYSTEM / "intercord-unfurl.socket"))
    run("systemctl", "daemon-reload")
    run("systemctl", "start", "intercord-unfurl.socket")


def check_program():
    mode = os.stat(SOCKET)
    assert stat.S_IMODE(mode.st_mode) == 0o660 and mode.st_uid == 0, oct(mode.st_mode)
    refused = {"version": 1, "status": "refused", "reason": "url_refused"}
    assert ask("https://localhost/") == (refused, [])
    for _ in range(3):
        answer, images = ask("https://github.com/")
        print("github.com:", answer, [len(image) for image in images])
        if answer["status"] == "ok":
            break
    assert "GitHub" in answer["untrusted"]["title"]


def check_sandbox():
    listeners = []
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.connect(("1.1.1.1", 53))
        own = route.getsockname()[0]
    targets = []
    for address in ("127.0.0.1", own, "::1"):
        family = socket.AF_INET6 if ":" in address else socket.AF_INET
        listener = socket.create_server((address, 0), family=family)
        listeners.append(listener)
        targets.append([address, listener.getsockname()[1]])
    # Outside the sandbox all of this works, also for an ordinary user.
    subprocess.run(["python3", "-c", URING + "uring()"], check=True, user="nobody")
    for address, port in targets:
        socket.create_connection((address, port), timeout=2).close()
    targets += [["169.254.169.254", 80], ["168.63.129.16", 80], ["1.1.1.1", 443]]
    drop_in = SYSTEM / "intercord-unfurl@.service.d"
    drop_in.mkdir()
    arguments = json.dumps(targets).replace(" ", "")
    (drop_in / "probe.conf").write_text(
        "[Service]\nExecPaths=/usr/bin\nExecStart=\n"
        f"ExecStart=/usr/bin/python3 -I {LIBRARY}/probe.py '{arguments}' {HIDDEN}\n"
    )
    run("systemctl", "daemon-reload")
    report = json.loads(talk(b""))
    print("sandbox:", report)
    assert report["uid"] != 0
    # The public address proves that the others were blocked, not that nothing works.
    assert report["connected"] == [["1.1.1.1", 443]]
    assert report["done"] == []
    # With this limit the kernel makes no dump of a crash.
    assert report["dump size"] == [1, 1]
    assert int(report["dump"], 16) == 0


def main():
    if len(sys.argv) != 3 or sys.argv[1] != "--disposable-machine":
        sys.exit(__doc__)
    install(sys.argv[2])
    try:
        check_program()
        check_sandbox()
    except BaseException:
        subprocess.run(["journalctl", "--no-pager", "-n", "60", "-u", "intercord-unfurl*"])
        raise
    journal = subprocess.run(
        ["journalctl", "--no-pager", "-u", "intercord-unfurl*"],
        check=True, capture_output=True, text=True,
    ).stdout
    assert "github.com/" not in journal.replace("github.com/ebaaay", "")


main()
