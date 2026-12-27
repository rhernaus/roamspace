#!/usr/bin/python3
"""A private screen for each agent session, with its own mouse, keyboard, window manager and browser.

  screens serve   the service that makes and removes screens, and shows them on a web page (screen.html). The user's own
                  systemd runs it, see session.sh
  screens tools   the MCP server that gives one agent session the tools to see and use its screen
  screens list    the open screens
  screens main    the main screen for a person, which shows the others. Prints its address and password
  screens view N  shows screen N there, on its own page
  screens menu    what the menu of the bar has

A session holds one connection to the service, from its first use of a tool. When that closes, because the session
ended or was killed, the service removes the screen and all that runs on it. Everything on screen N is in screen-N.slice,
which also limits its memory.

From t3os-space and desktop_mcp.py of t3os (https://github.com/pingdotgg/t3os), Copyright (c) 2026 T3 Tools Inc., MIT.
"""

import base64
import contextlib
import ctypes
import glob
import hashlib
import http.server
import inspect
import json
import os
import re
import secrets
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
import uuid
from xml.sax.saxutils import quoteattr

DIR = os.environ.get("SCREENS_DIR", "/tmp/roamspace-screens")
SOCK = f"{DIR}/service.sock"
# Copies of the browser's profile, for who comes second. See browser.sh, also for the lock.
PROFILES = "/tmp/cache/screens"
DIVIDED = "/run/roamspace/divided"  # see as-root.sh
BROWSER_LOCK = "/tmp/cache/roamspace/browser"
# A file for each agent session, with its display. bash-env.sh reads it for the agent's own shell.
SESSIONS = f"{DIR}/by-session"
# The page to watch a screen on, and noVNC, which it uses.
PAGE = os.environ.get("SCREENS_PAGE", "/opt/roamspace/share/screen.html")
NOVNC = os.environ.get("SCREENS_NOVNC", "/opt/roamspace/share/novnc")
# Of the window manager. Who has settings of their own there keeps them.
OPENBOX = "/opt/roamspace/lib/openbox.xml"
OWN_OPENBOX = (os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")) + "/openbox/rc.xml"
MOST = 40
MAIN = MOST + 1  # for a person, who sees the others from there
WALLPAPER = os.path.expanduser("~/.config/roamspace/wallpaper.png")
SIZE = "1440x900"
# How long the agent's own input waits after the user's last click or key, in seconds.
PAUSE = 10


def display(n: int) -> str:
    return f":{100 + n}"


def port(n: int) -> int:
    """Of its VNC server. Number 0 is the web page's."""
    return 5910 + n


# ---------------------------------------------------------------- the service


def start_on(n: int, *argv: str, cwd: str = "/state/workspaces", log: str = "/dev/null") -> str:
    """Gives the name that systemd knows it by, as long as it runs."""
    unit = f"screen-{n}-{secrets.token_hex(6)}.service"
    subprocess.run(
        ["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}", f"--slice=screen-{n}.slice",
         f"--setenv=DISPLAY={display(n)}", f"--working-directory={cwd}",
         # The browser's helpers still write new sign-ins after it ended, and one tab that uses too much memory ends alone.
         "--property=ExitType=cgroup", "--property=OOMPolicy=continue",
         f"--property=StandardOutput=append:{log}", f"--property=StandardError=append:{log}", "--",
         *(one.replace("$", "$$") for one in argv)],  # systemd would fill in variables itself
        check=True, capture_output=True, text=True, timeout=300)
    return unit


def end_browser(profile: str, signal: str) -> None:
    """Sends it to all processes of the browser with this profile until there are none, for at most a minute."""
    end = time.monotonic() + 60
    # Not every process that names it: that can also be a script of an agent.
    command = f"^[^ ]*/chrome .*--user-data-dir={profile}( |$)"
    while time.monotonic() < end and subprocess.run(["pkill", signal, "-f", "--", command]).returncode == 0:
        time.sleep(0.05)


def answers(n: int) -> bool:
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(2)
        with contextlib.suppress(OSError):
            probe.connect(f"/tmp/.X11-unix/X{100 + n}")
            return True
    return False


def listens(n: int) -> bool:
    with socket.socket() as probe:
        probe.settimeout(2)
        return probe.connect_ex(("127.0.0.1", port(n))) == 0


def des(key: bytes, data: bytes) -> bytes:
    """DES as VNC uses it, with the bits of each byte of the key reversed. Triple DES with one key is the same, and
    OpenSSL still has that."""
    crypto = ctypes.CDLL("libcrypto.so.3")
    crypto.EVP_CIPHER_CTX_new.restype = crypto.EVP_des_ede3_ecb.restype = ctypes.c_void_p
    context, cipher = ctypes.c_void_p(crypto.EVP_CIPHER_CTX_new()), ctypes.c_void_p(crypto.EVP_des_ede3_ecb())
    triple = bytes(int(f"{byte:08b}"[::-1], 2) for byte in key) * 3
    out, size = ctypes.create_string_buffer(len(data) + 8), ctypes.c_int()
    try:
        if not (crypto.EVP_CipherInit_ex(context, cipher, None, triple, None, 1)
                and crypto.EVP_CIPHER_CTX_set_padding(context, 0)
                and crypto.EVP_CipherUpdate(context, out, ctypes.byref(size), data, len(data))):
            raise RuntimeError("OpenSSL cannot do DES")
    finally:
        crypto.EVP_CIPHER_CTX_free(context)
    return out.raw[:size.value]


def keep_awake(n: int, password: str) -> None:
    """Watches a screen until it ends, and never asks for a picture. Without any viewer, the X server draws once per
    second, and programs that wait for that look frozen. From t3os."""
    with contextlib.suppress(OSError, RuntimeError), socket.create_connection(("127.0.0.1", port(n))) as conn:
        with conn.makefile("rb") as server:
            server.read(12)
            conn.sendall(b"RFB 003.008\n")
            server.read(server.read(1)[0])
            conn.sendall(b"\x02")
            conn.sendall(des(password.encode().ljust(8, b"\0"), server.read(16)))
            if server.read(4) == b"\0\0\0\0":
                conn.sendall(b"\x01")  # others may watch too
                while conn.recv(65536):
                    pass


class Screens:
    def __init__(self) -> None:
        self.live: dict[int, str] = {}
        self.last = 0
        self.lock = threading.Lock()
        self.passwords: dict[int, str] = {}
        self.used: dict[int, float] = {}  # until when it counts as in use by the user
        self.has_page = False
        self.main: dict = {}
        self.main_lock = threading.Lock()  # of its own, so that the others do not wait for it

    def open_main(self) -> dict:
        """Stays until the workspace stops."""
        with self.main_lock:
            if not self.main or not answers(MAIN):
                try:
                    self.main = self.start(MAIN)
                except Exception:
                    self.main = {}
                    subprocess.run(["systemctl", "--user", "stop", f"screen-{MAIN}.slice"], capture_output=True)
                    raise
            return self.main

    @staticmethod
    def name(n: int, session: str) -> None:
        """Tells the shells of an agent session which screen is theirs."""
        if re.fullmatch(r"[A-Za-z0-9-]{1,64}", session):
            os.makedirs(SESSIONS, mode=0o700, exist_ok=True)
            with open(f"{SESSIONS}/.{session}", "w") as file:
                file.write(display(n) + "\n")
            os.replace(f"{SESSIONS}/.{session}", f"{SESSIONS}/{session}")

    def create(self, label: str) -> dict:
        with self.lock:
            # Not the number that was free last: a program from an agent's own shell may still look for its old screen.
            order = [(self.last + i) % MOST + 1 for i in range(MOST)]
            n = next((n for n in order if n not in self.live and not answers(n) and not listens(n)), None)
            if n is None:
                raise RuntimeError(f"All {MOST} screens are in use.")
            self.live[n] = label
            self.last = n
        try:
            return self.start(n)
        except Exception:
            self.remove(n)
            raise

    def start(self, n: int) -> dict:
        folder = f"{DIR}/{n}"
        # An old copy of the browser too: browser.sh would go on with that one, and its old sign-ins.
        for old in (folder, f"{PROFILES}/{n}"):
            shutil.rmtree(old, ignore_errors=True)
        os.makedirs(folder, mode=0o700)
        # VNC uses no more than 8 characters. It is gone with the screen.
        password = "".join(secrets.choice("abcdefghijkmnopqrstuvwxyz23456789") for _ in range(8))
        hidden = subprocess.run(["tigervncpasswd", "-f"], input=password.encode(), capture_output=True, check=True)
        with open(f"{folder}/password", "wb") as file:
            file.write(hidden.stdout)
        gpu = [one for one in sorted(glob.glob("/dev/dri/renderD*")) if os.access(one, os.R_OK | os.W_OK)][:1]
        def serve_x(seconds: float, *drawn: str) -> None:
            unit = start_on(n, "Xtigervnc", display(n), "-geometry", SIZE, "-depth", "24", "-localhost", "-rfbport", str(port(n)),
                     "-SecurityTypes", "VncAuth", "-PasswordFile", f"{folder}/password", "-AlwaysShared",
                     # To the server, everyone comes from this machine. Some wrong passwords would keep the user out too.
                     "-UseBlacklist=0",
                     "-desktop", f"{os.uname().nodename}, {'main screen' if n == MAIN else f'screen {n}'}",
                     *drawn, log=f"{folder}/x.log")
            self.until(lambda: answers(n), unit, f"{folder}/x.log", seconds)

        try:
            # With a GPU that it cannot use, it can also go on without.
            serve_x(*([10, "-rendernode", gpu[0]] if gpu else [300]))
        except RuntimeError:
            if not gpu:
                raise
            subprocess.run(["systemctl", "--user", "stop", f"screen-{n}.slice"], capture_output=True)
            serve_x(300)
        # It would miss the window of a program that starts before it is ready.
        settings = OWN_OPENBOX if os.path.exists(OWN_OPENBOX) else OPENBOX
        unit = start_on(n, "openbox", "--config-file", settings, "--startup", f"touch {folder}/ready", log=f"{folder}/openbox.log")
        self.until(lambda: os.path.exists(f"{folder}/ready"), unit, f"{folder}/openbox.log")
        threading.Thread(target=keep_awake, args=(n, password), daemon=True).start()
        # For whoever takes over the screen.
        start_on(n, *(["feh", "--no-fehbg", "--bg-fill", WALLPAPER] if os.path.exists(WALLPAPER) else ["xsetroot", "-solid", "#26262c"]))
        start_on(n, "tint2", "-c", "/etc/xdg/tint2/tint2rc", log=f"{folder}/tint2.log")
        self.passwords[n] = password
        return {"n": n, "display": display(n), "password": password, "has_page": self.has_page}

    @staticmethod
    def until(is_ready, unit: str, log: str, seconds: float = 300) -> None:
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            runs = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit]).returncode == 0
            if is_ready():
                return
            if not runs:
                break
            time.sleep(0.05)
        with open(log, errors="replace") as file:
            raise RuntimeError(f"The screen did not start. {file.read()[-1500:]}")

    def remove(self, n: int) -> None:
        """Programs from an agent's own shell are not in the slice. They lose their screen, and end by that."""
        self.passwords.pop(n, None)
        self.used.pop(n, None)
        # The browser writes down new sign-ins when it ends, and cannot do that anymore without its screen.
        with contextlib.suppress(OSError, ValueError):
            with open(BROWSER_LOCK) as file:
                shown, pid = file.read().split()
            if shown == display(n):
                with contextlib.suppress(OSError), open(f"/proc/{pid}/cmdline") as file:
                    # Chrome can write its own command again, with spaces.
                    if re.search(r"--user-data-dir=/state/browser[\0 ]", file.read()):
                        # Not SIGTERM: Chrome then thinks that the whole computer stops, hurries, and can lose what it did not write yet.
                        os.kill(int(pid), signal.SIGINT)
                # One of its helpers writes them, and ends some moments after the browser itself, also if the user closed that.
                end_browser("/state/browser", "-0")  # only waits
        subprocess.run(["systemctl", "--user", "stop", f"screen-{n}.slice"], capture_output=True)
        # One from an agent's own shell still writes in its copy, and then a part of that would stay.
        end_browser(f"{PROFILES}/{n}", "-KILL")
        for file in glob.glob(f"{SESSIONS}/*"):
            with contextlib.suppress(OSError), open(file) as named:
                if named.read().strip() == display(n):
                    os.remove(file)
        for folder in (f"{DIR}/{n}", f"{PROFILES}/{n}"):
            shutil.rmtree(folder, ignore_errors=True)
        for file in (f"/tmp/.X11-unix/X{100 + n}", f"/tmp/.X{100 + n}-lock"):
            with contextlib.suppress(OSError):
                os.remove(file)
        with self.lock:
            self.live.pop(n, None)


