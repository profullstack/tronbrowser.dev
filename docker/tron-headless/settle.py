"""tron-headless startup check, run by the entrypoint before CDP is published.

The first tab a fresh browser opens could come up wedged on a c0mpute host:
Target.attachToTarget worked, Page.enable never answered, while tabs made later
with Target.createTarget were fine. So nothing the browser opened by itself is
handed over. This script:

  1. waits for the bundled extensions' service workers (the New Tab override
     only applies once the TronBrowser extension is loaded),
  2. opens chrome://newtab/ (TronBrowser's New Tab page) with Target.createTarget,
     attaches, and requires Page.enable and a Runtime.evaluate to answer within
     a few seconds; a tab that does not is closed and another is made,
  3. closes every other page target, and detaches.

The node then finds exactly one page target, already proven responsive.
Standard library only (a minimal WebSocket client), no pip in the image.

    python3 settle.py 127.0.0.1:9223
"""

import base64
import json
import os
import socket
import struct
import sys
import time
import urllib.request

HOST = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:9223"
EXT_WAIT_S = float(os.environ.get("TRON_SETTLE_EXT_WAIT", "20"))
STEP_TIMEOUT_S = 8.0
TRIES = 5


def log(msg):
    sys.stderr.write("tron-headless: settle: %s\n" % msg)
    sys.stderr.flush()


def http_json(path):
    with urllib.request.urlopen("http://%s%s" % (HOST, path), timeout=5) as r:
        return json.loads(r.read().decode())


class WS:
    """Just enough RFC 6455 for one CDP connection: masked text frames out,
    unmasked text frames in (with continuation), ping answered, close ends."""

    def __init__(self, url):
        rest = url.split("://", 1)[1]
        hostport, path = rest.split("/", 1)
        host, port = hostport.rsplit(":", 1)
        self.sock = socket.create_connection((host, int(port)), timeout=STEP_TIMEOUT_S)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (path, hostport, key)
        )
        self.sock.sendall(req.encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise IOError("websocket handshake: connection closed")
            head += chunk
        status, _, self.buf = head.partition(b"\r\n\r\n")
        if b" 101 " not in status.split(b"\r\n", 1)[0]:
            raise IOError("websocket handshake: %r" % status[:80])
        self.next_id = 0
        self.events = []

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise IOError("websocket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send_frame(self, opcode, payload):
        head = bytes([0x80 | opcode])
        n = len(payload)
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(head + mask + body)

    def recv_message(self):
        data = b""
        while True:
            b1, b2 = self._read(2)
            fin, opcode = b1 & 0x80, b1 & 0x0F
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            if b2 & 0x80:
                mask = self._read(4)
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(self._read(n)))
            else:
                payload = self._read(n)
            if opcode == 0x8:
                raise IOError("websocket closed by peer")
            if opcode == 0x9:
                self._send_frame(0xA, payload)
                continue
            if opcode in (0x1, 0x2, 0x0):
                data += payload
                if fin:
                    return json.loads(data.decode())

    def call(self, method, params=None, session=None, timeout=STEP_TIMEOUT_S):
        self.next_id += 1
        mid = self.next_id
        msg = {"id": mid, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        self._send_frame(0x1, json.dumps(msg).encode())
        end = time.time() + timeout
        while True:
            left = end - time.time()
            if left <= 0:
                raise TimeoutError("%s did not answer in %.0fs" % (method, timeout))
            self.sock.settimeout(left)
            m = self.recv_message()
            if m.get("id") == mid:
                if "error" in m:
                    raise RuntimeError("%s: %s" % (method, m["error"].get("message")))
                return m.get("result", {})
            if "method" in m:
                self.events.append(m)

    def close(self):
        try:
            self._send_frame(0x8, b"")
            self.sock.close()
        except OSError:
            pass


def ext_workers(ws):
    targets = ws.call("Target.getTargets")["targetInfos"]
    return [t for t in targets if t["type"] in ("service_worker", "background_page")
            and t["url"].startswith("chrome-extension://")]


def main():
    version = http_json("/json/version")
    ws = WS(version["webSocketDebuggerUrl"])

    # 1. The extensions. MV3 service workers can be idle-stopped, so this is a
    # readiness signal at startup, not a guarantee they stay listed.
    end = time.time() + EXT_WAIT_S
    workers = ext_workers(ws)
    while not workers and time.time() < end:
        time.sleep(0.25)
        workers = ext_workers(ws)
    if workers:
        log("extensions up: %s" % ", ".join(sorted({w["url"].split("/")[2] for w in workers})))
    else:
        log("no extension service worker after %.0fs (continuing)" % EXT_WAIT_S)

    # 2. A fresh New Tab page that answers.
    good = None
    for attempt in range(1, TRIES + 1):
        tid = ws.call("Target.createTarget", {"url": "chrome://newtab/"})["targetId"]
        try:
            sid = ws.call("Target.attachToTarget", {"targetId": tid, "flatten": True})["sessionId"]
            ws.call("Page.enable", {}, sid)
            # Let the page commit, then read where it landed.
            href = ""
            for _ in range(40):
                href = ws.call("Runtime.evaluate", {"expression": "location.href", "returnByValue": True},
                               sid)["result"].get("value", "")
                if href and href != "about:blank":
                    break
                time.sleep(0.25)
            ws.call("Page.disable", {}, sid)
            ws.call("Target.detachFromTarget", {"sessionId": sid})
            good = (tid, href)
            break
        except (TimeoutError, RuntimeError, IOError) as e:
            log("attempt %d: new tab %s not responsive (%s); replacing it" % (attempt, tid, e))
            try:
                ws.call("Target.closeTarget", {"targetId": tid})
            except Exception:
                pass
    if not good:
        ws.close()
        return 1

    # 3. Only that tab remains.
    for t in ws.call("Target.getTargets")["targetInfos"]:
        if t["type"] == "page" and t["targetId"] != good[0]:
            try:
                ws.call("Target.closeTarget", {"targetId": t["targetId"]})
            except Exception as e:
                log("could not close %s (%s)" % (t["targetId"], e))
    ws.close()
    log("ready: tab %s %s" % good)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001 - any failure here means "not ready"
        log("failed: %s" % e)
        sys.exit(1)
