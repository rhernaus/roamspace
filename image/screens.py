#!/usr/bin/python3
"""A private screen for each agent session, with its own mouse, keyboard, window manager and browser.

  screens serve   the service that makes and removes screens, and shows them on web pages: one for each (screen.html), and the
                  main screen, with all of them (main.html). The user's own systemd runs it, see session.sh. After an update, it
                  ends as soon as there is no screen, and systemd starts the new one
  screens tools   the MCP server that gives one agent session, or each session of OpenCode, the tools for its screen
  screens list    the open screens
  screens main    the addresses of the main screen and of all others, with their passwords
  screens browser asks for the browser with the sign-ins, for browser.sh. Fails if someone still uses it
  screens away ID says that this session of OpenCode stopped, for opencode.js

A session holds one connection to the service, from its first use of a tool. When that closes, because the session
ended or was killed, its screen waits for it for half an hour. T3 Code ends an agent that does nothing for two minutes, and
starts it again with the next message, while the user may still be busy on the screen. After half an hour, the service removes the
screen and all that runs on it. Everything on screen N is in screen-N.slice, which also limits its memory.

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
import math
import os
import re
import secrets
import select
import shutil
import signal
import socket
import socketserver
import sqlite3
import struct
import subprocess
import sys
import threading
import time
import uuid

# These variables are for a second service, such as in a test. It must not touch the screens of the first one.
DIR = os.environ.get("SCREENS_DIR", "/tmp/roamspace-screens")
CACHE = os.environ.get("SCREENS_CACHE", "/tmp/cache")
BROWSER = os.environ.get("SCREENS_BROWSER", "/state/browser")
FIRST = int(os.environ.get("SCREENS_FIRST", "1"))
SOCK = f"{DIR}/service.sock"
# Copies of the browser's profile, for who comes second. See browser.sh, also for the lock.
PROFILES = f"{CACHE}/screens"
DIVIDED = "/run/roamspace/divided"  # see as-root.sh
BROWSER_LOCK = f"{CACHE}/roamspace/browser"
# A file for each agent session, with its display. bash-env.sh reads it for the agent's own shell.
SESSIONS = f"{DIR}/by-session"
# What the pages use.
NOVNC = os.environ.get("SCREENS_NOVNC", "/opt/roamspace/share/novnc")
# The pages, and how programs find what opens a link: browser.sh, see chrome.desktop. bash-env.sh does that for an agent's own shell.
SHARE = os.environ.get("SCREENS_SHARE", "/opt/roamspace/share")
# Of the window manager. Who has settings of their own there keeps them.
OPENBOX = "/opt/roamspace/lib/openbox.xml"
XTERM = "/opt/roamspace/lib/xterm"
OWN_OPENBOX = (os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")) + "/openbox/rc.xml"
# T3 Code's database, and how it knows the title of the thread that has a session. See src/t3.ts.
THREADS = os.environ.get("SCREENS_THREADS", "/state/t3/userdata/statev2.sqlite")
TITLE_OF_SESSION = """SELECT thread.title FROM orchestration_v2_projection_provider_threads AS its
JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
WHERE json_extract(its.payload_json, '$.nativeThreadRef.nativeId') = ? ORDER BY its.updated_at DESC LIMIT 1"""
LONGEST_TITLE = 60
MOST = 40
MAIN = FIRST + MOST  # the page with all screens has a number too, but no screen
WALLPAPER = os.path.expanduser("~/.config/roamspace/wallpaper.png")
SIZE = "1440x900"
# How long the agent's own input waits after the user's last click or key, in seconds.
PAUSE = 10
# How long a screen waits for its session to come back, and how many can wait at once. Each can hold a browser.
KEEP = float(os.environ.get("SCREENS_KEEP", 30 * 60))
KEEP_MOST = 3
# Someone who signs in also looks for a password or a code. So for this long after their last click or key, nothing ends their
# screen or its browser.
BUSY = float(os.environ.get("SCREENS_BUSY", 5 * 60))
AGENTS = ("claude", "codex", "opencode")
SHELLS = ("bash", "sh", "dash", "zsh", "fish")
# What the screen's keyboard gets besides that of a US one, see add_keys. Characters in pairs: without and with Shift.
KEYPAD = [f"KP_{n}" for n in range(10)]
LETTERS = "àáâãäåæçèéêëìíîïðñòóôõöøùúûüýþ"
OTHERS = "ß¡¿«»§°·€£¢¥¤©®±×÷¹²³µ¶¼½¾¬¦¨¯´¸ªº–—‘’“”„‚…•‹›™←→↑↓≤≥≠"
PAIRS = [*zip(LETTERS, LETTERS.upper()), *["ÿŸ", "œŒ", "šŠ", "žŽ", "łŁ"], *zip(OTHERS[::2], OTHERS[1::2])]


def display(n: int) -> str:
    return f":{100 + n}"


def port(n: int) -> int:
    """Of its VNC server."""
    return 5910 + n


PAGES = port(FIRST - 1)  # the web page's


def new_password() -> str:
    """VNC uses no more than 8 characters."""
    return "".join(secrets.choice("abcdefghijkmnopqrstuvwxyz23456789") for _ in range(8))


def title_of(session: str) -> str:
    """Of its thread, as it is now: T3 Code thinks of one during the first turn, and the user can change it. Empty if there is none,
    such as for an agent that someone started in a terminal."""
    row = None
    with contextlib.suppress(sqlite3.Error), contextlib.closing(sqlite3.connect(f"file:{THREADS}?mode=ro", uri=True, timeout=1)) as db:
        row = db.execute(TITLE_OF_SESSION, (session,)).fetchone()
    # An agent can choose a title too, and this also goes to the user's terminal.
    title = " ".join("".join(sign if sign.isprintable() else " " for sign in str(row[0] if row else "")).split())
    return title if len(title) <= LONGEST_TITLE else f"{title[:LONGEST_TITLE - 1]}…"


def erase(path: str) -> None:
    """The only thing here that removes a file or a folder. It takes what is really below one of this program's own folders, and
    never such a folder itself. All else is an error, and stays. What is not there is fine."""
    real = os.path.realpath(path)
    # At least two deep: with a mistake in the settings, a folder of its own could be / or /state.
    own = [os.path.realpath(one) for one in (DIR, PROFILES) if one.startswith("/")]
    if not path.startswith("/") or os.path.islink(path) or not any(one.count("/") > 1 and real.startswith(f"{one}/") for one in own):
        raise ValueError(f"{path!r} is not in a folder of the screens, so it stays")
    if os.path.isdir(real):
        shutil.rmtree(real, ignore_errors=True)
    else:
        with contextlib.suppress(FileNotFoundError):
            os.remove(real)


# ---------------------------------------------------------------- the service


def start_on(n: int, *argv: str, cwd: str = "/state/workspaces", log: str = "/dev/null") -> str:
    """Gives the name that systemd knows it by, as long as it runs."""
    unit = f"screen-{n}-{secrets.token_hex(6)}.service"
    # systemd would look in a path of its own.
    argv = (shutil.which(argv[0]) or argv[0], *argv[1:])
    subprocess.run(
        ["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}", f"--slice=screen-{n}.slice",
         f"--setenv=DISPLAY={display(n)}", f"--setenv=XDG_DATA_DIRS={SHARE}:/usr/local/share:/usr/share",
         f"--property=WorkingDirectory={cwd}",  # its own option takes / for the home folder
         *(f"--setenv={name}={value}" for name, value in os.environ.items() if name.startswith("SCREENS_")),
         # The browser's helpers still write new sign-ins after it ended, and one tab that uses too much memory ends alone.
         "--property=ExitType=cgroup", "--property=OOMPolicy=continue",
         # Or one that does not want to end keeps the whole screen for a minute and a half.
         "--property=TimeoutStopSec=10",
         f"--property=StandardOutput=append:{log}", f"--property=StandardError=append:{log}", "--",
         *(one.replace("$", "$$") for one in argv)],  # systemd would fill in variables itself
        check=True, capture_output=True, text=True, timeout=300)
    return unit


def browser_with(profile: str) -> str:
    """For pgrep and pkill. Not every process that names it: that can also be a script of an agent."""
    return f"^[^ ]*/chrome .*--user-data-dir={profile}( |$)"


def kill_browser(profile: str) -> None:
    """All processes of the browser with this profile, until there are none, for at most a minute."""
    end = time.monotonic() + 60
    while time.monotonic() < end and subprocess.run(["pkill", "-KILL", "-f", "--", browser_with(profile)]).returncode == 0:
        time.sleep(0.05)


def wait_for_browser(profile: str) -> None:
    """Until all of its processes ended. Chrome sometimes hangs then. After a minute it wrote what it had to, and is ended. Not
    those of a browser that another screen starts meanwhile."""
    end = time.monotonic() + 60
    for pid in subprocess.run(["pgrep", "-f", "--", browser_with(profile)], capture_output=True, text=True).stdout.split():
        with contextlib.suppress(OSError):
            held = os.pidfd_open(int(pid))
            try:
                # It has something to read when that one ended.
                if not select.select([held], [], [], max(0, end - time.monotonic()))[0]:
                    signal.pidfd_send_signal(held, signal.SIGKILL)
            finally:
                os.close(held)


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


def add_keys(n: int) -> None:
    """Common letters and signs, on keys that only a real keyboard has, such as for the brightness. To type a character without
    a key, the keyboard has to change, and a program that is slow to notice loses it. So this comes before any program."""
    shown = {**os.environ, "DISPLAY": display(n)}
    keyboard = subprocess.run(["xmodmap", "-pke"], env=shown, capture_output=True, text=True, check=True, timeout=300).stdout
    # Not the empty ones: for what the user types, the X server itself needs those.
    unused = re.findall(r"^keycode +(\d+) = XF86(?!Back|Forward|Reload|HomePage|Audio)", keyboard, re.M)
    names = [*((one, one) for one in KEYPAD), *(tuple(f"U{ord(each):04X}" for each in pair) for pair in PAIRS)]
    lines = "".join(f"keycode {code} = {plain} {shifted}\n" for code, (plain, shifted) in zip(unused, names))
    subprocess.run(["xmodmap", "-"], input=lines, env=shown, capture_output=True, text=True, check=True, timeout=300)


def browser_in_use() -> tuple[int, int] | None:
    """The screen and the process of the browser with the sign-ins."""
    with contextlib.suppress(OSError, ValueError), open(BROWSER_LOCK) as file:
        shown, pid = file.read().split()
        with open(f"/proc/{pid}/cmdline") as command:
            # Chrome can write its own command again, with spaces.
            if re.search(rf"--user-data-dir={re.escape(BROWSER)}[\0 ]", command.read()):
                return int(shown.removeprefix(":")) - 100, int(pid)
    return None


ending: set[int] = set()  # browsers that write down their sign-ins now


def end_kept_browser(n: int) -> None:
    """The browser writes down new sign-ins when it ends, and cannot do that anymore without its screen."""
    used = browser_in_use()
    pid = used[1] if used and used[0] == n else 0
    # Only once, also if its screen goes while another agent asks for it: at the second signal, Chrome ends at once.
    first = pid not in ending
    if pid and first:
        ending.add(pid)
        with contextlib.suppress(OSError):
            # Not SIGTERM: Chrome then thinks that the whole computer stops, hurries, and can lose what it did not write yet.
            os.kill(pid, signal.SIGINT)
    with contextlib.suppress(OSError), open(BROWSER_LOCK) as file:
        if file.read().split()[:1] == [display(n)]:
            # One of its helpers writes them, and ends some moments after the browser itself, also if the user closed that.
            wait_for_browser(BROWSER)
    if first:
        ending.discard(pid)


# ---- What an agent's own shell started on its screen. It is not in the slice.


def environment(pid: int) -> dict[str, str]:
    """As it was at the start of the process. Empty for a process of someone else."""
    with contextlib.suppress(OSError), open(f"/proc/{pid}/environ", errors="replace") as file:
        return dict(one.partition("=")[::2] for one in file.read().split("\0"))
    return {}


def session_of(pid: int) -> str:
    """Of the agent whose shell started it. bash-env.sh says which one that is, for as long as no other agent came in between."""
    env = environment(pid)
    known = [env.get(name, "") for name in ("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID")]
    if env.get("ROAMSPACE_SESSIONS") == "/".join(known):
        return env.get("ROAMSPACE_SESSION", "")
    return "" if len(list(filter(None, known))) > 1 else "".join(known)


def parent(pid: int) -> int:
    with contextlib.suppress(OSError), open(f"/proc/{pid}/stat", errors="replace") as file:
        return int(file.read().rsplit(")", 1)[1].split()[1])
    return 0


def names_of(pid: int) -> list[str]:
    """Of its program, and of the script that this runs."""
    with contextlib.suppress(OSError), open(f"/proc/{pid}/comm", errors="replace") as name, \
            open(f"/proc/{pid}/cmdline", errors="replace") as command:
        return [name.read().strip(), *map(os.path.basename, command.read().split("\0")[:2])]
    return [""]


def is_agent(pid: int) -> bool:
    return any(name.partition(".")[0] in AGENTS for name in names_of(pid))


def above(pid: int) -> list[int]:
    found: list[int] = []
    while (pid := parent(pid)) > 1 and pid not in found:
        found.append(pid)
    return found


def shown_from_shell(n: int, session: str) -> list[int]:
    """The programs that show something on screen n now, and that a shell of this session started outside of the slice."""
    out = subprocess.run(["ss", "-xnpH"], capture_output=True, text=True, errors="replace", timeout=60).stdout
    # For each connection to the X server: the number of the program's end, and then who has that.
    ends = set(re.findall(rf"@?/tmp/\.X11-unix/X{100 + n} \d+ +\S+ (\d+)", out))
    clients = {int(pid) for line in out.splitlines() if (at := re.search(r" \* (\d+) +\S+ \d+ ", line)) and at[1] in ends
               for pid in re.findall(r"pid=(\d+)", line)}
    found = []
    for pid in clients:
        # Someone else can be in there too: all sessions share one tmux, and an agent can have started another agent.
        others = above(pid)
        if session_of(pid) != session or is_agent(pid) or any(names_of(one)[0].startswith("tmux") for one in others) \
                or any(is_agent(one) and session_of(one) for one in others):
            continue
        with contextlib.suppress(OSError), open(f"/proc/{pid}/cgroup") as file:
            if f"/screen-{n}.slice/" in file.read():
                continue
        found.append(pid)
        # A shell could start it again and again.
        for one in others:
            if names_of(one)[0] not in SHELLS or session_of(one) != session:
                break
            found.append(one)
    if found:
        everyone = [int(one) for one in os.listdir("/proc") if one.isdigit()]
        needed = {one for pid in everyone if is_agent(pid) for one in above(pid)}
        found = [pid for pid in found if pid not in needed]
    return found


def end_from_shell(n: int, session: str) -> None:
    """Asks them to end until there are none, and after ten seconds no longer asks."""
    end = time.monotonic() + 10
    asked: set[int] = set()
    while session:
        # The kernel uses the number of a process again. This holds on to the process itself, and only then is it looked at.
        held: dict[int, int] = {}
        try:
            for pid in shown_from_shell(n, session):
                with contextlib.suppress(OSError):
                    held[pid] = os.pidfd_open(pid)
            sure = set(shown_from_shell(n, session)) & set(held) if held else set()
            late = time.monotonic() > end
            for pid in sure:
                if late or pid not in asked:
                    with contextlib.suppress(OSError):
                        signal.pidfd_send_signal(held[pid], signal.SIGKILL if late else signal.SIGTERM)
            asked = sure
        finally:
            for one in held.values():
                os.close(one)
        if not sure or time.monotonic() > end + 10:
            return
        time.sleep(0.05)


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
        self.last = FIRST - 1
        self.lock = threading.Lock()
        self.passwords: dict[int, str] = {}
        self.used: dict[int, float] = {}  # when the user last clicked or typed there
        self.sessions: dict[int, str] = {}
        self.agents: dict[int, socket.socket] = {}  # the connection with its session
        self.given: dict[int, dict] = {}  # what a session gets to know about its screen
        self.waiting: dict[int, threading.Event] = {}  # for its session, the oldest first. The event ends that
        self.leaving: set[int] = set()  # what runs there ends now
        self.news: dict[str, str] = {}  # for a session that comes back: what happened meanwhile
        self.has_page = False
        self.main = new_password()  # opens the page with all screens

    def name(self, n: int, session: str) -> None:
        """Tells the shells of an agent session which screen is theirs."""
        if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", session):
            self.sessions[n] = session
            os.makedirs(SESSIONS, mode=0o700, exist_ok=True)
            with open(f"{SESSIONS}/.{session}", "w") as file:
                file.write(display(n) + "\n")
            os.replace(f"{SESSIONS}/.{session}", f"{SESSIONS}/{session}")

    @staticmethod
    def forget(n: int) -> str:
        """From now on, no new shell gets this screen. Gives the session that had it, also if an earlier service made it."""
        session = ""
        for file in glob.glob(f"{SESSIONS}/*"):
            with contextlib.suppress(OSError), open(file) as named:
                if named.read().strip() == display(n):
                    erase(file)
                    session = os.path.basename(file)
        return session

    def in_use(self, n: int, seconds: float) -> bool:
        return time.monotonic() - self.used.get(n, -math.inf) < seconds

    def open(self, label: str, session: str) -> dict:
        """The screen that waits for this session, or a new one."""
        with self.lock:
            n = next((n for n in reversed(self.waiting) if self.sessions[n] == session), None)
            if n is not None:
                self.waiting.pop(n).set()
                if answers(n):
                    self.name(n, session)
                    return {**self.given[n], "news": self.news.pop(session, "back")}
        if n is not None:
            self.remove(n)
            self.news[session] = "gone"
        made = self.create(label)
        self.name(made["n"], session)
        self.given[made["n"]] = made
        return {**made, "news": self.news.pop(session, "")}

    def away(self, session: str) -> None:
        """Its turn is over, and its tools still run. Without its connection, the screen waits, until its next call."""
        with self.lock:
            for n, its in self.sessions.items():
                if its == session and n in self.agents and n not in self.waiting:
                    self.agents[n].shutdown(socket.SHUT_RDWR)

    def release(self, n: int) -> None:
        """Its session is not there anymore. Takes until the screen is gone, or has its session back."""
        over, end = threading.Event(), time.monotonic() + KEEP
        with self.lock:
            session = self.sessions.get(n, "")
            waits = bool(session) and KEEP > 0 and answers(n)
            if waits:
                self.forget(n)
                self.waiting[n] = over
                left = [one for one, its in self.waiting.items() if not its.is_set()]
                for one in [one for one in left if not self.in_use(one, BUSY)][:max(0, len(left) - KEEP_MOST)]:
                    self.waiting[one].set()
        while waits and not over.wait(max(0, end - time.monotonic())) and self.in_use(n, BUSY):
            end = time.monotonic() + 1  # until the user is done
        with self.lock:
            if waits:
                if self.waiting.get(n) is not over:
                    return
                del self.waiting[n]
                self.leaving.add(n)
                self.news[session] = "gone"
        self.remove(n)

    def give_up_browser(self) -> bool:
        """For a screen with an agent, if one that waits has the browser with the sign-ins, or one that goes now."""
        with self.lock:
            used = browser_in_use()
            if not used:
                # It ended just now, or browser.sh is about to become one.
                with contextlib.suppress(OSError, ValueError, IndexError), open(BROWSER_LOCK) as file:
                    return not os.path.exists(f"/proc/{int(file.read().split()[1])}")
                return True
            n = used[0]
            if n not in self.leaving:
                if n not in self.waiting or self.in_use(n, BUSY):
                    return False
                self.news[self.sessions[n]] = "browser"
        end_kept_browser(n)
        return True

    def create(self, label: str) -> dict:
        with self.lock:
            # Not the number that was free last: a program from an agent's own shell may still look for its old screen.
            order = [(self.last - FIRST + 1 + i) % MOST + FIRST for i in range(MOST)]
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
            erase(old)
        os.makedirs(folder, mode=0o700)
        password = new_password()  # gone with the screen
        hidden = subprocess.run(["tigervncpasswd", "-f"], input=password.encode(), capture_output=True, check=True)
        with open(f"{folder}/password", "wb") as file:
            file.write(hidden.stdout)
        gpu = [one for one in sorted(glob.glob("/dev/dri/renderD*")) if os.access(one, os.R_OK | os.W_OK)][:1]
        def serve_x(seconds: float, *drawn: str) -> None:
            unit = start_on(n, "Xtigervnc", display(n), "-geometry", SIZE, "-depth", "24", "-localhost", "-rfbport", str(port(n)),
                     "-SecurityTypes", "VncAuth", "-PasswordFile", f"{folder}/password", "-AlwaysShared",
                     # To the server, everyone comes from this machine. Some wrong passwords would keep the user out too.
                     "-UseBlacklist=0",
                     # The agent works with the pixels of this size.
                     "-AcceptSetDesktopSize=0",
                     # Only what someone copies. Not each text that they select.
                     "-SendPrimary=0",
                     "-desktop", f"{os.uname().nodename}, screen {n}",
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
        add_keys(n)
        subprocess.run(["xrdb", "-nocpp", "-merge", XTERM], env={**os.environ, "DISPLAY": display(n)}, capture_output=True, timeout=300)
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
        with self.lock:
            self.leaving.add(n)
        session = self.forget(n) or self.sessions.get(n, "")
        self.passwords.pop(n, None)
        end_kept_browser(n)
        # Before the X server goes, because that knows who they are. Whoever is not found loses its screen, and ends by that.
        end_from_shell(n, session)
        subprocess.run(["systemctl", "--user", "stop", f"screen-{n}.slice"], capture_output=True)
        # One that is not in the slice still writes in its copy, and then a part of that would stay.
        kill_browser(f"{PROFILES}/{n}")
        for folder in (f"{DIR}/{n}", f"{PROFILES}/{n}"):
            erase(folder)
        with self.lock:
            for about in (self.live, self.used, self.sessions, self.agents, self.given):
                about.pop(n, None)  # type: ignore[attr-defined]
            self.leaving.discard(n)

    def names(self) -> dict[int, str]:
        """Each has the title of its thread, or else the name of its folder."""
        with self.lock:
            known = [(n, label, self.sessions.get(n, ""), n in self.waiting) for n, label in self.live.items()]
        return {n: (title_of(session) or label) + (", waits for its agent" if waits else "") for n, label, session, waits in known}

    def all(self) -> list[tuple[int, str, str]]:
        """With their names and passwords."""
        passwords = dict(self.passwords)
        return [(n, name, passwords[n]) for n, name in sorted(self.names().items()) if n in passwords]

    def about(self, n: int, password: str) -> dict | None:
        """What its page shows besides the screen itself."""
        known = self.main if n == MAIN else self.passwords.get(n)
        if not known or not secrets.compare_digest(password.encode(), known.encode()):
            return None
        # See browser.sh for the copy.
        return {"screens": self.all()} if n == MAIN else {"copy": os.path.isdir(f"{PROFILES}/{n}")}


class Session(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        screens: Screens = self.server.screens  # type: ignore[attr-defined]
        n = None
        try:
            for line in self.rfile:
                try:
                    asked = json.loads(line)
                    if asked["op"] == "create" and n is None:
                        reply = screens.open(str(asked.get("label", "")), str(asked.get("session", "")))
                        n = reply["n"]
                        screens.agents[n] = self.connection
                    elif asked["op"] == "away":
                        screens.away(asked["session"])
                        reply = {}
                    elif asked["op"] == "run" and n is not None:
                        log = f"{DIR}/{n}/{uuid.uuid4().hex[:8]}.log"
                        start_on(n, *asked["argv"], cwd=asked["cwd"], log=log)
                        reply = {"log": log}
                    elif asked["op"] == "control":
                        reply = {"user": n is not None and screens.in_use(n, PAUSE)}
                    elif asked["op"] == "browser":
                        reply = {"free": screens.give_up_browser()}
                    elif asked["op"] == "addresses":
                        reply = {"main": screens.main, "screens": screens.all()}
                    elif asked["op"] == "list":
                        reply = {"screens": sorted(screens.names().items())}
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
                screens.release(n)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class Page(http.server.BaseHTTPRequestHandler):
    """The web page of a screen, and the connection from it to the screen's VNC server, which asks for the password. And the page
    with all screens."""

    protocol_version = "HTTP/1.1"
    timeout = 60  # for a request

    def log_message(self, *_) -> None:
        pass

    def do_GET(self) -> None:
        path = self.path.partition("?")[0]
        page = re.fullmatch(r"/([1-9][0-9]{0,2})(/about)?", path)
        if page and self.headers.get("Upgrade", "").lower() == "websocket":
            return self.connect(int(page[1]))
        if page and page[2]:
            about = self.server.screens.about(int(page[1]), self.headers.get("Authorization", ""))  # type: ignore[attr-defined]
            return self.send_error(403) if about is None else self.give("application/json", json.dumps(about).encode())
        body = self.server.html[int(page[1]) == MAIN] if page else None  # type: ignore[attr-defined]
        if path.startswith("/novnc/") and path.endswith(".js"):
            file = os.path.realpath(NOVNC + path.removeprefix("/novnc"))
            if file.startswith(os.path.realpath(NOVNC) + "/"):
                with contextlib.suppress(OSError), open(file, "rb") as opened:
                    body = opened.read()
        if body is None:
            return self.send_error(404)
        self.give("text/html; charset=utf-8" if page else "text/javascript", body)

    def give(self, kind: str, body: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", kind)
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
                    screens.used[n] = time.monotonic()
            elif kind == 9:
                self.frame(10, data)
            elif kind == 8:
                return self.frame(8, b"")


class Pages(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, *_) -> None:
        pass  # a browser that went away


# What the service reads only once. An update puts newer ones in their place.
OWN = [f"{SHARE}/screen.html", f"{SHARE}/main.html", __file__]


def versions() -> list[tuple[int, int]]:
    return [(one.st_ino, one.st_mtime_ns) for one in map(os.stat, OWN)]


def end_if_older(screens: Screens, mine: list[tuple[int, int]]) -> None:
    while True:
        time.sleep(10)
        with screens.lock:  # so no screen can begin meanwhile
            if not screens.live and versions() != mine:
                os._exit(0)


def serve() -> None:
    mine = versions()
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
    screens.last = max(left, default=FIRST - 1)
    erase(SOCK)
    with Server(SOCK, Session) as server:
        server.screens = screens  # type: ignore[attr-defined]
        try:
            pages = Pages(("127.0.0.1", PAGES), Page)
            pages.screens = screens  # type: ignore[attr-defined]
            pages.html = [open(page, "rb").read() for page in OWN[:2]]  # type: ignore[attr-defined]
            screens.has_page = True
            threading.Thread(target=pages.serve_forever, daemon=True).start()
        except OSError as error:
            print(f"Nobody can watch the screens: {error}", file=sys.stderr)
        threading.Thread(target=end_if_older, args=(screens, mine), daemon=True).start()
        server.serve_forever()


# ---------------------------------------------------------------- the tools

ABOUT = """You have a private screen, with its own mouse, keyboard and browser. It starts when you first use one of these
tools. Use it for programs with a window, and for every website where the user signs in or wants to watch. Its browser keeps the
sign-ins for all agents, and T3 Code's preview (`preview_*`) has other ones. Does a site ask for a password or a code? Run
`workspace-sign-in` in your shell: it fills in the login that the user saved. If there is none, ask them for it with `request_secret` and
`delivery: "file"`, and give type_text that file, or save it for the next time: `workspace-sign-in --help`. That also says how
you get a passkey of your own. Only for the rest, such as a tap on their phone, they have to take control. For your own tests of a web
page, a headless browser is faster, such as `google-chrome --headless`. When you end your turn, the screen and its programs stay for up to 30 minutes, so the user can go on there, and your next use of a tool gives it back to you.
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


