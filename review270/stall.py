import socket, sys, os, time, base64
port, token, c = int(sys.argv[1]), sys.argv[2], sys.argv[3]
def frame(b): return bytes([0x81, 0x80 | len(b), 0, 0, 0, 0]) + b
while True:
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2048); s.connect(("127.0.0.1", port))
    s.sendall(("GET " + c + "/channels/live HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\nauthorization: Bearer " + token + "\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: " + base64.b64encode(os.urandom(16)).decode() + "\r\n\r\n").encode())
    s.recv(600); s.sendall(frame(b'{"op":"watch","channel":"other"}')); time.sleep(1); n = 0
    print("open", flush=True)
    s.setblocking(False); start = time.time()
    try:
        while time.time() - start < 70:
            try: s.send(frame(b'{"op":"ping"}') * 5); n += 5
            except BlockingIOError: time.sleep(.05)
            time.sleep(.03)
            if n % 500 == 0: print("pings", n, round(time.time() - start, 1), flush=True)
    except OSError as e: print("closed", n, round(time.time() - start, 1), e, flush=True)
    s.close()
