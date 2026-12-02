#!/usr/bin/env python3
"""tron-headless extension switches: add TronBrowser store extensions to the
release tree's extensions/ dir, or remove bundled ones, before the launcher
loads every subdir with a manifest.json via --load-extension.

    extensions.py --dir /opt/tronbrowser/extensions [--store URL]
                  [--add slug,slug] [--off name,name]

--off runs first. A name is a dir under --dir; the store slugs of the bundled
extensions are their dir names (marksyncr, coinpay-wallet), and a few aliases
map onto them. ai-sidebar (the TronBrowser extension) cannot be switched off:
the New Tab page and the startup check depend on it.

--add fetches GET <store>/api/store/extensions/<slug>, downloads
.version.bundleUrl (a zip) or else .installUrl (a crx), and unpacks the folder
that holds manifest.json into <dir>/<slug>/. Slugs already present (or listed
in --off) are skipped.

Every failure is one log line on stderr and the next item; the exit status is
always 0 so the browser still starts. Also used at image build time to bundle
CoinPay Wallet (--strict there makes a failed fetch visible as exit 1).
"""

import argparse
import ipaddress
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import zipfile

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
MAX_ITEMS = 12
MAX_DOWNLOAD = 30 * 1024 * 1024        # bytes over the wire
MAX_UNPACKED = 200 * 1024 * 1024       # bytes once unzipped
MAX_FILES = 5000
META_TIMEOUT = 10                       # seconds, store API call
DOWNLOAD_TIMEOUT = 20                   # seconds, whole download
TOTAL_BUDGET = 90                       # seconds for all --add items together
NEVER_OFF = {"ai-sidebar"}
ALIASES = {
    "coinpay": "coinpay-wallet",
    "coinpay-portal-wallet": "coinpay-wallet",
    "coinpayportal": "coinpay-wallet",
    "mark-syncr": "marksyncr",
}
UA = "tron-headless (+https://tronbrowser.dev)"


def log(msg):
    print("tron-headless: extensions: %s" % msg, file=sys.stderr, flush=True)


def parse_list(raw, what):
    out = []
    for item in (raw or "").split(","):
        item = item.strip().lower()
        if not item:
            continue
        if not SLUG_RE.match(item):
            log("%s: skipping invalid name %r" % (what, item[:80]))
            continue
        item = ALIASES.get(item, item)
        if item in out:
            continue
        if len(out) >= MAX_ITEMS:
            log("%s: more than %d names, ignoring the rest" % (what, MAX_ITEMS))
            break
        out.append(item)
    return out


