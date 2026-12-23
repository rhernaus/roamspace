"""Draws docs/images/*.svg. Run: python3 scripts/diagrams.py"""
from html import escape
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "docs/images"


class Fig:
    def __init__(self, name, height, title, desc):
        self.name, self.h, self.title, self.desc, self.o, self.top = name, height, title, desc, [], []

    def text(self, cls, x, y, s, extra=""):
        self.o.append(f'  <text x="{x:g}" y="{y:g}" class="{cls}"{extra}>{escape(s)}</text>')

    def host(self, label, x, y, x2, y2, cls="host"):
        self.o.append(f'  <rect x="{x}" y="{y}" width="{x2-x:g}" height="{y2-y:g}" rx="14" class="{cls}"/>')
        self.text("note", x + 16, y + 24.5, label)

    def card(self, label, note, x, y, x2, y2=None, cls="card"):
        y2 = y2 or y + 64
        self.o.append(f'  <rect x="{x}" y="{y}" width="{x2-x:g}" height="{y2-y:g}" rx="10" class="{cls}"/>')
        self.text("label", x + 13.5, y + 26 if note else y + 38, label)
        if note:
            self.text("note", x + 13.5, y + 46, note)

    def part(self, label, note, x, y, x2, rows=(), cls="card"):
        """A card with a list of `(name, what it is)`. Returns its bottom."""
        y2 = y + 62 + (22 * len(rows) + 4 if rows else 0)
        self.card(label, note, x, y, x2, y2, cls)
        for i, (name, what) in enumerate(rows):
            self.o.append(f'  <text x="{x + 13.5:g}" y="{y + 72 + 22*i:g}" class="note"><tspan class="name">{escape(name)}</tspan>  {escape(what)}</text>')
        return y2

    def line(self, *pts, cls="line", arrow=True):
        """Right-angled line with rounded corners and T3's open arrow head."""
        d = f"M{pts[0][0]} {pts[0][1]}"
        for a, b, c in zip(pts, pts[1:], pts[2:]):
            def near(p):
                sx, sy = (p[0] > b[0]) - (p[0] < b[0]), (p[1] > b[1]) - (p[1] < b[1])
                return f"{b[0] + 8*sx:g} {b[1] + 8*sy:g}"
            d += f" L{near(a)} Q{b[0]} {b[1]} {near(c)}"
        x, y = pts[-1]
        d += f" L{x} {y}"
        self.o.append(f'  <path d="{d}" class="{cls}"/>')
        if arrow:
            px, py = pts[-2]
            dx, dy = (x > px) - (x < px), (y > py) - (y < py)
            a, b = (x - 5.5*dx - 5.5*dy, y - 5.5*dy - 5.5*dx), (x - 5.5*dx + 5.5*dy, y - 5.5*dy + 5.5*dx)
            self.o.append(f'  <path d="M{a[0]:g} {a[1]:g} L{x} {y} L{b[0]:g} {b[1]:g}" class="line"/>')

    def step(self, n, x, y):
        self.o.append(f'  <circle cx="{x}" cy="{y}" r="10" class="step"/>')
        self.text("num", x, y + 4.2, str(n))

    def steps(self, x, y, rows):
        for i, (n, s) in enumerate(rows):
            at = y + 25 * i
            if n is None:
                self.text("note", x, at + 4.5, s)
            else:
                self.step(n, x + 10, at)
                self.text("note", x + 30, at + 4.5, s)

    def save(self):
        body = "\n".join(self.o)
        svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="720" height="{self.h}" viewBox="0 0 720 {self.h}" role="img" aria-labelledby="title desc">
  <title id="title">{escape(self.title)}</title>
  <desc id="desc">{escape(self.desc)}</desc>
  <style>
    text {{ font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif; fill: #f5f5f5; }}
    .label {{ font-size: 16px; font-weight: 600; }}
    .note {{ font-size: 13px; fill: #a3a3a3; }}
    .name {{ fill: #f5f5f5; font-weight: 600; }}
    .num {{ font-size: 12px; font-weight: 600; text-anchor: middle; }}
    .card {{ fill: #141414; stroke: #3a3a3a; }}
    .space {{ fill: #10201d; stroke: #2dd4bf; }}
    .next {{ fill: #080808; stroke: #2dd4bf; stroke-dasharray: 4 4; }}
    .off {{ fill: #080808; stroke: #3a3a3a; stroke-dasharray: 4 4; }}
    .host {{ fill: #080808; stroke: #2a2a2a; }}
    .lost {{ fill: #080808; stroke: #4a4a4a; stroke-dasharray: 4 4; }}
    .step {{ fill: #000; stroke: #737373; }}
    .line {{ fill: none; stroke: #737373; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }}
    .later {{ fill: none; stroke: #737373; stroke-width: 1.5; stroke-dasharray: 4 5; stroke-linecap: round; }}
  </style>
  <rect width="720" height="{self.h}" rx="16" fill="#000"/>
{body}
</svg>
'''
        (OUT / f"{self.name}.svg").write_text(svg)


def overview():
    f = Fig("overview", 457, "How roamspace fits together",
            "Your devices reach each workspace through T3 Connect or Tailscale, with one address per workspace. A workspace runs T3 Code, your agents and your code in a container on one of your machines. The roamspace service on each machine starts, saves and restarts the workspaces there. The services check ownership in your S3 bucket and upload encrypted saves to it.")
    f.card("Your devices", "Phone, web, desktop", 16.5, 132.5, 184.5)
    f.line((100.5, 197.5), (100.5, 215.5))
    f.card("Your address", "T3 Connect or Tailscale", 16.5, 216.5, 184.5)
    for i, name in enumerate(["Machine A", "Machine B"]):
        y = 16.5 + 220 * i
        f.host(name, 224.5, y, 467.5, y + 204)
        f.card("Workspace", "T3 Code, agents, your code", 240.5, y + 40, 451.5, cls="space")
        f.card("roamspace", "Starts, saves, restarts", 240.5, y + 124, 451.5)
        f.line((346.5, y + 123), (346.5, y + 105))
        f.line((185.5, 248.5), (204.5, 248.5), (204.5, y + 72), (239.5, y + 72))
        f.line((452.5, y + 156), (487.5, y + 156), (487.5, 228.5), (506.5, 228.5))
    f.host("Your S3 bucket", 507.5, 126.5, 703.5, 330.5)
    f.card("Ownership", "Who runs what", 523.5, 166.5, 687.5)
    f.card("Saves", "Encrypted", 523.5, 250.5, 687.5)
    for i, s in enumerate(["One per workspace.", "It moves along."]):
        f.text("note", 16.5, 305 + 19 * i, s)
    for i, s in enumerate(["Each machine checks", "ownership and uploads", "encrypted saves."]):
        f.text("note", 507.5, 355 + 19 * i, s)
    f.save()


def parts():
    f = Fig("parts", 850, "The parts of T3 Code and what roamspace adds",
            "A workspace is a container with an unmodified T3 Code server and one folder. The folder holds all threads, your code, the agents' own sessions, the keys and address, and installed tools. It moves as a whole from machine A to machine B, through encrypted saves in your S3 bucket. An ownership record there decides which machine may run it. Agent sign-ins and caches stay on each machine.")
    f.card("Your devices", "Phone, web and desktop show the threads", 200.5, 16.5, 519.5)
    f.line((184.5, 122.5), (184.5, 143.5)); f.line((535.5, 122.5), (535.5, 143.5), cls="later")
    f.line((360, 81.5), (360, 122.5), (184.5, 122.5), arrow=False)
    f.line((360, 81.5), (360, 122.5), (535.5, 122.5), cls="later", arrow=False)
    f.text("note", 376, 106, "T3 Connect or Tailscale, one address per workspace")
    server = [("Orchestrator", "records every step"), ("Agents", "Claude Code, Codex, others"), ("Git", "worktrees and checkpoints")]
    folder = [("Threads", "with their full history"), ("Your code", "with uncommitted work"), ("Agent memory", "their own sessions"), ("Identity", "keys and address"), ("Tools", "from mise, npm and uv")]
    for name, x, title, note, cls in (("Machine A", 16.5, "Workspace", "T3 Code in a container", "space"),
                                      ("Machine B", 367.5, "Same workspace, after a move", "Runs on one machine at a time", "next")):
        f.host(name, x, 144.5, x + 336, 676.5)
        f.card(title, note, x + 16, 184.5, x + 320, 580.5, cls)
        y = f.part("T3 Code server", "Not modified", x + 30, 248.5, x + 306, server)
        f.part("Workspace folder", "Moves as a whole", x + 30, y + 12, x + 306, folder)
        f.card("roamspace", "Starts, saves, restarts", x + 16, 596.5, x + 320)
    f.line((184.5, 677.5), (184.5, 721.5)); f.text("note", 200.5, 703, "Saves, then releases it")
    f.line((535.5, 721.5), (535.5, 677.5)); f.text("note", 551.5, 703, "Restores, then claims it")
    f.host("Your S3 bucket", 16.5, 722.5, 703.5, 833.5)
    f.card("Ownership", "Which machine may run it", 32.5, 756.5, 352.5)
    f.card("Saves", "Encrypted copies of the folder", 367.5, 756.5, 687.5)
    f.save()


L, M, R = (32.5, 200.5), (284.5, 435.5), (519.5, 687.5)


def frame(f, a, b, a_cls="host"):
    """Two machines with the bucket between them; a and b are (upper, note, lower, note, lower class)."""
    for label, x, (u, un, w, wn, wc), cls in (("Machine A", L, a, a_cls), ("Machine B", R, b, "host")):
        f.host(label + (", lost" if cls == "lost" else ""), x[0] - 16, 16.5, x[1] + 16, 416.5, cls)
        f.card(u, un, x[0], 56.5, x[1], 292.5)
        f.card(w, wn, x[0], 336.5, x[1], cls=wc)
    f.host("Your S3 bucket", 268.5, 100.5, 451.5, 300.5)
    f.card("Ownership", "Who runs what", M[0], 140.5, M[1])
    f.card("Last save", "Encrypted", M[0], 220.5, M[1])


COMMAND = ("roamspace", "Command")


def move():
    f = Fig("move", 545, "How a workspace moves between machines",
            "You run the move on machine A. The command there stops the workspace, uploads the save, releases ownership and asks machine B over SSH to start it. The command on machine B downloads the save, claims ownership and starts the workspace.")
    frame(f, (*COMMAND, "Workspace", "Stopped by the move", "off"), (*COMMAND, "Workspace", "Running again", "space"))
    f.card("You", None, M[0], 336.5, M[1])
    f.line((283.5, 368.5), (242.5, 368.5), (242.5, 278.5), (201.5, 278.5)); f.step(1, 242.5, 326)
    f.line((116.5, 293.5), (116.5, 335.5)); f.step(2, 116.5, 312)
    f.line((201.5, 252.5), (283.5, 252.5)); f.step(3, 242.5, 252.5)
    f.line((201.5, 172.5), (283.5, 172.5)); f.step(4, 242.5, 172.5)
    f.line((201.5, 76.5), (518.5, 76.5)); f.step(5, 360, 76.5)
    f.line((518.5, 252.5), (436.5, 252.5)); f.step(6, 477.5, 252.5)
    f.line((518.5, 172.5), (436.5, 172.5)); f.step(7, 477.5, 172.5)
    f.line((603.5, 293.5), (603.5, 335.5)); f.step(8, 603.5, 312)
    f.steps(16.5, 444, [(1, "You run the move"), (2, "Stops the workspace"), (3, "Uploads the save"), (4, "Releases ownership")])
    f.steps(360, 444, [(5, "Asks machine B to start it, over SSH"), (6, "Downloads the save"), (7, "Claims ownership"), (8, "Starts the workspace")])
    f.save()


def lost():
    f = Fig("lost-machine", 570, "How a workspace continues after a machine is lost",
            "Machine A is lost. You continue from the last save on machine B, where the command downloads the save, claims ownership and starts the workspace. You then remove the old address and connect the new copy. If machine A returns, its roamspace service checks ownership and stops the old copy, whose files are kept.")
    frame(f, ("roamspace", "Background service", "Old copy", "Files are kept", "off"), (*COMMAND, "Workspace", "Running again", "space"), "lost")
    f.card("You", None, M[0], 336.5, M[1])
    f.card("Your address", "Connect or Tailscale", M[0], 444.5, M[1])
    f.line((436.5, 368.5), (477.5, 368.5), (477.5, 278.5), (518.5, 278.5)); f.step(1, 477.5, 326)
    f.line((518.5, 252.5), (436.5, 252.5)); f.step(2, 477.5, 252.5)
    f.line((518.5, 172.5), (436.5, 172.5)); f.step(3, 477.5, 172.5)
    f.line((603.5, 293.5), (603.5, 335.5)); f.step(4, 603.5, 312)
    f.line((360, 401.5), (360, 443.5)); f.step(5, 360, 420)
    f.line((201.5, 172.5), (283.5, 172.5), cls="later"); f.step(6, 242.5, 172.5)
    f.line((116.5, 293.5), (116.5, 335.5), cls="later"); f.step(7, 116.5, 312)
    f.steps(16.5, 444, [(None, "If machine A returns:"), (6, "Checks ownership"), (7, "Stops the old copy")])
    f.steps(467, 444, [(1, "You continue from the last save"), (2, "Downloads the save"), (3, "Claims ownership"), (4, "Starts the workspace"), (5, "You connect the new copy")])
    f.save()


overview(); parts(); move(); lost()
