"""Scallion endpoints of tron-tor-helper. Stdlib only, no network: the c0mpute
CLI and its installer are small fake shell scripts."""
import http.client
import json
import os
from pathlib import Path
import runpy
import socket
import stat
import sys
import tempfile
import textwrap
import threading
import unittest
from unittest import mock

LAUNCHER = Path(__file__).resolve().parents[1] / "launcher"

NOT_READY = {
    "mode": "native", "ready": False, "production_ready": False,
    "blockers": ["native TUN client transport is not implemented",
                 "independent security review is outstanding"],
    "built_experimental": ["signed relay descriptors"],
}


def helper():
    return runpy.run_path(str(LAUNCHER / "tron-tor-helper"))


def write_exec(path, body):
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def fake_c0mpute(directory, doctor, exit_code=2):
    """A c0mpute CLI that prints a version, a log line, then the doctor JSON."""
    doc = directory / "doctor.json"
    doc.write_text(json.dumps(doctor))
    binary = directory / "c0mpute"
    write_exec(binary, textwrap.dedent("""\
        #!/bin/sh
        if [ "$1" = "--version" ]; then echo "c0mpute 0.3.130"; exit 0; fi
        if [ "$1 $2" = "scallion doctor" ]; then
          echo "2026-11-30T00:00:00Z INFO c0mpute_core: tracing initialised" >&2
          cat "%s"; exit %d
        fi
        exit 64
        """ % (doc, exit_code)))
    return binary


FAKE_SOCKS = r"""
import socket, sys
reply = int(sys.argv[2])
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", int(sys.argv[1])))
srv.listen(8)
while True:
    c, _ = srv.accept()
    try:
        c.recv(3); c.sendall(b"\x05\x00")
        c.recv(262); c.sendall(bytes([5, reply, 0, 1, 0, 0, 0, 0, 0, 0]))
    except OSError:
        pass
    c.close()
"""


