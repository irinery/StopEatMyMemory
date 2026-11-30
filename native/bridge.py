#!/usr/bin/env python3
"""Auxiliar macOS para suspensão de abas do Safari."""

import argparse
import dataclasses
import datetime
import hmac
import http.server
import json
import os
import re
import secrets
import signal
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

PORT = 39432
WEB_CONTENT = re.compile(
    r"/System/Library/Frameworks/WebKit\.framework/(?:Versions/[^/]+/)?XPCServices/"
    r"com\.apple\.WebKit\.WebContent\.xpc/Contents/MacOS/com\.apple\.WebKit\.WebContent"
)
DEBUG_PREFIX = re.compile(r"^\[WP ([1-9][0-9]*)\]\s+(.*)$")
DEBUG_SUFFIX = re.compile(r"^(.*?)\s+\[WP ([1-9][0-9]*)\]$")
PAGE_COUNTS = re.compile(
    r"\(pageCount=(\d+), remotePageCount=(\d+), provisionalPageCount=(\d+), suspendedPageCount=(\d+)"
)


@dataclasses.dataclass(frozen=True)
class Process:
    uid: int
    rss_kib: int
    started: datetime.datetime
    executable: str


def get_tabs():
    script = Path(__file__).with_name("safari-tabs.js")
    result = subprocess.run(
        ["/usr/bin/osascript", "-l", "JavaScript", str(script)],
        check=True, capture_output=True, text=True, timeout=3,
    )
    return json.loads(result.stdout)


def debug_title(title):
    if match := DEBUG_PREFIX.fullmatch(title):
        return int(match[1]), match[2]
    if match := DEBUG_SUFFIX.fullmatch(title):
        return int(match[2]), match[1]
    return None, title


def get_process(pid):
    result = subprocess.run(
        ["/bin/ps", "-p", str(pid), "-o", "uid=", "-o", "rss=", "-o", "lstart=", "-o", "comm="],
        capture_output=True, text=True, timeout=2, env={**os.environ, "LC_ALL": "C"},
    )
    if result.returncode or not result.stdout.strip():
        return None
    uid, rss, weekday, month, day, clock, year, executable = result.stdout.strip().split(maxsplit=7)
    started = datetime.datetime.strptime(f"{weekday} {month} {day} {clock} {year}", "%a %b %d %H:%M:%S %Y")
    return Process(int(uid), int(rss), started, executable)


def exclusive_page(pid, started):
    predicate = (
        'process == "Safari" AND subsystem == "com.apple.WebKit" '
        f'AND eventMessage CONTAINS "[PID={pid}]" AND '
        '(eventMessage CONTAINS "pageCount=" OR eventMessage CONTAINS "addExistingWebPage:")'
    )
    output = subprocess.check_output(
        ["/usr/bin/log", "show", "--start", started.isoformat(sep=" "), "--style", "compact", "--predicate", predicate],
        text=True, timeout=5,
    )
    counts = PAGE_COUNTS.findall(output)
    return (
        bool(counts)
        and counts[-1] == ("1", "0", "0", "0")
        and output.count("WebProcessProxy::addExistingWebPage:") == 1
    )


def find_target(tabs, url, title):
    matches = [tab for tab in tabs if tab["url"] == url]
    if len(matches) != 1:
        return None
    tab, = matches
    pid, raw_title = debug_title(tab["title"])
    if tab["selected"] or not pid or raw_title != title:
        return None
    if sum(debug_title(other["title"])[0] == pid for other in tabs) != 1:
        return None
    return pid


def suspend(data, read_tabs=get_tabs, read_process=get_process, check_page=exclusive_page, send_signal=os.kill):
    url, title, minimum = (data.get(key) for key in ("url", "title", "minimumMiB"))
    if (not isinstance(url, str) or not isinstance(title, str) or type(minimum) is not int
            or not 0 <= minimum <= 1048576 or urlsplit(url).scheme not in ("https", "http")):
        raise ValueError("Pedido de suspensão inválido.")

    pid = find_target(read_tabs(), url, title)
    if pid is None:
        return {"suspended": False, "reason": "tab-not-confirmed"}

    process = read_process(pid)
    if process is None or process.uid != os.getuid() or not WEB_CONTENT.fullmatch(process.executable):
        return {"suspended": False, "reason": "not-webcontent"}
    if process.rss_kib < minimum * 1024:
        return {"suspended": False, "reason": "below-threshold"}
    if not check_page(pid, process.started) or find_target(read_tabs(), url, title) != pid:
        return {"suspended": False, "reason": "page-not-exclusive"}

    current = read_process(pid)
    if (not current or (current.uid, current.started, current.executable)
            != (process.uid, process.started, process.executable) or current.rss_kib < minimum * 1024):
        return {"suspended": False, "reason": "process-changed"}

    try:
        send_signal(pid, signal.SIGKILL)
    except ProcessLookupError:
        return {"suspended": False, "reason": "process-exited"}

    return {"suspended": True}


def check():
    tabs = get_tabs()
    if not any(debug_title(tab["title"])[0] for tab in tabs):
        return {"ok": False, "error": "O Safari ainda não está expondo PIDs nos títulos das abas."}
    return {"ok": True}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, code, data=None):
        payload = json.dumps(data).encode("utf-8") if data is not None else b""
        self.send_response(code)
        origin = self.headers.get("Origin", "")
        if re.fullmatch(r"safari-web-extension://[a-zA-Z0-9.-]+", origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Vary", "Origin")
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_OPTIONS(self):
        self.reply(204)

    def do_POST(self):
        auth = self.headers.get("Authorization", "").encode("latin-1")
        if not hmac.compare_digest(auth, self.server.authorization):
            self.reply(401, {"error": "Token do auxiliar inválido."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 16384:
                raise ValueError("Tamanho de pedido inválido.")
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError("Pedido inválido.")
            if self.path == "/check":
                self.reply(200, check())
            elif self.path == "/suspend":
                self.reply(200, suspend(data))
            else:
                self.reply(404, {"error": "Rota desconhecida."})
        except (ValueError, UnicodeError):
            self.reply(400, {"error": "Pedido inválido."})
        except (OSError, subprocess.SubprocessError):
            self.reply(503, {"error": "O auxiliar não conseguiu confirmar o estado do Safari."})


class LocalServer(http.server.HTTPServer):
    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(5)
        return connection, address


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Confere os títulos do Safari sem enviar sinais.")
    args = parser.parse_args()
    if args.check:
        try:
            result = check()
        except (OSError, subprocess.SubprocessError):
            result = {"ok": False, "error": "Autorize o Terminal a controlar o Safari em Automação."}
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result["ok"] else 1

    token = secrets.token_urlsafe(32)
    with LocalServer(("127.0.0.1", PORT), Handler) as server:
        server.authorization = f"Bearer {token}".encode("ascii")
        print(f"Token desta sessão: {token}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