def folder() -> str:
    """The working directory. An agent can delete that, such as a worktree, and perhaps make it again. Without one, not the
    home folder: a command could change a file there."""
    try:
        return os.getcwd()
    except FileNotFoundError:
        path = os.readlink("/proc/self/cwd").removesuffix(" (deleted)")
        return path if os.path.isdir(path) else "/"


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
        mine.update(ask({"op": "create", "label": os.path.basename(folder()), "session": session}))
    except TimeoutError:
        mine.clear()
        conn.close()
        raise RuntimeError("Your screen is slow to start, such as with a busy disk. Try again in a minute.") from None
    conn.settimeout(None)
    news = mine.pop("news", "")
    if news == "browser":
        raise RuntimeError("You have your screen back, but another agent needed the browser on it, so that is closed. It wrote down "
                           "its sign-ins. Open your page again.")
    lost, had_one = had_one and news != "back" or news == "gone", False
    if lost:
        raise RuntimeError("Your screen was gone, with all programs on it. You have a new, empty one now. "
                           "Call screen_info to show it to the user again.")
    return dict(mine)


def run(*args: str, timeout: float = 30, given: str | None = None) -> bytes:
    with lock:
        shown = screen()["display"]
    out = subprocess.run(args, env={**os.environ, "DISPLAY": shown}, input=given and given.encode(), capture_output=True, timeout=timeout)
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
        return ask({"op": "run", "argv": argv, "cwd": folder()})["log"]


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
    watch and take control. Do that before you start on it."""
    with lock:
        s = screen()
    name = tailnet()
    lines = [f"Your screen is {SIZE}. New shells of yours have DISPLAY={s['display']} by themselves. "
             "If one does not, set it for a program with a window."]
    path = f"/{s['n']}#{s['password']}"
    if s["has_page"]:
        lines.append("To show it to the user, so that they can watch and take control: open this workspace's port "
                     f"{PAGES} with the path {path} in a new tab of T3 Code's preview. Leave that tab open while you use the screen, "
                     "and do not click in it yourself: use these tools. Its status says if they took "
                     "control. Then wait until they give it back.")
    if name:
        page = f"in a browser at http://{name}:{PAGES}{path}, or " if s["has_page"] else ""
        lines.append(f"If they want an address, they can also open it from their tailnet, {page}with a VNC viewer at "
                     f"vnc://{name}:{port(s['n'])}, password {s['password']}.")
    if len(lines) == 1:
        lines.append("The user cannot watch it. Show them screenshots.")
    lines.append("If the user has to do something there, such as to confirm it on their phone, end your turn. The screen stays as it is for up to 30 "
                 "minutes, with its programs, and they can use it meanwhile. After that, or if three newer ones wait, it is gone. "
                 "While you are away, only its browser can close, if another agent needs that. Sign-ins stay. When you go on, use "
                 "one of these tools before a program from your shell: that gives the screen back to you.")
    return "\n".join(lines)


@tool
def screenshot(x: int = 0, y: int = 0, width: int = 0, height: int = 0):
    """See your whole screen. The other tools use the pixels of this image. For small text and small targets, give x, y, width
    and height of a part of the screen: you get that enlarged, and how to go from its pixels to those of the screen."""
    with lock:
        before = screen()
    wide, high = map(int, SIZE.split("x"))
    part, note = [], ""
    if width or height or x or y:
        width, height = min(width or wide, wide - x), min(height or high, high - y)
        if x < 0 or y < 0 or width < 1 or height < 1:
            raise RuntimeError(f"That is not a part of the screen, which is {SIZE}.")
        times = max(1, min(8, wide // width, high // height))
        part = ["-crop", f"{width}x{height}+{x}+{y}", "+repage", "-filter", "point", "-resize", f"{times * 100}%"]
        note = (f"This is only the part from ({x}, {y}) to ({x + width - 1}, {y + height - 1}) of the screen, {times} times as large. "
                f"The other tools use the pixels of the whole screen: what is at (a, b) in this image is at ({x} + a / {times}, "
                f"{y} + b / {times}) there.")
    # Most of the time goes to compression, and more of that hardly makes it smaller.
    image = run("import", "-window", "root", *part, "-define", "png:compression-level=1", "-define", "png:compression-filter=0", "png:-")
    if windows() == "There are no windows.":
        note = f"{note} There are no windows on your screen yet. A program that just started can need a moment.".strip()
    with lock:
        if screen()["password"] != before["password"]:  # each screen has its own
            raise RuntimeError("Your screen was replaced meanwhile. Take a new screenshot.")
    return (image, note) if note else image


def act(*args: str, timeout: float = 30) -> None:
    with lock:
        may_act()
    run("xdotool", *args, timeout=timeout)


@contextlib.contextmanager
def x_server(shown: str):
    """Gives a function that asks the X server something and returns its answer, and the number of the root window."""
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(30)
        conn.connect(f"/tmp/.X11-unix/X{shown.removeprefix(':')}")
        with conn.makefile("rb") as server:
            conn.sendall(struct.pack("<BxHHHHxx", ord("l"), 11, 0, 0, 0))
            accepted, size = struct.unpack("<B5xH", server.read(8))
            about = server.read(size * 4)
            if accepted != 1:
                raise RuntimeError("The screen did not accept a connection.")

            def ask_x(request: bytes) -> bytes:
                conn.sendall(request)
                return server.read(32)

            # The root window comes after the name of the maker and the kinds of pictures.
            maker, kinds = struct.unpack_from("<H", about, 16)[0], about[21]
            yield ask_x, struct.unpack_from("<I", about, 32 + (maker + 3) // 4 * 4 + 8 * kinds)[0]


def pressed(shown: str) -> bool:
    """Whether the X server says that a mouse button is down. Openbox gets each click first, to give the window the focus. Until it
    is done with that, the button counts as down, also if xdotool let go of it."""
    with x_server(shown) as (ask_x, root):
        return struct.unpack_from("<H", ask_x(struct.pack("<BxHI", 38, 2, root)), 24)[0] >> 8 & 0x1F != 0  # QueryPointer


def dragged_by(shown: str) -> int:
    """The window that something is dragged from to another program or within a page, or was the last time."""
    with x_server(shown) as (ask_x, _):
        atom = struct.unpack_from("<I", ask_x(struct.pack("<BBHHxx16s", 16, 0, 6, 13, b"XdndSelection")), 8)[0]  # InternAtom
        return struct.unpack_from("<I", ask_x(struct.pack("<BxHI", 23, 2, atom)), 8)[0]  # GetSelectionOwner


def arrived(shown: str) -> None:
    """Or the next key would go to the window that had the focus before."""
    end = time.monotonic() + 50
    while pressed(shown):
        if time.monotonic() > end:
            raise RuntimeError("The click did not arrive yet. Take a screenshot before you type.")
        time.sleep(0.01)


def point(x: int, y: int, *args: str) -> str:
    with input_lock:
        act("mousemove", str(x), str(y), *args)
        if args:
            with lock:
                shown = screen()["display"]
            arrived(shown)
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
    with input_lock:
        with lock:
            shown = screen()["display"]
        before = dragged_by(shown)
        act("mousemove", str(x1), str(y1), "mousedown", "1", "sleep", "0.1", "mousemove", str((x1 + x2) // 2), str((y1 + y2) // 2))
        try:
            # A browser takes a moment to start the drag, and would miss the drop before that. It then says so to the X server.
            # Nothing says that a window or a slider moves, so no longer than this.
            end = time.monotonic() + 1
            while time.monotonic() < end and dragged_by(shown) in (0, before):
                time.sleep(0.02)
            # A web page only takes a drop after some movements above the target, as t3os found. abs() keeps them on the screen.
            act(*(word for x in (abs(x2 - 2), abs(x2 - 1), x2) for word in ("mousemove", str(x), str(y2), "sleep", "0.1")), "sleep", "0.2")
        finally:
            run("xdotool", "mouseup", "1")  # also if the user took over meanwhile
        arrived(shown)
    return "ok"


def keyboard() -> list[tuple[str, str]]:
    """The number of each key, and the name of what it types without Shift. Not the first ones, which xdotool takes for a digit."""
    return re.findall(r"^keycode +(\d{2,}) =(?: (\S+))?", run("xmodmap", "-pke").decode(), re.M)


def type_other(part: str) -> None:
    """Characters that are on no key. xdotool gives each one a key only for a moment, which a slow program misses. So they get one
    before, and keep it until the program had time to look, as in t3os."""
    with lock:
        may_act()
    codes = dict(zip(dict.fromkeys(part), (code for code, name in keyboard() if not name)))
    if len(codes) < len(set(part)):
        raise RuntimeError("This screen has no keys left for other characters.")
    run("xmodmap", "-", given="".join(f"keycode {code} = U{ord(one):04X} U{ord(one):04X}\n" for one, code in codes.items()))
    try:
        time.sleep(0.2)
        act("key", "--delay", "30", *(codes[one] for one in part))
        time.sleep(0.2)
    finally:
        run("xmodmap", "-", given="".join(f"keycode {code} =\n" for code in codes.values()))


@tool
def scroll(x: int, y: int, direction: str = "down", amount: int = 3) -> str:
    """Turn the mouse wheel at (x, y). direction: up, down, left or right."""
    return point(x, y, "click", "--repeat", str(amount), WHEEL[direction])


@tool
def type_text(text: str = "", file: str = "") -> str:
    """Type text into the window that has the focus. For a password or a code, give the file from `request_secret` instead of
    text: then it is not in the chat."""
    if file:
        with open(file, encoding="utf-8") as given:
            text = given.read().rstrip("\r\n")
    with input_lock:
        # In short parts, because the user can take over meanwhile. xdotool sends no key for a line break in some programs.
        text, done = text.replace("\r\n", "\n").replace("\r", "\n"), 0
        there = f"\t -~{re.escape(''.join(map(''.join, PAIRS)))}"
        try:
            for part in re.findall(rf"\n|[{there}]{{1,20}}|[^\n{there}]{{1,12}}", text):
                if part == "\n":
                    act("key", "Return")
                elif re.match(f"[{there}]", part):
                    act("type", "--delay", "12", "--", part)
                else:
                    type_other(part)
                done += len(part)
        except RuntimeError as error:
            raise RuntimeError(f"{error} Only the first {done} of {len(text)} characters are typed.") from None
    return "ok"


@tool
def key(keys: str) -> str:
    """Press keys, such as "Return", "ctrl+l" or "alt+Tab". With spaces, one after the other: "ctrl+a BackSpace"."""
    # xdotool leaves out what is empty, and takes such a number for that of a key on the keyboard.
    if wrong := [each for each in keys.split() if any(not one or re.fullmatch(r"\d{2,}", one) for one in each.split("+"))]:
        raise RuntimeError(f"Not a key: {' '.join(wrong)}. A plus is ctrl+plus, and digits go one by one. Nothing is pressed.")
    with input_lock:
        # By name, xdotool presses Alt too for F5 and for + of the keypad, and Num Lock for its digits: the keyboard has them more
        # than once. By number, it does not.
        codes = {name: code for code, name in reversed(keyboard()) if re.match(r"F\d|KP_", name)}
        try:
            act("key", "--clearmodifiers", "--", *("+".join(codes.get(one, one) for one in each.split("+")) for each in keys.split()))
        except RuntimeError as error:
            raise RuntimeError(f"{error} It pressed the other keys." if "No such key name" in str(error) else str(error)) from None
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
                "to here is gone with your screen.")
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


def pass_on(child: subprocess.Popen) -> None:
    for line in child.stdout:  # type: ignore[union-attr]
        with output_lock:
            sys.stdout.write(line)
            sys.stdout.flush()


def tools() -> None:
    """MCP over standard input and output, one message per line."""
    others: dict[str, subprocess.Popen] = {}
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
            # OpenCode has one of these for all its sessions in a folder. So each session gets a process of its own, which ends
            # with this one.
            one = str((params.get("_meta") or {}).get("ai.opencode/sessionID", ""))
            if one and one != session:
                if one not in others:
                    others[one] = subprocess.Popen([sys.executable, __file__, "tools"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                   text=True, bufsize=1, env={**os.environ, "CLAUDE_CODE_SESSION_ID": one})
                    threading.Thread(target=pass_on, args=(others[one],), daemon=True).start()
                others[one].stdin.write(line)  # type: ignore[union-attr]
                continue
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


def once(op: str, **more: str) -> dict:
    with socket.socket(socket.AF_UNIX) as conn:
        try:
            conn.connect(SOCK)
        except OSError:
            sys.exit("This workspace has no screens, or just started.")
        conn.sendall(json.dumps({"op": op, **more}).encode() + b"\n")
        reply = json.loads(conn.makefile().readline())
    return sys.exit(reply["error"]) if "error" in reply else reply


def show() -> None:
    for n, label in once("list")["screens"]:
        print(f"{n}\t{display(n)}\t{label}")


def addresses() -> None:
    name = tailnet()
    if not name:
        print(f"This workspace is not on Tailscale, so its screens have no address. In T3 Code, open its port {PAGES} in the preview.\n")
    known = once("addresses")
    for n, title, password in [(MAIN, "Main screen", known["main"]), *((n, f"Screen {n}, {label}", its) for n, label, its in known["screens"])]:
        print(f"{title}: http://{name or 'localhost'}:{PAGES}/{n}#{password}")


def away() -> None:
    once("away", session=sys.argv[2])


def ask_for_browser() -> None:
    sys.exit(0 if once("browser")["free"] else 1)


if __name__ == "__main__":
    {"serve": serve, "tools": tools, "list": show, "main": addresses, "away": away, "browser": ask_for_browser}.get(sys.argv[1] if len(sys.argv) > 1 else "", lambda: sys.exit(__doc__))()
