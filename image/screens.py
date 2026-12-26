#!/usr/bin/python3
"""A private screen for each agent session, with its own mouse, keyboard, window manager and browser.

  screens serve   the service that makes and removes screens. The user's own systemd runs it, see session.sh
  screens tools   the MCP server that gives one agent session the tools to see and use its screen
  screens list    the open screens

A session holds one connection to the service, from its first use of a tool. When that closes, because the session
ended or was killed, the service removes the screen and all that runs on it. Everything on screen N is in screen-N.slice,
which also limits its memory.

From t3os-space and desktop_mcp.py of t3os (https://github.com/pingdotgg/t3os), Copyright (c) 2026 T3 Tools Inc., MIT.
"""

import base64
import contextlib
import glob
import inspect
import json
import os
import re
import secrets
import shutil
import socket
import socketserver
import subprocess
import sys
import threading
import time
import uuid

DIR = os.environ.get("SCREENS_DIR", "/tmp/roamspace-screens")
SOCK = f"{DIR}/service.sock"
# Of the browser. It can get large, so it is not in memory, and not in a save.
PROFILES = "/state/cache/screens"
MOST = 40
SIZE = "1440x900"


def display(n: int) -> str:
    return f":{100 + n}"


def port(n: int) -> int:
    return 5910 + n


# ---------------------------------------------------------------- the service


def tailscale(*args: str) -> str:
    """Empty without Tailscale. The screens work without it too, but then nobody can watch."""
    with contextlib.suppress(OSError, subprocess.TimeoutExpired):
        out = subprocess.run(["tailscale", *args], capture_output=True, text=True, timeout=10)
        return out.stdout if out.returncode == 0 else ""
    return ""


def start_on(n: int, *argv: str, cwd: str = "/state/workspaces", log: str = "/dev/null") -> None:
    subprocess.run(
        ["systemd-run", "--user", "--quiet", "--collect", f"--slice=screen-{n}.slice",
         f"--setenv=DISPLAY={display(n)}", f"--working-directory={cwd}",
         f"--property=StandardOutput=append:{log}", f"--property=StandardError=append:{log}", "--",
         *(one.replace("$", "$$") for one in argv)],  # systemd would fill in variables itself
        check=True, capture_output=True, text=True, timeout=20)


def served() -> dict:
    """What Tailscale passes on, by port. It says `null` if that is nothing."""
    try:
        return (json.loads(tailscale("serve", "status", "--json") or "null") or {}).get("TCP") or {}
    except (ValueError, AttributeError):
        return {}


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


