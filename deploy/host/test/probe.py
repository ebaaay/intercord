"""Run only by units.sh: once as the user of the host without a unit, where all
of this works, and once in place of each service, inside its sandbox."""
import ctypes
import json
import os
import shutil
import socket
import subprocess
import sys

works = []


def attempt(name, action):
    try:
        action()
        works.append(name)
    except OSError:
        pass


def write(path):
    with open(path, "w") as file:
        file.write("x")
    os.remove(path)


def reach(address, family=socket.AF_INET):
    with socket.socket(family) as client:
        client.settimeout(3)
        client.connect(address)


def uring():
    if ctypes.CDLL(None, use_errno=True).syscall(425, 1, ctypes.byref(ctypes.create_string_buffer(120))) < 0:
        raise OSError(ctypes.get_errno(), "io_uring")


def run(path):
    subprocess.run([path], check=True, capture_output=True)


def run_copy(folder):
    program = folder + "/intercord-probe"
    shutil.copy("/usr/bin/true", program)
    try:
        run(program)
    finally:
        os.remove(program)


attempt("write next to the programs", lambda: write("/opt/intercord-host/probe-folder/file"))
attempt("run a program from its data", lambda: run("/var/lib/intercord-host/probe-program"))
for place in ("/tmp", "/var/tmp", "/dev/shm"):
    attempt("run a program from " + place, lambda: run_copy(place))
attempt("list /home", lambda: os.listdir("/home/probe"))
attempt("list /var/log", lambda: os.listdir("/var/log"))
attempt("see other processes", lambda: open("/proc/1/comm").read())
attempt("reach the internet", lambda: reach(("1.1.1.1", 443)))
attempt("reach a link-local address", lambda: reach(("169.254.7.7", 4445)))
attempt("use the system bus", lambda: reach("/run/dbus/system_bus_socket", socket.AF_UNIX))
attempt("use io_uring", uring)
attempt("write its data", lambda: write("/var/lib/intercord-host/probe-file"))
status = dict(line.split(":\t", 1) for line in open("/proc/self/status").read().splitlines())
print("probe " + json.dumps({
    "works": works, "NoNewPrivs": status["NoNewPrivs"], "Seccomp": status["Seccomp"], "CapBnd": status["CapBnd"],
    "dump": int(open("/proc/self/coredump_filter").read(), 16),
}), file=sys.stderr, flush=True)