def fake_c0mpute_with_client(directory, socks_reply):
    """A c0mpute CLI whose doctor says not ready but which has the experimental
    `scallion start`: a tiny SOCKS5 server answering every CONNECT with
    `socks_reply` (0 = circuit opened)."""
    (directory / "socks.py").write_text(FAKE_SOCKS)
    doc = directory / "doctor.json"
    doc.write_text(json.dumps(NOT_READY))
    binary = directory / "c0mpute"
    write_exec(binary, textwrap.dedent("""\
        #!/bin/sh
        if [ "$1" = "--version" ]; then echo "c0mpute 0.3.192"; exit 0; fi
        if [ "$1 $2" = "scallion doctor" ]; then cat "%s"; exit 2; fi
        if [ "$1 $2 $3" = "scallion start --help" ]; then echo "Usage: c0mpute scallion start --port <PORT>"; exit 0; fi
        if [ "$1 $2 $3" = "scallion status --json" ]; then
          echo '{"socks_client":{"relays_known":5,"relays_carrying":3,"exits_known":1,"socks":{"circuits_built":1}}}'; exit 0
        fi
        if [ "$1 $2" = "scallion start" ]; then exec "%s" -I "%s" "$6" %d; fi
        exit 64
        """ % (doc, sys.executable, directory / "socks.py", socks_reply)))
    return binary


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@unittest.skipIf(os.name == "nt", "the fake c0mpute CLI is a POSIX shell script")
class ScallionHelperTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        self.h = helper()

    def env(self, **values):
        patch = mock.patch.dict(os.environ, values)
        patch.start()
        self.addCleanup(patch.stop)

    def test_parses_doctor_json_after_a_log_line(self):
        parsed = self.h["parse_doctor_output"]("INFO tracing initialised\n" + json.dumps(NOT_READY))
        self.assertEqual(parsed["ready"], False)
        self.assertIsNone(self.h["parse_doctor_output"]("no json here"))
        self.assertIsNone(self.h["parse_doctor_output"](""))

    def test_socks_must_be_loopback(self):
        parse = self.h["parse_loopback_socks"]
        self.assertEqual(parse("127.0.0.1:9095"), ("127.0.0.1", 9095))
        self.assertEqual(parse("localhost:1080"), ("localhost", 1080))
        self.assertEqual(parse("[::1]:1080"), ("[::1]", 1080))
        for bad in ("10.0.0.1:9050", "example.com:1080", "127.0.0.1", "127.0.0.1:0",
                    "127.0.0.1:70000", "socks5://127.0.0.1:1080", None, 9050):
            with self.subTest(bad=bad):
                self.assertIsNone(parse(bad))

    def test_not_installed(self):
        self.env(TRON_C0MPUTE_BIN=str(self.tmp / "missing"))
        st = self.h["scallion_status"]()
        self.assertFalse(st["installed"])
        self.assertFalse(st["ready"])
        self.assertFalse(st["routing"])
        ok, st = self.h["start_scallion"]()
        self.assertFalse(ok)
        self.assertEqual(st["error"], "not-installed")

    def test_today_the_doctor_says_not_ready_and_start_refuses(self):
        self.env(TRON_C0MPUTE_BIN=str(fake_c0mpute(self.tmp, NOT_READY)))
        st = self.h["scallion_status"]()
        self.assertTrue(st["installed"])
        self.assertEqual(st["version"], "0.3.130")
        self.assertEqual(st["doctor"]["blockers"], NOT_READY["blockers"])
        self.assertFalse(st["ready"])
        self.assertIsNone(st["socks"])
        ok, st = self.h["start_scallion"]()
        self.assertFalse(ok)
        self.assertEqual(st["error"], "not-ready")
        self.assertEqual(st["blockers"], NOT_READY["blockers"])
        self.assertFalse(st["routing"])

    def test_ready_without_a_socks_field_still_refuses(self):
        for socks in (None, "10.0.0.1:9050"):
            with self.subTest(socks=socks):
                doctor = {**NOT_READY, "ready": True, "blockers": []}
                if socks:
                    doctor["socks"] = socks
                self.env(TRON_C0MPUTE_BIN=str(fake_c0mpute(self.tmp, doctor, exit_code=0)))
                ok, st = self.h["start_scallion"]()
                self.assertFalse(ok)
                self.assertEqual(st["error"], "no-socks")

    def test_ready_with_a_dead_socks_port_refuses(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        doctor = {**NOT_READY, "ready": True, "blockers": [], "socks": "127.0.0.1:%d" % port}
        self.env(TRON_C0MPUTE_BIN=str(fake_c0mpute(self.tmp, doctor, exit_code=0)))
        ok, st = self.h["start_scallion"]()
        self.assertFalse(ok)
        self.assertEqual(st["error"], "socks-unreachable")

    def test_ready_with_a_live_socks_port_routes_and_stop_clears(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        self.addCleanup(listener.close)
        port = listener.getsockname()[1]
        doctor = {**NOT_READY, "ready": True, "blockers": [], "socks": "127.0.0.1:%d" % port}
        self.env(TRON_C0MPUTE_BIN=str(fake_c0mpute(self.tmp, doctor, exit_code=0)))
        ok, st = self.h["start_scallion"]()
        self.assertTrue(ok)
        self.assertEqual((st["host"], st["port"]), ("127.0.0.1", port))
        self.assertTrue(self.h["scallion_status"]()["routing"])
        self.h["stop_scallion"]()
        self.assertFalse(self.h["scallion_status"]()["routing"])

    def experimental(self, reply):
        self.env(TRON_C0MPUTE_BIN=str(fake_c0mpute_with_client(self.tmp, reply)))
        g = self.h["start_scallion"].__globals__
        g["SCALLION_SOCKS_PORT"] = free_port()
        g["SCALLION_START_BUDGET"] = 6
        g["DATA_DIR"] = str(self.tmp / "data")
        self.addCleanup(self.h["stop_scallion"])
        return g["SCALLION_SOCKS_PORT"]

    def test_experimental_client_is_offered_but_not_started_by_status(self):
        port = self.experimental(0)
        st = self.h["scallion_status"]()
        self.assertTrue(st["client"]["available"])
        self.assertFalse(st["client"]["running"])
        self.assertFalse(st["ready"])
        self.assertFalse(self.h["_socks_accepts"]("127.0.0.1", port))

    def test_experimental_client_routes_once_a_circuit_opens_and_stop_kills_it(self):
        port = self.experimental(0)
        ok, st = self.h["start_scallion"]()
        self.assertTrue(ok, st.get("error"))
        self.assertEqual((st["host"], st["port"]), ("127.0.0.1", port))
        self.assertTrue(st["ready"] and st["routing"] and st["experimental"])
        self.assertEqual(st["socks"], "127.0.0.1:%d" % port)
        self.assertEqual(st["counts"]["relays_carrying"], 3)
        self.assertTrue(self.h["scallion_status"]()["client"]["running"])
        self.h["stop_scallion"]()
        st = self.h["scallion_status"]()
        self.assertFalse(st["routing"] or st["ready"] or st["client"]["running"])
        self.assertFalse(self.h["_socks_accepts"]("127.0.0.1", port))

    def test_experimental_client_without_a_path_refuses_and_is_killed(self):
        port = self.experimental(1)
        ok, st = self.h["start_scallion"]()
        self.assertFalse(ok)
        self.assertEqual(st["error"], "no-path")
        self.assertFalse(st["routing"])
        self.assertFalse(self.h["scallion_status"]()["client"]["running"])
        self.assertFalse(self.h["_socks_accepts"]("127.0.0.1", port))

    def test_a_stale_client_record_is_cleared_but_a_live_one_is_left_alone(self):
        marker = self.tmp / "stopped"
        for pid, cleared in ((999999, True), (os.getpid(), False)):
            with self.subTest(pid=pid):
                if marker.exists():
                    marker.unlink()
                binary = self.tmp / "c0mpute"
                write_exec(binary, textwrap.dedent("""\
                    #!/bin/sh
                    if [ "$1 $2 $3" = "scallion status --json" ]; then
                      echo '{"socks_client":{"running":true,"pid":%d}}'; exit 0
                    fi
                    if [ "$1 $2" = "scallion stop" ]; then touch "%s"; exit 0; fi
                    exit 64
                    """ % (pid, marker)))
                self.h["_clear_stale_client_record"](str(binary))
                self.assertEqual(marker.exists(), cleared)

    def test_install_runs_the_cli_only_installer_without_a_terminal(self):
        record = self.tmp / "args.txt"
        target = self.tmp / "home-bin" / "c0mpute"
        installer = self.tmp / "install.sh"
        installer.write_text(textwrap.dedent("""\
            echo "$*" > "%s"
            if [ -t 0 ]; then echo tty >> "%s"; fi
            mkdir -p "%s"
            printf '#!/bin/sh\\necho "c0mpute 0.3.131"\\n' > "%s"
            chmod +x "%s"
            printf '\\033[32mok\\033[0m installed c0mpute\\n'
            """ % (record, record, target.parent, target, target)))
        self.env(TRON_C0MPUTE_BIN=str(target))
        self.h["install_scallion"].__globals__["SCALLION_INSTALL_URL"] = installer.as_uri()
        st = self.h["install_scallion"](wait=30)
        self.assertEqual(record.read_text().split("\n")[0], "--minimal --no-start --no-exec")
        self.assertNotIn("tty", record.read_text())
        self.assertFalse(st["install"]["running"])
        self.assertEqual(st["install"]["exitCode"], 0)
        self.assertIn("ok installed c0mpute", st["install"]["tail"])
        self.assertTrue(st["installed"])
        self.assertEqual(st["version"], "0.3.131")

    def test_install_reports_a_failed_download(self):
        self.env(TRON_C0MPUTE_BIN=str(self.tmp / "missing"))
        self.h["install_scallion"].__globals__["SCALLION_INSTALL_URL"] = (self.tmp / "nope.sh").as_uri()
        st = self.h["install_scallion"](wait=30)
        self.assertFalse(st["installed"])
        self.assertEqual(st["install"]["error"], "download-failed")


@unittest.skipIf(os.name == "nt", "the fake c0mpute CLI is a POSIX shell script")
class ScallionRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        patch = mock.patch.dict(os.environ, {"TRON_C0MPUTE_BIN": str(fake_c0mpute(self.tmp, NOT_READY))})
        patch.start()
        self.addCleanup(patch.stop)
        h = helper()
        self.server = h["HelperServer"](("127.0.0.1", 0), h["Handler"])
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=30)
        conn.request(method, path, headers=headers or {})
        res = conn.getresponse()
        body = json.loads(res.read() or b"{}")
        conn.close()
        return res.status, body

    def test_status_is_a_get_and_mutations_need_post(self):
        status, body = self.request("GET", "/scallion/status")
        self.assertEqual(status, 200)
        self.assertEqual(body["doctor"]["ready"], False)
        self.assertEqual(self.request("GET", "/scallion/start")[0], 405)
        self.assertEqual(self.request("GET", "/scallion/install")[0], 405)
        status, body = self.request("POST", "/scallion/start")
        self.assertEqual(status, 409)
        self.assertEqual(body["error"], "not-ready")
        self.assertEqual(self.request("POST", "/scallion/stop"), (200, {"stopped": True, "routing": False}))

    def test_web_origins_are_refused(self):
        status, _ = self.request("POST", "/scallion/install", {"Origin": "https://evil.example"})
        self.assertEqual(status, 403)


if __name__ == "__main__":
    unittest.main()