class Screens:
    def __init__(self) -> None:
        self.live: dict[int, str] = {}
        self.last = 0
        self.shared: set[int] = set()
        self.lock = threading.Lock()
        self.sharing = threading.Lock()  # two changes at once would undo each other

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
        shutil.rmtree(folder, ignore_errors=True)
        os.makedirs(folder, mode=0o700)
        # VNC uses no more than 8 characters. It is gone with the screen.
        password = "".join(secrets.choice("abcdefghijkmnopqrstuvwxyz23456789") for _ in range(8))
        hidden = subprocess.run(["tigervncpasswd", "-f"], input=password.encode(), capture_output=True, check=True)
        with open(f"{folder}/password", "wb") as file:
            file.write(hidden.stdout)
        start_on(n, "Xtigervnc", display(n), "-geometry", SIZE, "-depth", "24", "-localhost", "-rfbport", str(port(n)),
                 "-SecurityTypes", "VncAuth", "-PasswordFile", f"{folder}/password", "-AlwaysShared",
                 "-desktop", f"{os.uname().nodename}, screen {n}", log=f"{folder}/x.log")
        for _ in range(100):
            if answers(n):
                break
            time.sleep(0.1)
        else:
            with open(f"{folder}/x.log", errors="replace") as file:
                raise RuntimeError(f"The screen did not start. {file.read()[-1500:]}")
        start_on(n, "openbox", log=f"{folder}/openbox.log")
        return {"n": n, "display": display(n), "password": password}

    def share(self, n: int) -> str:
        """The address for a VNC viewer on the owner's tailnet, or nothing. Only when someone asks for it."""
        with self.sharing:
            try:
                name = json.loads(tailscale("status", "--json"))["Self"]["DNSName"].rstrip(".")
            except (ValueError, KeyError, TypeError):
                return ""
            self.shared.add(n)
            tailscale("serve", "--bg", "--tcp", str(port(n)), f"tcp://localhost:{port(n)}")
            is_on = served().get(str(port(n)), {}).get("TCPForward") == f"localhost:{port(n)}"
            return f"vnc://{name}:{port(n)}" if name and is_on else ""

    def unshare(self, numbers: list[int]) -> None:
        with self.sharing:
            known = served()
            for n in numbers:
                if known.get(str(port(n)), {}).get("TCPForward") == f"localhost:{port(n)}":
                    tailscale("serve", f"--tcp={port(n)}", "off")

    def remove(self, n: int) -> None:
        """Programs from an agent's own shell are not in the slice. They lose their screen, and end by that."""
        # Without Tailscale, asking it takes seconds.
        if n in self.shared:
            self.unshare([n])
            self.shared.discard(n)
        subprocess.run(["systemctl", "--user", "stop", f"screen-{n}.slice"], capture_output=True)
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
                    elif asked["op"] == "run" and n is not None:
                        log = f"{DIR}/{n}/{uuid.uuid4().hex[:8]}.log"
                        start_on(n, *asked["argv"], cwd=asked["cwd"], log=log)
                        reply = {"log": log}
                    elif asked["op"] == "watch" and n is not None:
                        reply = {"watch": screens.share(n)}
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


def serve() -> None:
    os.makedirs(DIR, mode=0o700, exist_ok=True)
    # Two X servers that start at the same moment would both make it, and then one of them fails.
    os.makedirs("/tmp/.X11-unix", exist_ok=True)
    os.chmod("/tmp/.X11-unix", 0o1777)
    screens = Screens()
    # Of a service that ended before this one. Their sessions make new ones.
    left = [int(os.path.basename(one)) for one in glob.glob(f"{DIR}/[0-9]*")]
    for n in left:
        screens.remove(n)
    screens.unshare(list(range(1, MOST + 1)))
    shutil.rmtree(PROFILES, ignore_errors=True)
    with contextlib.suppress(FileNotFoundError):
        os.remove(SOCK)
    with Server(SOCK, Session) as server:
        server.screens = screens  # type: ignore[attr-defined]
        server.serve_forever()


# ---------------------------------------------------------------- the tools

ABOUT = """You have a private screen, with its own mouse, keyboard and browser. It starts when you first use one of these
tools. Use it for programs with a window, and for a website where the user has to sign in or wants to watch. For your own
tests of a web page, a headless browser is faster. The screen and all programs on it stop when your session ends."""

BUTTONS = {"left": "1", "middle": "2", "right": "3"}
WHEEL = {"up": "4", "down": "5", "left": "6", "right": "7"}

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
    """This session's screen. Makes it at the first use, and again if it is gone."""
    with lock:
        if "n" in mine and is_open() and answers(mine["n"]):
            return dict(mine)
        was_there = "n" in mine
        if "conn" in mine:
            mine["io"].close()
            mine["conn"].close()
        mine.clear()
        conn = socket.socket(socket.AF_UNIX)
        try:
            conn.connect(SOCK)
        except OSError:
            conn.close()
            raise RuntimeError("This workspace has no screens. Its machine needs Podman, or Docker 28 or newer, and the "
                               "workspace a restart with the newest roamspace. Tell the user. Just after a start, try again in a minute.") from None
        mine.update(conn=conn, io=conn.makefile("rw"))
        mine.update(ask({"op": "create", "label": os.path.basename(os.getcwd())}))
        if was_there:
            raise RuntimeError("Your screen was gone, with all programs on it. You have a new, empty one now.")
        return dict(mine)