class Session(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        screens: Screens = self.server.screens  # type: ignore[attr-defined]
        n = None
        try:
            for line in self.rfile:
                try:
                    asked = json.loads(line)
                    if asked["op"] == "create" and n is None:
                        reply = screens.create(str(asked.get("label", "")))
                        n = reply["n"]
                        screens.name(n, str(asked.get("session", "")))
                    elif asked["op"] == "main":
                        reply = screens.open_main()
                    elif asked["op"] == "run" and n is not None:
                        log = f"{DIR}/{n}/{uuid.uuid4().hex[:8]}.log"
                        start_on(n, *asked["argv"], cwd=asked["cwd"], log=log)
                        reply = {"log": log}
                    elif asked["op"] == "control":
                        reply = {"user": screens.used.get(n, 0) > time.monotonic()}
                    elif asked["op"] == "addresses":
                        with screens.lock:
                            names, passwords = {MAIN: "", **screens.live}, dict(screens.passwords)
                        reply = {"screens": [(k, names[k], passwords[k]) for k in sorted(names, reverse=True) if k in passwords]}
                    elif asked["op"] == "list":
                        reply = {"screens": sorted(screens.live.items())}
                    else:
                        reply = {"error": "The service does not understand that."}
                except subprocess.CalledProcessError as error:
                    reply = {"error": (error.stderr or str(error)).strip()}
                except Exception as error:
                    reply = {"error": str(error)}
                self.wfile.write((json.dumps(reply) + "\n").encode())
        except OSError:
            pass  # the session is gone
        finally:
            if n is not None:
                screens.remove(n)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class Page(http.server.BaseHTTPRequestHandler):
    """The web page of a screen, and the connection from it to the screen's VNC server, which asks for the password."""

    protocol_version = "HTTP/1.1"
    timeout = 60  # for a request

    def log_message(self, *_) -> None:
        pass

    def do_GET(self) -> None:
        path = self.path.partition("?")[0]
        screen_page = re.fullmatch(r"/([1-9][0-9]?)", path)
        if screen_page and self.headers.get("Upgrade", "").lower() == "websocket":
            return self.connect(int(screen_page[1]))
        file = PAGE if screen_page else None
        if path.startswith("/novnc/") and path.endswith(".js"):
            file = os.path.realpath(NOVNC + path.removeprefix("/novnc"))
            if not file.startswith(os.path.realpath(NOVNC) + "/"):
                file = None
        try:
            with open(file or "", "rb") as opened:
                body = opened.read()
        except OSError:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8" if screen_page else "text/javascript")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def connect(self, n: int) -> None:
        screens: Screens = self.server.screens  # type: ignore[attr-defined]
        if n not in screens.passwords:  # another program could have that port
            return self.send_error(404)
        try:
            vnc = socket.create_connection(("127.0.0.1", port(n)), timeout=5)
        except OSError:
            return self.send_error(404)
        vnc.settimeout(None)
        self.connection.settimeout(None)
        self.close_connection = True
        self.sending = threading.Lock()
        with vnc:
            key = self.headers.get("Sec-WebSocket-Key", "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", base64.b64encode(hashlib.sha1(key.encode()).digest()).decode())
            self.end_headers()
            threading.Thread(target=self.show, args=(vnc,), daemon=True).start()
            try:
                self.listen(n, screens, vnc)
            except (OSError, EOFError):
                pass  # one of the two is gone
            finally:
                for one in (vnc, self.connection):
                    with contextlib.suppress(OSError):
                        one.shutdown(socket.SHUT_RDWR)

    def frame(self, kind: int, data: bytes) -> None:
        size = len(data)
        head = bytes([0x80 | kind]) + (bytes([size]) if size < 126 else b"\x7e" + size.to_bytes(2, "big"))
        with self.sending:
            self.connection.sendall(head + data)

    def show(self, vnc: socket.socket) -> None:
        with contextlib.suppress(OSError):
            while data := vnc.recv(65535):
                self.frame(2, data)
            self.frame(8, b"")
        with contextlib.suppress(OSError):
            self.connection.shutdown(socket.SHUT_RDWR)

    def read(self, size: int) -> bytes:
        data = self.rfile.read(size)
        if len(data) < size:
            raise EOFError
        return data

    def listen(self, n: int, screens: Screens, vnc: socket.socket) -> None:
        message = 0
        while True:
            first, second = self.read(2)
            size = second & 0x7F
            if size > 125:
                size = int.from_bytes(self.read(2 if size == 126 else 8), "big")
            if size > (125 if first & 0x08 else 1 << 20) or not second & 0x80:
                return
            mask = self.read(4)
            data = self.read(size)
            data = (int.from_bytes(data, "big") ^ int.from_bytes((mask * (size // 4 + 1))[:size], "big")).to_bytes(size, "big")
            kind = first & 0x0F
            if kind == 0:  # goes on with the message before it
                kind = message
            elif kind < 8:
                message = kind
            if kind == 2:
                vnc.sendall(data)
            elif kind == 1:
                word, _, password = data.decode(errors="replace").partition(" ")
                known = screens.passwords.get(n)
                if word == "active" and known and secrets.compare_digest(password.encode(), known.encode()):
                    # The page repeats this. So one that sleeps or loses its connection cannot hold the agent back.
                    screens.used[n] = time.monotonic() + PAUSE
            elif kind == 9:
                self.frame(10, data)
            elif kind == 8:
                return self.frame(8, b"")


class Pages(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, *_) -> None:
        pass  # a browser that went away


def serve() -> None:
    os.makedirs(DIR, mode=0o700, exist_ok=True)
    # Two X servers that start at the same moment would both make it, and then one of them fails.
    os.makedirs("/tmp/.X11-unix", exist_ok=True)
    with contextlib.suppress(PermissionError):  # root made it, with the same rights
        os.chmod("/tmp/.X11-unix", 0o1777)
    screens = Screens()
    # Of a service that ended before this one. Their sessions make new ones.
    left = [int(one) for one in os.listdir(DIR) if one.isdigit()]
    for n in left:
        screens.remove(n)
    screens.last = max(left, default=0)
    shutil.rmtree(PROFILES, ignore_errors=True)
    with contextlib.suppress(FileNotFoundError):
        os.remove(SOCK)
    with Server(SOCK, Session) as server:
        server.screens = screens  # type: ignore[attr-defined]
        try:
            pages = Pages(("127.0.0.1", port(0)), Page)
            pages.screens = screens  # type: ignore[attr-defined]
            screens.has_page = True
            threading.Thread(target=pages.serve_forever, daemon=True).start()
        except OSError as error:
            print(f"Nobody can watch the screens: {error}", file=sys.stderr)
        server.serve_forever()


# ---------------------------------------------------------------- the tools

ABOUT = """You have a private screen, with its own mouse, keyboard and browser. It starts when you first use one of these
tools. Use it for programs with a window, and for a website where the user has to sign in or wants to watch. For your own
tests of a web page, a headless browser is faster. The screen and all programs on it stop when your session ends.
Before you start on it, show it to the user: screen_info says how. They can take control of that tab, as its status says. Then wait until they give it back."""

BUTTONS = {"left": "1", "middle": "2", "right": "3"}
WHEEL = {"up": "4", "down": "5", "left": "6", "right": "7"}

session = os.environ.get("CLAUDE_CODE_SESSION_ID", "")  # Codex says it with each call
had_one = False  # and nobody told the agent yet that it is gone
mine: dict = {}  # this session's screen, and the connection that keeps it
lock = threading.Lock()  # tools can run at the same time, and share one screen
input_lock = threading.Lock()  # a click during a drag would let go of the button


def ask(message: dict) -> dict:
    mine["io"].write(json.dumps(message) + "\n")
    mine["io"].flush()
    line = mine["io"].readline()
    if not line:
        raise ConnectionError("the service stopped")
    reply = json.loads(line)
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply


def is_open() -> bool:
    try:
        return mine["conn"].recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) != b""
    except BlockingIOError:
        return True  # nothing to read
    except (KeyError, OSError):
        return False


def screen() -> dict:
    """This session's screen. Makes it at the first use, and again if it is gone. For whoever has the lock."""
    global had_one
    if "n" in mine and is_open() and answers(mine["n"]):
        return dict(mine)
    had_one = had_one or "n" in mine
    if "conn" in mine:
        mine["io"].close()
        mine["conn"].close()
    mine.clear()
    conn = socket.socket(socket.AF_UNIX)
    # It starts by itself, and again if it ended. Not longer, because an agent gives up on a tool after a minute. Without control
    # groups of its own, this workspace has no screens at all.
    end = time.monotonic() + 50
    while True:
        with contextlib.suppress(OSError):
            conn.connect(SOCK)
            break
        if time.monotonic() < end and (had_one or os.path.exists(DIVIDED)):
            time.sleep(0.1)
            continue
        conn.close()
        raise RuntimeError("This workspace has no screens. Just after a start, try again in a minute. If that does not help, see "
                           "/tmp/session.log and /var/log/roamspace.log, and tell the user.")
    mine.update(conn=conn, io=conn.makefile("rw"))
    conn.settimeout(max(5, end - time.monotonic()))
    try:
        mine.update(ask({"op": "create", "label": os.path.basename(os.getcwd()), "session": session}))
    except TimeoutError:
        mine.clear()
        conn.close()
        raise RuntimeError("Your screen is slow to start, such as with a busy disk. Try again in a minute.") from None
    conn.settimeout(None)
    if had_one:
        had_one = False
        raise RuntimeError("Your screen was gone, with all programs on it. You have a new, empty one now. "
                           "Call screen_info to show it to the user again.")
    return dict(mine)


def run(*args: str, timeout: float = 30) -> bytes:
    with lock:
        shown = screen()["display"]
    out = subprocess.run(args, env={**os.environ, "DISPLAY": shown}, capture_output=True, timeout=timeout)
    errors = out.stderr.decode(errors="replace").strip()
    # xdotool only warns about a key that it does not know.
    if out.returncode != 0 or "No such key name" in errors:
        raise RuntimeError(errors or f"{args[0]} failed")
    return out.stdout


def may_act() -> None:
    """For whoever has the lock. Two mice at the same time help nobody, as with the browser of T3 Code."""
    screen()
    if ask({"op": "control"})["user"]:
        raise RuntimeError("The user is using your screen now. You can still look. Use wait, and go on when it says ok. If you "
                           "showed the screen in T3 Code's preview, its status also has to say that they do not have control of "
                           "the tab. If they have more to do, such as to sign in, end your turn, and ask them to tell you when "
                           "they are done.")


def spawn(*argv: str) -> str:
    with lock:
        may_act()
        return ask({"op": "run", "argv": argv, "cwd": os.getcwd()})["log"]


TOOLS: dict = {}


def tool(fn):
    """The docstring is what the agent reads, and the parameters are the input."""
    types = {int: "integer", float: "number", str: "string"}
    params = inspect.signature(fn).parameters.values()
    TOOLS[fn.__name__] = (fn, {
        "name": fn.__name__,
        "description": inspect.cleandoc(fn.__doc__ or ""),
        "inputSchema": {
            "type": "object",
            "properties": {one.name: {"type": types[one.annotation]} for one in params},
            "required": [one.name for one in params if one.default is inspect.Parameter.empty],
        },
    })
    return fn


def tailnet() -> str:
    """The workspace's name there. Tailscale passes every port on to the tailnet, so a password is what keeps others out."""
    with contextlib.suppress(OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
        known = json.loads(subprocess.run(["tailscale", "status", "--json"], capture_output=True, timeout=10).stdout)
        return known["Self"]["DNSName"].rstrip(".") if known["BackendState"] == "Running" else ""
    return ""


@tool
def screen_info() -> str:
    """Get your screen: its DISPLAY for programs that you start from a shell, and how to show it to the user, who can then
    watch and take control."""
    with lock:
        s = screen()
    name = tailnet()
    lines = [f"Your screen is {SIZE}. New shells of yours have DISPLAY={s['display']} by themselves. "
             "If one does not, set it for a program with a window."]
    path = f"/{s['n']}#{s['password']}"
    if s["has_page"]:
        lines.append("To show it to the user, so that they can watch and take control: open this workspace's port "
                     f"{port(0)} with the path {path} in a new tab of T3 Code's preview. Leave that tab open while you use the screen, "
                     "and do not click in it yourself: use these tools.")
    if name:
        page = f"in a browser at http://{name}:{port(0)}{path}, or " if s["has_page"] else ""
        lines.append(f"If they want an address, they can also open it from their tailnet, {page}with a VNC viewer at "
                     f"vnc://{name}:{port(s['n'])}, password {s['password']}.")
    if len(lines) == 1:
        lines.append("The user cannot watch it. Show them screenshots.")
    return "\n".join(lines)


@tool
def screenshot():
    """See your whole screen. The other tools use the pixels of this image."""
    image = run("import", "-window", "root", "png:-")
    if windows() == "There are no windows.":
        return image, "There are no windows on your screen yet. A program that just started can need a moment."
    return image


def act(*args: str, timeout: float = 30) -> None:
    with lock:
        may_act()
    run("xdotool", *args, timeout=timeout)


def point(x: int, y: int, *args: str) -> str:
    with input_lock:
        act("mousemove", str(x), str(y), *args)
    return "ok"


@tool
def click(x: int, y: int, button: str = "left", count: int = 1) -> str:
    """Click at (x, y). button: left, middle or right. A count of 2 is a double click."""
    return point(x, y, "click", "--repeat", str(count), BUTTONS[button])


@tool
def move(x: int, y: int) -> str:
    """Move the mouse to (x, y) without a click, such as for a menu that opens by itself."""
    return point(x, y)


@tool
def drag(x1: int, y1: int, x2: int, y2: int) -> str:
    """Drag with the left button from (x1, y1) to (x2, y2)."""
    # The first movement starts the drag, and the next ones move something.
    return point(x1, y1, "mousedown", "1", "sleep", "0.05", "mousemove", str((x1 + x2) // 2), str((y1 + y2) // 2),
                 "sleep", "0.05", "mousemove", str(x2), str(y2), "sleep", "0.05", "mouseup", "1")


@tool
def scroll(x: int, y: int, direction: str = "down", amount: int = 3) -> str:
    """Turn the mouse wheel at (x, y). direction: up, down, left or right."""
    return point(x, y, "click", "--repeat", str(amount), WHEEL[direction])


@tool
def type_text(text: str) -> str:
    """Type text into the window that has the focus."""
    with input_lock:
        # In short parts, because the user can take over meanwhile. xdotool sends no key for a line break in some programs.
        # A letter that is not on the keyboard gets one for a moment, and slow programs need that moment.
        done = 0
        try:
            for part in re.findall(r"\n|[^\n]{1,20}", text):
                if part == "\n":
                    act("key", "Return")
                else:
                    act("type", "--delay", "12" if part.isascii() else "60", "--", part)
                done += len(part)
        except RuntimeError as error:
            raise RuntimeError(f"{error} Only the first {done} of {len(text)} characters are typed.") from None
    return "ok"


@tool
def key(keys: str) -> str:
    """Press keys, such as "Return", "ctrl+l" or "alt+Tab". With spaces, one after the other: "ctrl+a BackSpace"."""
    with input_lock:
        act("key", "--clearmodifiers", "--", *keys.split())
    return "ok"


@tool
def windows() -> str:
    """List the windows on your screen: x, y, width, height and title."""
    rows = []
    for wid in re.findall(r"0x[0-9a-f]+", run("xprop", "-root", "_NET_CLIENT_LIST").decode()):
        with contextlib.suppress(RuntimeError):  # it closed meanwhile
            about = run("xwininfo", "-id", wid).decode(errors="replace")
            place = re.findall(r"^  (?:Absolute upper-left [XY]|Width|Height): +(-?\d+)$", about, re.M)
            title = re.search(r'^xwininfo: Window id: \S+ "(.*)"$', about, re.M)
            if not title or title[1] != "tint2":  # the bar
                rows.append(f"{' '.join(place)} {title[1] if title else ''}")
    return "\n".join(rows) or "There are no windows."


@tool
def open_url(url: str) -> str:
    """Open a web page in the browser on your screen. It keeps its sign-ins, also for other agents and later sessions."""
    if not re.match(r"(https?|file|about|data):", url):
        raise RuntimeError("Give the whole address, such as https://example.com.")
    with lock:
        n = screen()["n"]
    spawn("google-chrome", "--ozone-platform=x11", url)
    # Until browser.sh chose: it makes the folder for a copy, or writes in the lock which screen has the one with the sign-ins.
    end = time.monotonic() + 50
    while time.monotonic() < end and not os.path.isdir(f"{PROFILES}/{n}"):
        with contextlib.suppress(OSError), open(BROWSER_LOCK) as file:
            if file.read().split()[:1] == [display(n)]:
                break
        time.sleep(0.1)
    if os.path.isdir(f"{PROFILES}/{n}"):
        return ("It is opening. Another agent uses the browser that keeps sign-ins, so you have a copy of it. What someone signs in "
                "to here is gone when your session ends.")
    return "It is opening. Take a screenshot in a moment."


@tool
def launch(command: str) -> str:
    """Start a program with a window on your screen, in your working directory. This does not wait for it."""
    return f"It is starting. What it prints is in {spawn('bash', '-lc', command)}."


@tool
def wait(seconds: float = 1.0) -> str:
    """Wait for up to 30 seconds, while something loads or the user uses your screen. If they still do, this says so."""
    time.sleep(max(0, min(seconds, 30)))
    with lock:
        # Not a reason to make a screen.
        user = "n" in mine and is_open() and ask({"op": "control"})["user"]
    return "The user is using your screen now." if user else "ok"


output_lock = threading.Lock()


def send(message: dict) -> None:
    with output_lock:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        sys.stdout.flush()


def call(rid, params: dict) -> None:
    try:
        out = TOOLS[params["name"]][0](**(params.get("arguments") or {}))
        content = [{"type": "image", "data": base64.b64encode(one).decode(), "mimeType": "image/png"}
                   if isinstance(one, bytes) else {"type": "text", "text": one}
                   for one in (out if isinstance(out, tuple) else (out,))]
        send({"id": rid, "result": {"content": content}})
    except Exception as error:
        text = f"{type(error).__name__}: {error}"
        send({"id": rid, "result": {"content": [{"type": "text", "text": text}], "isError": True}})


def tools() -> None:
    """MCP over standard input and output, one message per line."""
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        rid, method, params = message.get("id"), message.get("method"), message.get("params") or {}
        if rid is None or method is None:
            continue
        if method == "tools/call":
            global session
            # First what comes with the call: a Codex that Claude Code started has the name of that session too.
            session = re.sub(r"[^A-Za-z0-9-]", "", str((params.get("_meta") or {}).get("threadId", "")))[:64] or session
            # Not in turn, so that a long wait holds nothing up.
            threading.Thread(target=call, args=(rid, params), daemon=True).start()
        elif method == "initialize":
            send({"id": rid, "result": {
                "protocolVersion": params.get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}},
                "serverInfo": {"name": "screen", "version": "1"}, "instructions": ABOUT}})
        elif method == "tools/list":
            send({"id": rid, "result": {"tools": [about for _, about in TOOLS.values()]}})
        elif method == "ping":
            send({"id": rid, "result": {}})
        else:
            send({"id": rid, "error": {"code": -32601, "message": f"no method {method}"}})


def once(op: str) -> dict:
    with socket.socket(socket.AF_UNIX) as conn:
        try:
            conn.connect(SOCK)
        except OSError:
            sys.exit("This workspace has no screens, or just started.")
        conn.sendall(json.dumps({"op": op}).encode() + b"\n")
        reply = json.loads(conn.makefile().readline())
    return sys.exit(reply["error"]) if "error" in reply else reply


def show() -> None:
    for n, label in once("list")["screens"]:
        print(f"{n}\t{display(n)}\t{label}")


def main_screen() -> None:
    once("main")
    name = tailnet()
    if not name:
        print(f"This workspace is not on Tailscale, so its screens have no address. In T3 Code, open its port {port(0)} in the preview.\n")
    for n, label, password in once("addresses")["screens"]:
        print(f"{'Main screen' if n == MAIN else f'Screen {n}, {label}'}: http://{name or 'localhost'}:{port(0)}/{n}#{password}")


def view() -> None:
    # On the page, and not in a VNC viewer: the page tells the agent to wait while someone clicks or types.
    for n, _, password in once("addresses")["screens"]:
        if n == int(sys.argv[2]):
            os.execvp("google-chrome", ["google-chrome", f"--user-data-dir={DIR}/{MAIN}/view", f"--app=http://127.0.0.1:{port(0)}/{n}#{password}"])


def menu() -> None:
    items = [("Browser", "chromium"), ("Terminal", "xterm")]
    if os.environ.get("DISPLAY") == display(MAIN):
        items += [(f"Screen {n}: {label}", f"screens view {n}") for n, label in once("list")["screens"]]
    rows = (f'<item label={quoteattr(label)}><action name="Execute"><command>{command}</command></action></item>'
            for label, command in items)
    print(f'<openbox_pipe_menu xmlns="http://openbox.org/3.4/menu">{"".join(rows)}</openbox_pipe_menu>')


if __name__ == "__main__":
    {"serve": serve, "tools": tools, "list": show, "main": main_screen, "view": view, "menu": menu}.get(sys.argv[1] if len(sys.argv) > 1 else "", lambda: sys.exit(__doc__))()