def check_url(url):
    """The URLs come from the operator's env and the store's answer, so they
    are not constant: refuse anything but http(s) to a public address, so a
    bad store record cannot point the node at its own loopback, LAN or cloud
    metadata endpoint. Checked again on every redirect."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("https", "http"):
        raise ValueError("refusing %s URL" % (parts.scheme or "relative"))
    host = parts.hostname
    if not host:
        raise ValueError("URL has no host")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    for info in socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP):
        ip = ipaddress.ip_address(info[4][0].split("%")[0])
        if not ip.is_global:
            raise ValueError("refusing %s: %s is not a public address" % (host, ip))
    return url


class _CheckedRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(_CheckedRedirects)


def http_get(url, timeout, limit, accept=None):
    """GET url; at most `limit` bytes and `timeout` seconds in total."""
    req = urllib.request.Request(check_url(url), headers={"User-Agent": UA})
    if accept:
        req.add_header("Accept", accept)
    deadline = time.monotonic() + timeout
    with _OPENER.open(req, timeout=timeout) as resp:
        length = resp.headers.get("Content-Length")
        if length and length.isdigit() and int(length) > limit:
            raise ValueError("%s bytes is over the %d byte cap" % (length, limit))
        chunks, got = [], 0
        while True:
            if time.monotonic() > deadline:
                raise TimeoutError("download took over %ds" % timeout)
            chunk = resp.read(65536)
            if not chunk:
                break
            got += len(chunk)
            if got > limit:
                raise ValueError("over the %d byte cap" % limit)
            chunks.append(chunk)
    return b"".join(chunks)


def strip_crx(data):
    """A .crx is a header in front of a zip; return the zip."""
    if data[:4] != b"Cr24":
        return data
    version = int.from_bytes(data[4:8], "little")
    if version == 3:
        return data[12 + int.from_bytes(data[8:12], "little"):]
    if version == 2:
        pk = int.from_bytes(data[8:12], "little")
        sig = int.from_bytes(data[12:16], "little")
        return data[16 + pk + sig:]
    raise ValueError("unknown crx version %d" % version)


def unpack(blob, dest_parent):
    """Unzip into a fresh dir under dest_parent; return the folder that holds
    manifest.json (the shallowest one) and the temp root to clean up."""
    tmp = tempfile.mkdtemp(prefix=".unpack-", dir=dest_parent)
    zpath = os.path.join(tmp, ".archive.zip")
    with open(zpath, "wb") as f:
        f.write(strip_crx(blob))
    root = os.path.join(tmp, "x")
    os.mkdir(root)
    with zipfile.ZipFile(zpath) as z:
        infos = z.infolist()
        if len(infos) > MAX_FILES:
            raise ValueError("%d files in the archive" % len(infos))
        if sum(i.file_size for i in infos) > MAX_UNPACKED:
            raise ValueError("unpacks to over %d bytes" % MAX_UNPACKED)
        real_root = os.path.realpath(root)
        for i in infos:
            target = os.path.realpath(os.path.join(root, i.filename))
            if target != real_root and not target.startswith(real_root + os.sep):
                raise ValueError("archive path escapes: %r" % i.filename)
        z.extractall(root)
    os.unlink(zpath)
    best = None
    for dirpath, dirnames, filenames in os.walk(root):
        depth = dirpath[len(root):].count(os.sep)
        if depth > 3:
            dirnames[:] = []
            continue
        dirnames.sort()
        if "manifest.json" in filenames and (best is None or depth < best[0]):
            best = (depth, dirpath)
    if best is None:
        raise ValueError("no manifest.json in the archive")
    with open(os.path.join(best[1], "manifest.json"), "rb") as f:
        manifest = json.loads(f.read().decode("utf-8-sig"))
    if not isinstance(manifest, dict) or "manifest_version" not in manifest:
        raise ValueError("manifest.json is not an extension manifest")
    return best[1], tmp, manifest


def fix_perms(path, chown):
    for dirpath, dirnames, filenames in os.walk(path):
        os.chmod(dirpath, 0o755)
        if chown:
            os.chown(dirpath, 1000, 1000)
        for name in filenames:
            p = os.path.join(dirpath, name)
            if os.path.islink(p):
                os.unlink(p)
                continue
            os.chmod(p, 0o644)
            if chown:
                os.chown(p, 1000, 1000)


def add_one(store, ext_dir, slug, chown):
    meta = json.loads(http_get("%s/api/store/extensions/%s" % (store, slug),
                               META_TIMEOUT, 2 * 1024 * 1024, "application/json"))
    version = meta.get("version") if isinstance(meta, dict) else None
    url = version.get("bundleUrl") if isinstance(version, dict) else None
    if not url:
        url = meta.get("installUrl") if isinstance(meta, dict) else None
    if not url or not isinstance(url, str):
        raise ValueError("store has no bundleUrl or installUrl")
    blob = http_get(url, DOWNLOAD_TIMEOUT, MAX_DOWNLOAD)
    folder, tmp, manifest = unpack(blob, ext_dir)
    try:
        final = os.path.join(ext_dir, slug)
        if os.path.lexists(final):
            raise ValueError("%s appeared meanwhile" % final)
        os.rename(folder, final)
        fix_perms(final, chown)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    log("added %s (%s %s)" % (slug, manifest.get("name", "?"), manifest.get("version", "?")))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--store", default="https://tronbrowser.dev")
    ap.add_argument("--add", default="")
    ap.add_argument("--off", default="")
    ap.add_argument("--strict", action="store_true",
                    help="exit 1 if an --add fails (image build)")
    a = ap.parse_args()

    ext_dir = os.path.abspath(a.dir)
    store = a.store.rstrip("/")
    chown = os.geteuid() == 0
    failed = False

    off = parse_list(a.off, "TRON_EXTENSIONS_OFF")
    for name in off:
        if name in NEVER_OFF:
            log("%s is TronBrowser itself and stays on" % name)
            continue
        path = os.path.join(ext_dir, name)
        if os.path.isdir(path) and not os.path.islink(path):
            try:
                shutil.rmtree(path)
                log("switched off %s" % name)
            except OSError as e:
                log("could not switch off %s: %s" % (name, e))
        else:
            log("%s is not bundled, nothing to switch off" % name)

    started = time.monotonic()
    for slug in parse_list(a.add, "TRON_EXTENSIONS"):
        if slug in off:
            log("%s is in TRON_EXTENSIONS_OFF, not adding it" % slug)
            continue
        if os.path.isfile(os.path.join(ext_dir, slug, "manifest.json")):
            log("%s is already bundled" % slug)
            continue
        if time.monotonic() - started > TOTAL_BUDGET:
            log("out of time (%ds), skipping %s" % (TOTAL_BUDGET, slug))
            failed = True
            continue
        try:
            add_one(store, ext_dir, slug, chown)
        except Exception as e:  # one line, then the next extension
            log("could not add %s: %s" % (slug, str(e).splitlines()[0][:200] if str(e) else type(e).__name__))
            failed = True
    return 1 if (failed and a.strict) else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        log("failed: %s" % e)
        sys.exit(1 if "--strict" in sys.argv else 0)