def run(*args: str, timeout: float = 30) -> bytes:
    out = subprocess.run(args, env={**os.environ, "DISPLAY": screen()["display"]}, capture_output=True, timeout=timeout)
    errors = out.stderr.decode(errors="replace").strip()
    # xdotool only warns about a key that it does not know.
    if out.returncode != 0 or "No such key name" in errors:
        raise RuntimeError(errors or f"{args[0]} failed")
    return out.stdout


def spawn(*argv: str) -> str:
    screen()
    with lock:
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


@tool
def screen_info() -> str:
    """Get your screen: its DISPLAY for programs that you start from a shell, and how the user can watch it and take over.
    Give the user the address and the password only if they want to watch or have to sign in somewhere."""
    s = screen()
    with lock:
        address = ask({"op": "watch"})["watch"]
    watch = (f"The user can watch and take over with a VNC viewer on their tailnet: {address}, password {s['password']}. "
             "On a Mac: Finder, Go, Connect to Server." if address else
             "The user cannot watch it: this workspace is not on Tailscale. Show them screenshots.")
    return f"Your screen is {SIZE}. For a program that you start from a shell, set DISPLAY={s['display']}. {watch}"


@tool
def screenshot():
    """See your whole screen. The other tools use the pixels of this image."""
    return run("import", "-window", "root", "png:-")


def point(x: int, y: int, *args: str) -> str:
    with input_lock:
        run("xdotool", "mousemove", str(x), str(y), *args)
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
        # xdotool sends no key for a line break in some programs. A letter that is not on the keyboard gets one for a
        # moment, and slow programs need that moment.
        for i, line in enumerate(text.split("\n")):
            if i > 0:
                run("xdotool", "key", "Return")
            if line:
                delay = 12 if line.isascii() else 60
                run("xdotool", "type", "--delay", str(delay), "--", line, timeout=30 + len(line) * delay / 250)
    return "ok"


@tool
def key(keys: str) -> str:
    """Press keys, such as "Return", "ctrl+l" or "alt+Tab". With spaces, one after the other: "ctrl+a BackSpace"."""
    with input_lock:
        run("xdotool", "key", "--clearmodifiers", "--", *keys.split())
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
            rows.append(f"{' '.join(place)} {title[1] if title else ''}")
    return "\n".join(rows) or "There are no windows."


@tool
def open_url(url: str) -> str:
    """Open a web page in the browser on your screen. Its sign-ins are gone when your session ends."""
    if not re.match(r"(https?|file|about|data):", url):
        raise RuntimeError("Give the whole address, such as https://example.com.")
    spawn("chromium", "--no-sandbox", "--test-type", "--ozone-platform=x11", "--password-store=basic", "--no-first-run",
          "--no-default-browser-check", "--start-maximized", f"--user-data-dir={PROFILES}/{screen()['n']}", url)
    return "It is opening. Take a screenshot in a moment."


@tool
def launch(command: str) -> str:
    """Start a program with a window on your screen, in your working directory. This does not wait for it."""
    return f"It is starting. What it prints is in {spawn('bash', '-lc', command)}."


@tool
def wait(seconds: float = 1.0) -> str:
    """Wait for up to 30 seconds, while something loads."""
    time.sleep(max(0, min(seconds, 30)))
    return "ok"


output_lock = threading.Lock()


def send(message: dict) -> None:
    with output_lock:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        sys.stdout.flush()


def call(rid, params: dict) -> None:
    try:
        out = TOOLS[params["name"]][0](**(params.get("arguments") or {}))
        content = ({"type": "image", "data": base64.b64encode(out).decode(), "mimeType": "image/png"}
                   if isinstance(out, bytes) else {"type": "text", "text": out})
        send({"id": rid, "result": {"content": [content]}})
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


def show() -> None:
    with socket.socket(socket.AF_UNIX) as conn:
        conn.connect(SOCK)
        conn.sendall(b'{"op": "list"}\n')
        for n, label in json.loads(conn.makefile().readline())["screens"]:
            print(f"{n}\t{display(n)}\t{label}")


if __name__ == "__main__":
    {"serve": serve, "tools": tools, "list": show}.get(sys.argv[1] if len(sys.argv) > 1 else "", lambda: sys.exit(__doc__))()
