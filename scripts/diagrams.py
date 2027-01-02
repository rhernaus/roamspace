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

    def word(self, s, x, y, side="up", cls="word"):
        """What an arrow does, beside the point (x, y) on it. Use the verb of its line in the list."""
        dx, dy, anchor = {"up": (0, -16, "middle"), "down": (0, 25, "middle"), "right": (17, 4.5, "start"), "left": (-17, 4.5, "end")}[side]
        self.text(cls, x + dx, y + dy, s, f' text-anchor="{anchor}"')

    def step(self, n, x, y, word=None, side="up"):
        self.o.append(f'  <circle cx="{x}" cy="{y}" r="10" class="step"/>')
        self.text("num", x, y + 4.2, str(n))
        if word: self.word(word, x, y, side)

    def steps(self, x, y, rows):
        for i, (n, s) in enumerate(rows):
            at = y + 25 * i
            if n is None:
                self.text("note", x, at + 4.5, s)
            else:
                self.step(n, x + 10, at)
                self.text("note", x + 30, at + 4.5, s)

    def cross(self, x, y):
        self.o.append(f'  <path d="M{x-7} {y-7} L{x+7} {y+7} M{x+7} {y-7} L{x-7} {y+7}" class="bad"/>')

    def meter(self, label, x, y, x2, part, cls="full"):
        """How much is in use: a bar behind its label."""
        a = x + 40
        self.text("note", x, y + 4.5, label)
        self.o.append(f'  <rect x="{a}" y="{y - 4}" width="{x2 - a:g}" height="8" rx="4" class="empty"/>')
        self.o.append(f'  <rect x="{a}" y="{y - 4}" width="{(x2 - a) * part:g}" height="8" rx="4" class="{cls}"/>')

    def save(self):
        body = "\n".join(self.o)
        svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="720" height="{self.h}" viewBox="0 0 720 {self.h}" role="img" aria-labelledby="title desc">
  <title id="title">{escape(self.title)}</title>
  <desc id="desc">{escape(self.desc)}</desc>
  <style>
    text {{ font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif; fill: #f5f5f5; }}
    .label {{ font-size: 16px; font-weight: 600; }}
    .note {{ font-size: 13px; fill: #a3a3a3; }}
    .word {{ font-size: 13px; font-weight: 600; fill: #d4d4d4; }}
    .no {{ font-size: 13px; font-weight: 600; fill: #f87171; }}
    .name {{ fill: #f5f5f5; font-weight: 600; }}
    .num {{ font-size: 12px; font-weight: 600; text-anchor: middle; }}
    .code {{ font-size: 12.5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: #d4d4d4; }}
    .good {{ font-size: 13px; font-weight: 600; fill: #2dd4bf; }}
    .paid {{ font-size: 13px; font-weight: 600; fill: #fbbf24; }}
    .card {{ fill: #141414; stroke: #3a3a3a; }}
    .space {{ fill: #10201d; stroke: #2dd4bf; }}
    .next {{ fill: #080808; stroke: #2dd4bf; stroke-dasharray: 4 4; }}
    .off {{ fill: #080808; stroke: #3a3a3a; stroke-dasharray: 4 4; }}
    .host {{ fill: #080808; stroke: #2a2a2a; }}
    .lost {{ fill: #080808; stroke: #4a4a4a; stroke-dasharray: 4 4; }}
    .money {{ fill: #1c1608; stroke: #fbbf24; stroke-dasharray: 4 4; }}
    .step {{ fill: #000; stroke: #737373; }}
    .empty {{ fill: #262626; }}
    .full {{ fill: #2dd4bf; }}
    .busy {{ fill: #f87171; }}
    .spent {{ fill: #fbbf24; }}
    .dot {{ fill: #2dd4bf; }}
    .go {{ fill: none; stroke: #2dd4bf; stroke-width: 2.5; stroke-linecap: round; }}
    .bad {{ fill: none; stroke: #f87171; stroke-width: 2.5; stroke-linecap: round; }}
    .line {{ fill: none; stroke: #737373; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }}
    .later {{ fill: none; stroke: #737373; stroke-width: 1.5; stroke-dasharray: 4 5; stroke-linecap: round; }}
  </style>
  <rect width="720" height="{self.h}" rx="16" fill="#000"/>
{body}
</svg>
'''
        (OUT / f"{self.name}.svg").write_text(svg)


def overview():
    f = Fig("overview", 477, "How roamspace fits together",
            "Your devices reach each workspace through T3 Connect or Tailscale, with one address per workspace. A workspace runs T3 Code, your agents and your code in a container on one of your machines. Its agents run builds and tests on another machine of yours, my-server, on a copy of the project. The roamspace service on each machine starts, saves and restarts the workspaces there. The services check ownership in your storage and upload encrypted saves to it.")
    f.card("Your devices", "Phone, web, desktop", 16.5, 116.5, 184.5)
    f.line((100.5, 181.5), (100.5, 215.5)); f.word("use", 92, 197, "right")
    f.card("Your addresses", "T3 Connect or Tailscale", 16.5, 216.5, 184.5)
    f.word("open", 207, 255)
    for i, (name, space) in enumerate([("Machine A", "demo"), ("Machine B", "site")]):
        y = 16.5 + 230 * i
        f.host(name, 250.5, y, 477.5, y + 214)
        f.card(f"Workspace {space}", "T3 Code, agents, your code", 262.5, y + 36, 465.5, cls="space")
        f.card("roamspace", "Starts, saves, restarts", 262.5, y + 134, 465.5)
        f.line((364, y + 133), (364, y + 101)); f.word("runs", 356, y + 117, "right")
        f.line((185.5, 248.5), (230.5, 248.5), (230.5, y + 68), (261.5, y + 68))
    f.host("my-server", 547.5, 16.5, 703.5, 136.5); f.card("Builds, tests", "Free compute", 559.5, 52.5, 691.5, cls="next")
    f.line((466.5, 84.5), (558.5, 84.5)); f.word("runs", 513, 92)
    f.host("Your storage", 547.5, 186.5, 703.5, 390.5)
    f.card("Ownership", "Who runs what", 559.5, 226.5, 691.5)
    f.card("Saves", "Encrypted", 559.5, 310.5, 691.5)
    f.line((466.5, 182.5), (492.5, 182.5), (492.5, 288.5), (546.5, 288.5)); f.line((466.5, 412.5), (492.5, 412.5), (492.5, 288.5), (546.5, 288.5))
    f.word("checks", 520, 296); f.word("uploads", 520, 282, "down")
    for i, t in enumerate(["One per workspace.", "It moves along."]):
        f.text("note", 16.5, 305 + 19 * i, t)
    for i, t in enumerate(["Each machine checks", "ownership and uploads", "encrypted saves."]):
        f.text("note", 547.5, 415 + 19 * i, t)
    f.save()


def feature_move():
    f = Fig("feature-move", 268, "Move a workspace to another machine",
            "The workspace demo moves from machine A to machine B, with its threads, code and address. Your phone opened it on machine A, and now opens it on machine B, at the same address.")
    f.host("Machine A", 16.5, 16.5, 262.5, 146.5); f.card("Workspace demo", "Was here", 32.5, 56.5, 246.5, 126.5, "off")
    f.host("Machine B", 457.5, 16.5, 703.5, 146.5); f.card("Workspace demo", "The same threads and code", 473.5, 56.5, 687.5, 126.5, "space")
    f.line((247.5, 91.5), (472.5, 91.5)); f.word("moves", 360, 99)
    f.card("Your phone", "Keeps the same address", 262.5, 186.5, 457.5)
    f.line((261.5, 218.5), (139.5, 218.5), (139.5, 127.5), cls="later"); f.word("opened", 200, 226)
    f.line((458.5, 218.5), (580.5, 218.5), (580.5, 127.5)); f.word("opens", 520, 226)
    f.save()


def feature_restore():
    f = Fig("feature-restore", 163, "Restore a workspace when its machine dies",
            "Machine A saved the workspace demo in your storage, and then died. Machine B restores the workspace from the last save.")
    f.host("Machine A", 16.5, 16.5, 206.5, 146.5, "lost"); f.card("Workspace demo", "Died with it", 32.5, 56.5, 190.5, 126.5, "off")
    f.cross(182, 37)
    f.host("Your storage", 277.5, 16.5, 442.5, 146.5); f.card("Last save", "Encrypted", 293.5, 56.5, 426.5, 126.5)
    f.host("Machine B", 513.5, 16.5, 703.5, 146.5); f.card("Workspace demo", "Goes on from there", 529.5, 56.5, 687.5, 126.5, "space")
    f.line((191.5, 91.5), (292.5, 91.5), cls="later"); f.word("saved", 242, 99)
    f.line((427.5, 91.5), (528.5, 91.5)); f.word("restored", 478, 99)
    f.save()


def feature_several():
    f = Fig("feature-several", 331, "Run several workspaces on one machine",
            "Three workspaces run on one machine: work, home and lab. Each has its own projects, sign-ins and budget for renting. Your devices open each one at its own address.")
    f.card("Your devices", "One address for each workspace", 238.5, 16.5, 481.5)
    f.host("One machine", 16.5, 130.5, 703.5, 314.5)
    rows = [("work", "app, api", "company account", "$20 a month"), ("home", "website, photos", "your own account", "no"), ("lab", "experiments", "a test account", "$5 a month")]
    for i, (name, projects, accounts, rent) in enumerate(rows):
        x = 32.5 + 224 * i
        f.part(f"Workspace {name}", None, x, 170.5, x + 207, [("Projects", projects), ("Signed in", accounts), ("May rent", rent)], "space")
        f.line((360, 81.5), (360, 105.5), (x + 103.5, 105.5), (x + 103.5, 169.5)) if i != 1 else f.line((360, 81.5), (360, 169.5))
    f.word("open", 352, 93, "right")
    f.save()


def feature_lend():
    f = Fig("feature-lend", 317, "Use your other machines for free",
            "The workspace demo runs on your machine, which is busy. Its agents choose to run the tests on my-server and a build on old-pc, two other machines of yours that have room for it. That costs nothing.")
    f.host("Your machine", 16.5, 16.5, 262.5, 300.5)
    f.card("Workspace demo", "Its agents stay here", 32.5, 56.5, 246.5, 254.5, "space")
    f.meter("CPU", 32.5, 277, 246.5, 0.94, "busy")
    f.text("note", 46, 152, "They choose where their"); f.text("note", 46, 171, "heavy commands run")
    for i, (name, does, note, used) in enumerate([("my-server", "tests", "Runs the tests", 0.45), ("old-pc", "builds", "Runs a build", 0.3)]):
        y = 16.5 + 148 * i
        f.host(name, 457.5, y, 703.5, y + 136); f.text("good", 688, y + 24.5, "No cost", ' text-anchor="end"')
        f.card("Copy of the project", note, 473.5, y + 36, 687.5, cls="next")
        f.meter("CPU", 473.5, y + 117, 687.5, used)
        f.line((247.5, y + 68), (472.5, y + 68)); f.word(does, 360, y + 76)
    f.save()


def feature_rent():
    f = Fig("feature-rent", 209, "Rent a machine when you need more",
            "An agent in the workspace demo asks roamspace for a machine. If it fits in the budget that you gave the agents, such as $5 per month, roamspace rents one from a cloud provider, by the hour. The agent runs a build there, and the machine ends by itself.")
    f.host("Your machine", 16.5, 16.5, 206.5, 192.5); f.card("Workspace demo", "Its agents stay here", 32.5, 56.5, 190.5, 176.5, "space")
    f.card("roamspace", "Agents' budget: $5 a month", 262.5, 42.5, 457.5, 134.5); f.meter("Used", 276, 113, 444, 0.35, "spent")
    f.host("Cloud provider", 513.5, 16.5, 703.5, 192.5, "lost"); f.card("Rented machine", "Paid by the hour", 529.5, 56.5, 687.5, 176.5, "money")
    f.text("note", 543, 124, "Copy of the project"); f.text("note", 543, 146, "Ends by itself")
    f.line((191.5, 88.5), (261.5, 88.5)); f.word("asks", 234, 96)
    f.line((458.5, 88.5), (528.5, 88.5)); f.word("rents", 486, 96)
    f.line((191.5, 160.5), (528.5, 160.5)); f.word("builds", 360, 168)
    f.save()


def feature_screens():
    f = Fig("feature-screens", 317, "Give each agent its own screen",
            "Two agents in the workspace demo each use a screen of their own, with a mouse, a keyboard and a browser. One tests a desktop app, and the other fills in a form on a website. You watch the second screen in T3 Code, and can take control.")
    f.host("Workspace demo", 16.5, 16.5, 482.5, 300.5, "space")
    for i, (agent, does, title, note) in enumerate([("Agent 1", "clicks", "Screen 1", "A desktop app"), ("Agent 2", "types", "Screen 2", "A browser")]):
        y = 56.5 + 122 * i
        f.card(agent, "In its own thread", 32.5, y, 190.5, y + 106)
        f.card(title, note, 288.5, y, 466.5, y + 106, "next")
        f.text("note", 302, y + 82, "Own mouse and keyboard")
        f.line((191.5, y + 53), (287.5, y + 53)); f.word(does, 239.5, y + 53)
    f.card("You, in T3 Code", "Take control", 545.5, 178.5, 703.5, 284.5); f.text("note", 559, 260, "Also on your phone")
    f.line((544.5, 231.5), (467.5, 231.5)); f.word("watches", 513.5, 231.5)
    f.save()


def feature_watch():
    f = Fig("feature-watch", 351, "Watch all agents on one page",
            "The main screen is a page with the screens of all agents in the workspace demo, live: a desktop app, a website, a form and a terminal. You press Screen 2, and it opens in full, where you can use its mouse and keyboard.")
    def screen(x, y, w, what):
        """A small picture of a screen, in the shape of a real one: 8 by 5, as in main.html."""
        k = w / 160
        f.o.append(f'  <rect x="{x:g}" y="{y:g}" width="{w:g}" height="{w * 5 / 8:g}" rx="6" class="host"/>')
        for a, b, c, d, *cls in {
            "app": [(10, 10, 36, 80), (54, 10, 96, 80)],
            "site": [(10, 10, 140, 12), (10, 30, 64, 60), (82, 30, 68, 34), (82, 72, 36, 18, "full")],
            "form": [(32, 14, 96, 12), (32, 34, 96, 12), (32, 54, 96, 12), (32, 74, 40, 12, "full")],
            "terminal": [(10, 12 + 16 * i, part, 7) for i, part in enumerate((64, 98, 46, 82, 30))],
        }[what]:
            f.o.append(f'  <rect x="{x + a * k:g}" y="{y + b * k:g}" width="{c * k:g}" height="{d * k:g}" rx="2" class="{cls[0] if cls else "empty"}"/>')
    f.host("Main screen of demo", 16.5, 16.5, 392.5, 334.5, "space")
    for i, (what, name) in enumerate((("app", "Fix the login"), ("site", "Add a shop"), ("form", "Try the form"), ("terminal", "Run the tests"))):
        x, y = 32.5 + 176 * (i % 2), 52.5 + 137 * (i // 2)
        f.o.append(f'  <rect x="{x}" y="{y}" width="168" height="129" rx="10" class="{"space" if i == 1 else "card"}"/>')
        f.text("note", x + 10, y + 18, f"Screen {i + 1}, {name}"); screen(x + 8, y + 26, 152, what)
    f.host("Screen 2, Add a shop", 463.5, 16.5, 703.5, 251.5); screen(479.5, 52.5, 208, "site")
    f.text("note", 479.5, 212, "You can use its mouse"); f.text("note", 479.5, 231, "and keyboard too")
    f.line((377.5, 117.5), (462.5, 117.5)); f.word("opens", 427, 117.5)
    f.save()


def feature_detach():
    f = Fig("feature-detach", 248, "Let a long command go on in the background",
            "An agent starts the tests on my-server with away --detach. The tests go on there for 40 minutes, also after the agent's turn has ended. Later, the agent gets all the output with away --wait.")
    a, b = 70, 184
    f.text("label", 16.5, a - 22, "Agent"); f.text("note", 70, a - 22, "In your workspace")
    f.text("label", 16.5, b + 36, "my-server"); f.text("note", 104, b + 36, "Another machine of yours")
    f.o.append(f'  <path d="M24 {a} L236 {a}" class="go"/>'); f.o.append(f'  <path d="M244 {a} L560 {a}" class="later"/>')
    f.o.append(f'  <path d="M568 {a} L696 {a}" class="go"/>')
    f.text("note", 402, a - 12, "Its turn is over, or it does something else", ' text-anchor="middle"')
    f.o.append(f'  <path d="M130 {b} L600 {b}" class="go"/>')
    f.text("name", 365, b - 14, "The tests go on, for 40 minutes", ' font-size="13" text-anchor="middle"')
    for x, y in ((130, a), (130, b), (600, a), (600, b)):
        f.o.append(f'  <circle cx="{x}" cy="{y}" r="6.5" class="dot"/>')
    f.line((130, a + 8), (130, b - 8)); f.word("starts", 122, 117, "right"); f.text("code", 139, 140, "away --detach pnpm test")
    f.line((600, b - 8), (600, a + 8)); f.word("gives all output", 608, 117, "left"); f.text("code", 591, 140, "away --wait 3f9a1c2e", ' text-anchor="end"')
    f.save()


def feature_back():
    f = Fig("feature-back", 331, "Go back to an older save",
            "While agents work, roamspace makes a save about every five minutes. Then something goes wrong, such as files that an agent deleted. From a save, you or an agent get one file back, or all that is gone. You can also take the whole workspace back to how it was in that save.")
    y = 76
    f.text("label", 16.5, 34, "Workspace demo"); f.text("note", 162, 34, "A save about every 5 minutes, while agents work")
    f.o.append(f'  <path d="M24 {y} L360 {y}" class="go"/>')
    for x, time in ((60, "10:00"), (160, "10:05"), (260, "10:10"), (360, "10:15")):
        f.o.append(f'  <circle cx="{x}" cy="{y}" r="6.5" class="dot"/>')
        f.text("note", x, y - 14, time, ' text-anchor="middle"')
    f.o.append(f'  <path d="M368 {y} L452 {y}" class="later"/>'); f.cross(468, y)
    f.text("name", 488, y + 5, "Something goes wrong", ' font-size="13"')
    f.text("note", 488, y + 24, "Such as files deleted by accident")
    cards = [("One file", "Older version, or deleted", ("workspace-restore", "  notes.md"), "An agent does this"),
             ("All that is gone", "And nothing else", ("workspace-restore", "  --missing --apply"), "An agent does this"),
             ("The whole workspace", "As it was in that save", ("roamspace start demo", "  --save 1a2b3c4d"), "You do this")]
    for i, (label, note, code, who) in enumerate(cards):
        x = 16.5 + 234 * i
        f.card(label, note, x, 176.5, x + 219, 314.5, "space")
        for j, one in enumerate(code):
            f.text("code", x + 13.5, 250 + 18 * j, one)
        f.text("note", x + 13.5, 299, who)
        f.line((360, y + 8), (360, 128.5), (x + 109.5, 128.5), (x + 109.5, 175.5)) if i != 1 else f.line((360, y + 8), (360, 175.5))
    f.word("bring back", 352, 152, "right")
    f.save()


def feature_docker():
    f = Fig("feature-docker", 319, "Docker in each workspace",
            "The workspace demo has a Docker of its own, with a database in the volume db. When the workspace moves from machine A to machine B, the volume moves along. Images and containers stay behind, and docker compose up makes them again on machine B.")
    f.host("Machine A", 16.5, 16.5, 292.5, 302.5); f.host("Machine B", 427.5, 16.5, 703.5, 302.5)
    for i, (label, was, now) in enumerate([("Workspace demo", "Was here", "The same threads and code"), ("Volume db", "Was here", "Your database, as it was")]):
        y = 56.5 + 80 * i
        f.card(label, was, 32.5, y, 276.5, cls="off"); f.card(label, now, 443.5, y, 687.5, cls="space")
        f.line((277.5, y + 32), (442.5, y + 32)); f.word("moves", 360, y + 40)
    f.card("Images and containers", "Stay behind", 32.5, 216.5, 276.5, cls="off")
    f.card("Images and containers", "docker compose up makes them", 443.5, 216.5, 687.5, cls="next")
    f.save()


def feature_copy():
    f = Fig("feature-copy", 269, "Keep copies of your saves",
            "Your workspaces were saved in your storage on my-server. All of it was copied each night to the copy nas, and only the workspace demo each hour to the copy usb. Then my-server broke. The copy nas becomes the storage, and your workspaces go on from there.")
    f.host("Your machines", 16.5, 16.5, 206.5, 210.5); f.card("Your workspaces", "demo, site", 32.5, 88.5, 190.5, cls="space")
    f.host("my-server", 265.5, 16.5, 454.5, 210.5, "lost"); f.card("Your storage", "Broke with it", 281.5, 88.5, 438.5, cls="off")
    f.cross(430, 37)
    f.host("Other disks, or buckets", 533.5, 16.5, 703.5, 210.5)
    f.card("usb", "demo, each hour", 549.5, 50.5, 687.5, cls="next"); f.card("nas", "All, each night", 549.5, 130.5, 687.5, cls="space")
    f.line((191.5, 120.5), (280.5, 120.5), cls="later"); f.word("saved", 236, 128)
    f.line((439.5, 108.5), (494.5, 108.5), (494.5, 82.5), (548.5, 82.5), cls="later"); f.word("copied", 494, 76)
    f.line((439.5, 132.5), (494.5, 132.5), (494.5, 162.5), (548.5, 162.5), cls="later"); f.word("copied", 494, 169, "down")
    f.line((618.5, 195.5), (618.5, 240.5), (111.5, 240.5), (111.5, 153.5)); f.word("becomes the storage", 360, 248)
    f.save()


def feature_primary():
    f = Fig("feature-primary", 269, "Use another storage",
            "Your workspaces save in my-server, which is the storage. Each night, all of it is copied to nas. After one command, the workspaces save in nas, and my-server is the copy. The workspaces go on meanwhile.")
    for y, first, second, a, b in ((16.5, "The storage", "A copy", "space", "next"), (143.5, "A copy", "The storage", "next", "space")):
        f.card("Your workspaces", "They go on", 16.5, y, 186.5, y + 64, cls="space")
        f.card("my-server", first, 286.5, y, 446.5, y + 64, cls=a); f.card("nas", second, 543.5, y, 703.5, y + 64, cls=b)
    f.line((187.5, 48.5), (285.5, 48.5)); f.word("save", 236, 52)
    f.line((447.5, 48.5), (542.5, 48.5), cls="later"); f.word("copied", 494, 52)
    f.line((101.5, 208.5), (101.5, 240.5), (623.5, 240.5), (623.5, 208.5)); f.word("save", 236, 244)
    f.line((542.5, 175.5), (447.5, 175.5), cls="later"); f.word("copied", 494, 179)
    f.line((366.5, 81.5), (366.5, 142.5)); f.word("one command", 358, 112, "right")
    f.save()


def feature_places():
    f = Fig("feature-places", 335, "Another storage for one workspace",
            "The workspace demo saves in r2, which is the storage. That also has who runs what, and your logins and settings. The workspace site saves in nas, another bucket. Each night, the saves of demo are copied to nas, and those of site to r2.")
    f.host("Your machines", 16.5, 16.5, 226.5, 318.5)
    f.card("demo", "A workspace", 32.5, 76.5, 210.5, cls="space"); f.card("site", "A workspace", 32.5, 232.5, 210.5, cls="space")
    f.part("r2, the storage", "Of all but site", 383.5, 16.5, 703.5, [("demo", "its saves"), ("site", "a copy"), ("all", "who runs what, logins, settings")], "space")
    f.part("nas, another bucket", "Of site", 383.5, 208.5, 703.5, [("site", "its saves"), ("demo", "a copy")], "space")
    f.line((211.5, 108.5), (382.5, 108.5)); f.word("saves", 305, 108.5)
    f.line((211.5, 264.5), (382.5, 264.5)); f.word("saves", 305, 264.5)
    f.line((483.5, 149.5), (483.5, 207.5), cls="later"); f.word("copied", 483.5, 179, "left")
    f.line((603.5, 207.5), (603.5, 149.5), cls="later"); f.word("copied", 603.5, 179, "right")
    f.save()


def feature_links():
    f = Fig("feature-links", 239, "Open what an agent makes, on your phone",
            "In the workspace demo, an agent made a website and runs it on port 3000. It sends you a link in the chat. You open the link on your phone, over your own tailnet, and see the website live.")
    f.host("Workspace demo", 16.5, 16.5, 262.5, 222.5, "space")
    f.card("Agent", "Makes a website", 32.5, 56.5, 246.5); f.card("Website", "Runs on port 3000", 32.5, 138.5, 246.5, cls="next")
    f.host("Your phone", 497.5, 16.5, 703.5, 222.5)
    f.card("T3 Code", "The chat", 513.5, 56.5, 687.5); f.card("Browser", "The website, live", 513.5, 138.5, 687.5)
    f.line((247.5, 88.5), (512.5, 88.5)); f.word("sends a link", 380, 96)
    f.line((512.5, 170.5), (247.5, 170.5)); f.word("opens", 380, 178)
    f.text("note", 380, 192, "Only on your tailnet", ' text-anchor="middle"')
    f.save()


def feature_relay():
    f = Fig("feature-relay", 209, "Run commands where only you can log in",
            "The workspace demo cannot connect to a machine where only you can log in, such as a server behind a jump host. Its agent asks for a command, which waits encrypted in your storage. The relay program, which you started on that machine, fetches it. It runs if you asked for it in the chat, or if you allow it.")
    f.host("Your machine", 16.5, 16.5, 206.5, 192.5); f.card("Workspace demo", "An agent works here", 32.5, 56.5, 190.5, 176.5, "space")
    f.card("Your storage", "Passes it on, encrypted", 262.5, 56.5, 440.5)
    f.host("Only you can log in here", 503.5, 16.5, 703.5, 192.5, "lost"); f.card("relay", "You started it", 519.5, 56.5, 687.5, 176.5, "next")
    f.text("code", 533, 126, "df -h /var"); f.text("good", 533, 152, "Runs if you want it")
    f.line((191.5, 88.5), (261.5, 88.5)); f.word("asks", 234, 96)
    f.line((518.5, 88.5), (441.5, 88.5)); f.word("fetches", 472, 96)
    f.line((191.5, 156.5), (502.5, 156.5), cls="later"); f.cross(347, 156.5); f.word("cannot connect", 347, 164, "down", "no")
    f.save()


def feature_sign_in():
    f = Fig("feature-sign-in", 235, "Let agents sign in for you",
            "You save a login once, on a card in the chat or in a terminal. When an agent in the workspace demo has to sign in to shop.example, it asks roamspace. roamspace looks which website is in front in the browser, and fills the login in there, only if it is the right one. The agent does not see the password.")
    f.host("Workspace demo", 16.5, 16.5, 262.5, 218.5, "space")
    f.card("Agent", "Does not see the password", 32.5, 56.5, 246.5); f.card("Browser", "shop.example, signed in", 32.5, 138.5, 246.5, cls="next")
    f.card("roamspace", "Keeps your logins", 340.5, 56.5, 508.5, 202.5)
    f.text("good", 354, 167, "Only on the right"); f.text("good", 354, 186, "website")
    f.card("You", "On a card in", 601.5, 56.5, 703.5, 138.5); f.text("note", 615, 121, "the chat")
    f.line((600.5, 88.5), (509.5, 88.5)); f.word("save once", 557, 96)
    f.line((247.5, 88.5), (339.5, 88.5)); f.word("asks", 301, 96)
    f.line((339.5, 170.5), (247.5, 170.5)); f.word("fills in", 301, 178)
    f.save()


def feature_key():
    f = Fig("feature-key", 289, "Give agents a key for one command",
            "An agent in the workspace demo runs a command with workspace-secret. roamspace gives the key that you saved to that one command. What the command prints goes back to the agent through a filter, which hides the key. The files of your project do not have the key.")
    f.host("Workspace demo", 16.5, 16.5, 494.5, 272.5, "space")
    f.card("Agent", "Does not get the key", 32.5, 56.5, 196.5, 174.5)
    f.card("One command", "Gets the key", 284.5, 56.5, 478.5, 174.5, "next"); f.text("code", 298, 148, "stripe customers list")
    f.card("Your project", "The key is in none of its files, and in no .env", 32.5, 192.5, 478.5, cls="off")
    f.card("roamspace", "Keeps your keys", 569.5, 56.5, 703.5, 174.5)
    f.line((197.5, 88.5), (283.5, 88.5)); f.word("runs", 240, 96)
    f.line((283.5, 142.5), (197.5, 142.5)); f.word("prints", 240, 150); f.text("note", 240, 162, "Key hidden", ' text-anchor="middle"')
    f.line((568.5, 88.5), (479.5, 88.5)); f.word("gives key", 532, 96)
    f.save()


def parts():
    f = Fig("parts", 765, "The parts of roamspace",
            "Your devices reach a workspace through T3 Connect or Tailscale. The workspace is a container on one of your machines, with an unmodified T3 Code server and one disk. The disk holds all threads, your code, the agents' own sessions, the keys and address, and the whole system. It is saved and moves as a whole. Caches are not saved. Beside it run a Docker helper and the roamspace service, which works with your storage. The bucket holds the ownership records, the saves, the workspace image, the budgets, and the list of machines that lend. Heavy commands can run on an extra machine, on a copy of the project.")
    f.card("Your devices", "Phone, web and desktop show the threads", 16.5, 16.5, 432.5)
    f.host("One of your machines", 16.5, 122.5, 432.5, 748.5)
    f.card("Workspace", "A container. You can have several", 32.5, 162.5, 416.5, 636.5, "space")
    f.line((224.5, 81.5), (224.5, 161.5))
    f.word("open", 216, 102, "right"); f.text("note", 268, 106.5, "through T3 Connect or Tailscale")
    f.part("T3 Code server", "Not modified", 46.5, 226.5, 402.5, [
        ("Orchestrator", "records every step"), ("Agents", "Claude Code, Codex, others"), ("Git", "worktrees and checkpoints")])
    f.part("Its own disk", "Saved, and moves as a whole", 46.5, 370.5, 402.5, [
        ("Threads", "with their full history"), ("Your code", "with uncommitted work"), ("Agent memory", "their own sessions"),
        ("Identity", "keys and address"), ("System", "with all that was installed")])
    f.card("Stays on this machine", "Caches", 46.5, 558.5, 402.5, cls="off")
    f.card("Docker helper", "Its volumes: on the disk", 32.5, 668.5, 216.5)
    f.card("roamspace", "Starts, saves, restarts", 232.5, 668.5, 416.5)
    f.host("Extra machines, if needed", 480.5, 180.5, 703.5, 300.5, "lost")
    f.card("Copy of a project", "Builds, tests, installs", 496.5, 220.5, 687.5, cls="next")
    f.line((403.5, 252.5), (495.5, 252.5)); f.word("runs", 456.5, 260); f.text("code", 456.5, 271, "away", ' text-anchor="middle"')
    f.host("Your storage", 480.5, 316.5, 703.5, 748.5)
    for i, (label, note) in enumerate([("Ownership", "Which machine runs what"), ("Saves", "Encrypted"), ("Workspace image", "Encrypted"),
                                       ("Budgets", "What agents may spend"), ("Lent machines", "How busy, who uses which")]):
        f.card(label, note, 496.5, 356.5 + 76 * i, 687.5)
    f.line((417.5, 700.5), (479.5, 700.5)); f.word("reads", 456.5, 709); f.word("writes", 456.5, 692, "down")
    f.line((324.5, 667.5), (324.5, 637.5)); f.word("runs", 316, 652.5, "right")
    f.save()


L, M, R = (32.5, 170.5), (293.5, 426.5), (549.5, 687.5)  # machine A, the bucket, machine B
AB, BC = 232, 488  # the middle of the gaps between them


def frame(f, a, b, a_cls="host"):
    """Two machines with the bucket between them; a and b are (upper, note, lower, note, lower class)."""
    for label, x, (u, un, w, wn, wc), cls in (("Machine A", L, a, a_cls), ("Machine B", R, b, "host")):
        f.host(label + (", lost" if cls == "lost" else ""), x[0] - 16, 16.5, x[1] + 16, 416.5, cls)
        f.card(u, un, x[0], 56.5, x[1], 292.5)
        f.card(w, wn, x[0], 336.5, x[1], cls=wc)
    f.host("Your storage", M[0] - 16, 100.5, M[1] + 16, 300.5)
    f.card("Ownership", "Who runs what", M[0], 140.5, M[1])
    f.card("Last save", "Encrypted", M[0], 220.5, M[1])


COMMAND = ("roamspace", "Command")


def move():
    f = Fig("move", 545, "How a workspace moves between machines",
            "You run the move on machine A. The command there stops the workspace, uploads the save, releases ownership and asks machine B over SSH to start it. The command on machine B downloads what it does not have of the save, claims ownership and starts the workspace.")
    frame(f, (*COMMAND, "Workspace", "Stopped", "off"), (*COMMAND, "Workspace", "Running again", "space"))
    f.card("You", None, M[0], 336.5, M[1])
    f.line((M[0] - 1, 368.5), (AB, 368.5), (AB, 278.5), (L[1] + 1, 278.5)); f.step(1, AB, 326, "run", "right")
    f.line((101.5, 293.5), (101.5, 335.5)); f.step(2, 101.5, 312, "stops", "right")
    f.line((L[1] + 1, 252.5), (M[0] - 1, 252.5)); f.step(3, AB, 252.5, "uploads")
    f.line((L[1] + 1, 172.5), (M[0] - 1, 172.5)); f.step(4, AB, 172.5, "releases")
    f.line((L[1] + 1, 80.5), (R[0] - 1, 80.5)); f.step(5, 360, 80.5, "asks to start")
    f.line((M[1] + 1, 252.5), (R[0] - 1, 252.5)); f.step(6, BC, 252.5, "downloads")
    f.line((R[0] - 1, 172.5), (M[1] + 1, 172.5)); f.step(7, BC, 172.5, "claims")
    f.line((618.5, 293.5), (618.5, 335.5)); f.step(8, 618.5, 312, "starts", "right")
    f.steps(16.5, 444, [(1, "You run the move"), (2, "Stops the workspace"), (3, "Uploads the save"), (4, "Releases ownership")])
    f.steps(360, 444, [(5, "Asks machine B to start it, over SSH"), (6, "Downloads what it does not have"), (7, "Claims ownership"), (8, "Starts the workspace")])
    f.save()


def lost():
    f = Fig("lost-machine", 586, "How a workspace continues after a machine is lost",
            "Machine A is lost. You continue from the last save on machine B, where the command downloads the save, claims ownership and starts the workspace. You then remove the old address and give the new copy a new one. If machine A returns, its roamspace service checks ownership and stops the old copy, whose files are kept.")
    frame(f, ("roamspace", "Background service", "Old copy", "Files are kept", "off"), (*COMMAND, "Workspace", "Running again", "space"), "lost")
    f.card("You", None, M[0], 336.5, M[1])
    f.card("Your address", "T3 Connect or Tailscale", M[0] - 18, 444.5, M[1] + 18)
    f.line((M[1] + 1, 368.5), (BC, 368.5), (BC, 278.5), (R[0] - 1, 278.5)); f.step(1, BC, 326, "continue", "left")
    f.line((M[1] + 1, 252.5), (R[0] - 1, 252.5)); f.step(2, BC, 252.5, "downloads")
    f.line((R[0] - 1, 172.5), (M[1] + 1, 172.5)); f.step(3, BC, 172.5, "claims")
    f.line((618.5, 293.5), (618.5, 335.5)); f.step(4, 618.5, 312, "starts", "right")
    f.line((360, 401.5), (360, 443.5)); f.step(5, 360, 420, "connect", "right")
    f.line((L[1] + 1, 172.5), (M[0] - 1, 172.5), cls="later"); f.step(6, AB, 172.5, "checks")
    f.line((101.5, 293.5), (101.5, 335.5), cls="later"); f.step(7, 101.5, 312, "stops", "right")
    f.steps(16.5, 444, [(None, "If machine A returns:"), (6, "Checks ownership"), (7, "Stops the old copy")])
    f.steps(467, 444, [(1, "You continue from the last save"), (2, "Downloads the save"), (3, "Claims ownership"), (4, "Starts the workspace"), (5, "You remove the old address,")])
    f.text("note", 497, 565.5, "and connect a new one")
    f.save()


def moving():
    f = Fig("moving", 330, "What moves with a workspace, and what stays",
            "A workspace moves from machine A to machine B as a whole: your threads with their history, your code with uncommitted work, the agents' memory, the system with all sign-ins, and its address. Docker's volumes move along too. On machine A stay caches, Docker's images and containers, and running programs. On machine B, caches fill again, and Docker pulls its images again.")
    f.host("Machine A", 16.5, 16.5, 212.5, 313.5)
    f.card("Workspace", "Stopped", 32.5, 56.5, 196.5, cls="off")
    f.card("Does not move", None, 32.5, 144.5, 196.5, 297.5, "off")
    for i, t in enumerate(["Caches", "Docker's images", "Running programs stop"]):
        f.text("note", 46, 205 + 22 * i, t)
    f.card("Moves as a whole", None, 268.5, 56.5, 455.5, 297.5, "space")
    for i, (a, b) in enumerate([("Threads", "with their history"), ("Code", "also uncommitted"), ("Agent memory", ""), ("System", "and all sign-ins"), ("Address", "stays the same")]):
        f.o.append(f'  <text x="282" y="{127 + 36 * i}" class="note"><tspan class="name">{escape(a)}</tspan>  {escape(b)}</text>')
    f.host("Machine B", 507.5, 16.5, 703.5, 313.5)
    f.card("Workspace", "Goes on in the thread", 523.5, 56.5, 687.5, cls="space")
    f.card("Not there yet", None, 523.5, 144.5, 687.5, 297.5, "off")
    for i, t in enumerate(["Caches: fill again", "Docker's images: pull"]):
        f.text("note", 537, 205 + 22 * i, t)
    f.line((197.5, 88.5), (267.5, 88.5)); f.word("leaves", 240, 96)
    f.line((456.5, 88.5), (522.5, 88.5)); f.word("arrives", 481.5, 96)
    f.save()


def saves():
    f = Fig("saves", 290, "How you continue after a machine breaks",
            "While agents work on machine A, roamspace saves the workspace in your bucket about every five minutes, and when they are done. Then machine A breaks. You continue from the last save on machine B. Only the work after that save is missing there. If machine A returns, it stops its copy and keeps that work.")
    y, z = 96, 206
    f.text("label", 16.5, 34, "Machine A"); f.text("note", 104, 34, "A save about every 5 minutes while agents work, and when they are done")
    f.o.append(f'  <path d="M24 {y} L404 {y}" class="go"/>')
    for i, x in enumerate((60, 146, 232, 318, 404)):
        f.o.append(f'  <circle cx="{x}" cy="{y}" r="6.5" class="dot"/>')
        f.text("note", x, y - 18, "Last save" if i == 4 else "Save", ' text-anchor="middle"')
    f.o.append(f'  <path d="M412 {y} L520 {y}" class="later"/>')
    f.o.append(f'  <path d="M526 {y-8} L542 {y+8} M542 {y-8} L526 {y+8}" class="bad"/>')
    f.text("name", 556, y + 5, "Machine A breaks", ' font-size="13"')
    f.text("note", 420, y + 26, "This work is not in the save.")
    f.text("note", 420, y + 45, "It stays on machine A.")
    f.line((404, y + 8), (404, z), (440, z)); f.word("continue", 396, 172, "right"); f.o.append(f'  <path d="M448 {z} L690 {z}" class="go"/>')
    f.text("label", 440, z + 32, "Machine B"); f.text("note", 440, z + 52, "The same threads, from the last save")
    f.text("code", 16.5, z - 1, "roamspace start demo \\"); f.text("code", 16.5, z + 18, "  --continue-from-last-save")
    f.text("note", 16.5, z + 46, "You decide this. A silent machine"); f.text("note", 16.5, z + 65, "can still be working.")
    f.save()


def machines():
    f = Fig("machines", 500, "How agents use several machines",
            "Two workspaces run on your machine, demo and site. An agent in demo runs three commands at the same time: one on my-server and one on old-pc, which are yours and free, and one on rented-default, which is paid by the hour. An agent in site uses my-server at the same time. Each workspace has a container of its own there, with a copy of its project. The agents and their sign-in stay at home.")
    f.host("Your machine", 16.5, 16.5, 272.5, 483.5)
    f.card("Workspace site", "Its agents work here", 32.5, 52.5, 256.5, 142.5, "space")
    f.text("code", 46, 126, "away --on my-server make")
    f.card("Workspace demo", "Agents and their sign-in stay here", 32.5, 168.5, 256.5, 467.5, "space")
    f.host("my-server", 440.5, 16.5, 703.5, 200.5); f.text("good", 688, 41, "No cost", ' text-anchor="end"')
    f.card("Container for site", "Copy of the project", 456.5, 52.5, 687.5, 116.5, "next")
    f.card("Container for demo", "Copy of the project", 456.5, 124.5, 687.5, 188.5, "next")
    f.host("old-pc", 440.5, 216.5, 703.5, 332.5); f.text("good", 688, 241, "No cost", ' text-anchor="end"')
    f.card("Container for demo", "Copy of the project", 456.5, 252.5, 687.5, 316.5, "next")
    f.host("rented-default", 440.5, 348.5, 703.5, 464.5, "lost"); f.text("paid", 688, 373, "Paid by the hour", ' text-anchor="end"')
    f.card("Container for demo", "Copy of the project", 456.5, 384.5, 687.5, 448.5, "money")
    f.line((257.5, 84.5), (455.5, 84.5)); f.word("builds", 392, 92)
    for y, y2, x, a, b, does in ((250, 156.5, 315, "away --on my-server", "pnpm test --shard 1/2", "tests"), (324, 284.5, 340, "away --on old-pc", "pnpm test --shard 2/2", "tests"), (398, 416.5, 345, "away --on rented-default", "pnpm build", "builds")):
        f.text("code", 46, y, a + " \\"); f.text("code", 46, y + 18, "  " + b)
        f.line((257.5, y + 5), (x, y + 5), (x, y2), (455.5, y2)); f.word(does, 392, y2 + 8)
    f.text("note", 440.5, 484, "Yours, or rented within your budget")
    f.save()


def setup():
    f = Fig("setup", 200, "Three steps to your first workspace",
            "One: run roamspace setup, which makes this machine keep the saves of all your workspaces. Two: run roamspace create, which starts a workspace. Three: run roamspace connect, which gives it an address for your devices.")
    for i, (label, code, one, two) in enumerate([("Set up", "roamspace setup", "This machine keeps all", "saves. Keep the save key!"),
                                                 ("Create", "roamspace create", "Starts a container", "with T3 Code"), ("Connect", "roamspace connect", "An address for your", "phone and desktop")]):
        x = 16.5 + 236 * i
        f.card(label, None, x, 44.5, x + 215, 183.5, "space" if i > 0 else "card")
        if i: f.line((x - 118, 22), (x + 97, 22), arrow=False)
        f.step(i + 1, x + 107.5, 22)
        f.text("code", x + 13.5, 112, code); f.text("note", x + 13.5, 142, one); f.text("note", x + 13.5, 161, two)
    f.save()


def files():
    f = Fig("files", 508, "What goes to the other machine, and what comes back",
            "To the other machine go tracked files as they are now, new files and the Git history. What Git ignores, such as data or dist, goes only with --send. New files with names that often mean secrets, such as .env and *.pem, go only if you name them yourself with --send. Your sign-ins and everything outside the project never go. The output always comes back. Files come back only if you name them with --back, and never over newer work at home.")
    f.host("At home, in the workspace", 16.5, 16.5, 300.5, 491.5)
    f.host("Copy on the other machine", 487.5, 16.5, 703.5, 491.5, "lost")
    rows = [("Tracked and new files", "As they are now, also uncommitted", 1, None), ("Git history", "Also what you deleted later", 1, None),
            ("What Git ignores", "data, dist, node_modules", 2, "--send data"), ("New .env and key files", ".env, .env.local, *.pem, *.key", 2, "--send .env"),
            ("Outside the project", "Your sign-ins, other projects", 0, None)]
    for i, (a, b, how, code) in enumerate(rows):
        y = 52.5 + 70 * i
        f.card(a, b, 32.5, y, 284.5, y + 60, "off" if how == 0 else "card")
        m = y + 30
        if how == 0:
            f.o.append(f'  <path d="M368 {m-7} L382 {m+7} M382 {m-7} L368 {m+7}" class="bad"/>'); f.text("note", 394, m + 4.5, "never")
        else:
            f.line((285.5, m), (486.5, m), cls="line" if how == 1 else "later")
            if code: f.text("code", 386, m - 9, code, ' text-anchor="middle"')
            else: f.word("goes along" if i else "go along", 386, m + 8)
    for y, t in ((87, "Go along by themselves,"), (106, "only what changed since"), (125, "the last command"), (227, "Go only if you name them."), (246, "They stay there until"), (265, "the machine ends")):
        f.text("note", 503.5, y, t)
    f.card("Comes back", "Never over newer work of yours", 32.5, 410.5, 284.5, 475.5, "space")
    f.line((486.5, 430), (285.5, 430)); f.word("the output returns", 386, 438)
    f.line((486.5, 460), (285.5, 460), cls="later"); f.text("code", 386, 453, "--back dist", ' text-anchor="middle"')
    f.text("note", 503.5, 434, "While it runs"); f.text("note", 503.5, 464, "Only if you name it")
    f.save()


def command():
    f = Fig("command", 372, "What one command with away does",
            "The workspace makes a Git commit of the project as it is now, which is in no branch. It sends only what the other machine does not have yet, over SSH. A copy that is new is set up once, with the project's tools and its Setup action. The command runs, and its output streams back. Then the files that were named come back.")
    f.host("Your machine", 16.5, 16.5, 256.5, 226.5)
    f.card("Workspace", "away pnpm test", 32.5, 56.5, 240.5, 210.5, "space")
    f.host("Another machine", 463.5, 16.5, 703.5, 226.5, "lost")
    f.card("Container", "Empty at first", 479.5, 56.5, 687.5, 214.5, "next")
    f.card("Copy of the project", "Until the machine ends", 493.5, 114.5, 673.5, 202.5)
    f.line((240.5 + 1, 92.5), (478.5, 92.5)); f.step(2, 360, 92.5, "sends")
    f.line((492.5, 142.5), (241.5, 142.5)); f.step(5, 360, 142.5, "streams")
    f.line((492.5, 188.5), (241.5, 188.5), cls="later"); f.step(6, 360, 188.5, "brings back")
    f.step(1, 56, 132, "commits", "right")
    f.step(3, 517, 181, "sets up", "right"); f.step(4, 599, 181, "runs", "right")
    f.steps(16.5, 256, [(1, "Commits your files as they are now, in no branch"), (2, "Sends only what is not there yet, over SSH"), (3, "Sets a new copy up, once: tools and Setup action")])
    f.steps(374, 256, [(4, "Runs the command"), (5, "Streams the output while it runs"), (6, "Brings back the files that you named")])
    f.text("note", 16.5, 346, "The next command in this project sends only what changed since then.")
    f.save()


def owner():
    f = Fig("owner", 300, "Why a workspace has only one owner",
            "Your bucket has a record that says which machine runs the workspace demo, with a version number. Machine A and machine B both want to start it, and both saw version 7. The bucket accepts a change only from who saw the current version. Machine A writes first, and the record is now version 8. The write of machine B, which was based on version 7, is refused, so it starts nothing.")
    f.host("Your storage", 262.5, 16.5, 457.5, 226.5)
    f.card("Ownership of demo", "One small record", 274.5, 56.5, 445.5, 210.5)
    f.text("note", 288, 140, "Version 7: nobody"); f.text("good", 288, 168, "Version 8: machine A")
    f.host("Machine A", 16.5, 56.5, 174.5, 186.5); f.card("roamspace", "Starts demo", 32.5, 104.5, 158.5, cls="space")
    f.host("Machine B", 545.5, 56.5, 703.5, 186.5); f.card("roamspace", "Starts nothing", 561.5, 104.5, 687.5, cls="off")
    f.line((159.5, 136.5), (273.5, 136.5)); f.step(1, 218.5, 136.5, "claims"); f.word("accepted", 218.5, 136.5, "down", "good")
    f.line((560.5, 136.5), (446.5, 136.5), cls="later"); f.step(2, 501.5, 136.5, "claims"); f.word("refused", 501.5, 136.5, "down", "no")
    f.steps(16.5, 254, [(1, "\"I saw version 7. Now it is mine.\" The bucket accepts that."), (2, "\"I saw version 7. Now it is mine.\" Refused: it is version 8 by now.")])
    f.save()


def agents():
    f = Fig("agents", 465, "How an agent gets another machine",
            "An agent in the workspace asks the roamspace service on your machine for another machine. For one of your own, roamspace writes the request in your storage. That machine reads it there and starts an empty container, for free. For a rented one, roamspace first sets the price of all its hours aside in the budget in your bucket, and then rents it from the cloud provider. The agent gets an SSH key for this use only.")
    f.host("Your machine", 16.5, 16.5, 212.5, 432.5)
    f.card("roamspace", "Has the provider's key", 28.5, 56.5, 200.5, 272.5)
    f.card("Workspace", "The agent works here", 28.5, 352.5, 200.5, cls="space")
    f.line((48.5, 351.5), (48.5, 273.5)); f.step(1, 48.5, 316, "asks", "right")
    f.line((122.5, 273.5), (122.5, 351.5)); f.step(4, 122.5, 309, "gives key", "right")
    f.host("Your storage", 284.5, 16.5, 451.5, 216.5)
    f.card("Lent machines", "Who uses which", 300.5, 56.5, 435.5)
    f.card("Budget", "What is left", 300.5, 136.5, 435.5)
    f.host("Another machine of yours", 523.5, 16.5, 703.5, 136.5)
    f.card("Empty container", "Free", 535.5, 56.5, 691.5, cls="next")
    f.host("Cloud provider", 523.5, 168.5, 703.5, 288.5, "lost")
    f.card("Rented machine", "Paid by the hour", 535.5, 208.5, 691.5, cls="money")
    f.line((201.5, 88.5), (299.5, 88.5)); f.step("2a", 248.5, 88.5, "writes")
    f.line((522.5, 88.5), (436.5, 88.5)); f.step("3a", 487.5, 88.5, "reads")
    f.line((201.5, 168.5), (299.5, 168.5)); f.step("2b", 248.5, 168.5, "sets aside")
    f.line((201.5, 248.5), (534.5, 248.5)); f.step("3b", 368, 248.5, "rents")
    f.steps(284.5, 318, [(1, "The agent asks roamspace for a machine"), ("2a", "One of yours: writes down who wants to use it"),
                         ("3a", "That machine reads it there, and starts a container"), ("2b", "Or a rented one: sets its price aside, if the budget allows"),
                         ("3b", "Rents it from the provider"), (4, "Gives the agent an SSH key for this use only")])
    f.save()


def rented():
    f = Fig("rented-machine", 625, "How a rented machine gets ready",
            "roamspace at home makes an SSH key for this rental, the rental key. It asks the cloud provider for a machine, and sends a start script along that allows this key. The provider makes the machine, which runs the script. The script gets or builds the workspace image, and starts an empty container. It then reports in your storage that the machine is ready, with the public part of the machine's own SSH key. roamspace reads the report, asks the provider for the address, and checks that the machine answers with that key. It gives the workspace the address and the keys, in a folder that is read-only there. From then on, away connects to the machine over SSH, and enters the container.")
    f.host("Your machine", 16.5, 16.5, 212.5, 496.5)
    f.card("roamspace", "Makes the rental key", 28.5, 56.5, 200.5, 336.5)
    f.card("Workspace", "An agent uses away", 28.5, 416.5, 200.5, cls="space")
    f.card("Cloud provider", "Has machines to rent", 284.5, 56.5, 451.5)
    f.host("Your storage", 284.5, 152.5, 451.5, 352.5)
    f.card("Image", "Encrypted", 300.5, 192.5, 435.5)
    f.card("Report", "Its public key", 300.5, 272.5, 435.5)
    f.host("Rented machine", 523.5, 16.5, 703.5, 496.5, "lost")
    f.card("Start script", "Allows the rental key", 535.5, 56.5, 691.5, 336.5)
    f.card("Empty container", "Runs the commands", 535.5, 416.5, 691.5, cls="money")
    f.line((201.5, 88.5), (283.5, 88.5)); f.step(1, 248.5, 88.5, "asks")
    f.line((452.5, 88.5), (534.5, 88.5)); f.step(2, 487.5, 88.5, "makes")
    f.line((436.5, 224.5), (534.5, 224.5)); f.step(3, 487.5, 224.5, "gets")
    f.line((613.5, 337.5), (613.5, 415.5)); f.step(4, 613.5, 373, "starts", "right")
    f.line((534.5, 304.5), (436.5, 304.5)); f.step(5, 487.5, 304.5, "reports")
    f.line((299.5, 304.5), (201.5, 304.5)); f.step(6, 248.5, 304.5, "reads")
    f.line((114.5, 337.5), (114.5, 415.5)); f.step(7, 114.5, 373, "gives keys", "right")
    f.line((201.5, 448.5), (522.5, 448.5)); f.step(8, 368, 448.5, "connects")
    f.steps(16.5, 524, [(1, "Asks for a machine, and sends a start script"), (2, "Makes it, and the machine runs the script"),
                        (3, "Gets or builds the workspace image"), (4, "Starts an empty container")])
    f.steps(360, 524, [(5, "Reports that it is ready, with the machine's key"), (6, "Reads that, and checks the key of the machine"),
                       (7, "Gives the workspace the address and the keys"), (8, "Connects over SSH, and enters the container")])
    f.save()


def relay():
    f = Fig("relay", 497, "How an agent works where only you can log in",
            "An agent in the workspace asks for one command, and says why. roamspace on your machine uploads it to your storage, encrypted, with what a second AI says about it. The relay program on the other machine, where you logged in yourself, fetches it. Nothing connects to that machine. The command runs if you asked for it in the chat, or if you allow it. It sends the output, by itself or if you say so. roamspace reads the answer, and tells the agent.")
    f.host("Your machine", 16.5, 16.5, 202.5, 292.5)
    f.card("roamspace", "Keeps the secret", 28.5, 56.5, 190.5, 152.5)
    f.card("Workspace", "The agent works here", 28.5, 212.5, 190.5, cls="space")
    f.line((48.5, 211.5), (48.5, 153.5)); f.step(1, 48.5, 184, "asks", "right")
    f.line((130.5, 153.5), (130.5, 211.5)); f.step(7, 130.5, 181, "tells", "right")
    f.host("Your storage", 300.5, 16.5, 450.5, 292.5)
    f.card("Command", "Encrypted", 312.5, 56.5, 438.5)
    f.card("Answer", "Encrypted", 312.5, 212.5, 438.5)
    f.host("Only you log in here", 540.5, 16.5, 703.5, 292.5, "lost")
    f.card("relay", "You started it", 552.5, 56.5, 691.5, 276.5)
    f.step(4, 576.5, 166.5, "runs", "right")
    f.line((191.5, 88.5), (311.5, 88.5)); f.step(2, 251.5, 88.5, "uploads")
    f.line((551.5, 88.5), (439.5, 88.5)); f.step(3, 495.5, 88.5, "fetches")
    f.line((551.5, 244.5), (439.5, 244.5)); f.step(5, 495.5, 244.5, "sends")
    f.line((191.5, 132.5), (242.5, 132.5), (242.5, 244.5), (311.5, 244.5)); f.step(6, 242.5, 192, "reads", "right")
    f.steps(16.5, 321, [(1, "The agent asks for one command, and says why"),
                        (2, "roamspace uploads it, with what a second AI says about it"),
                        (3, "relay fetches it. Nothing ever connects to that machine"),
                        (4, "It runs if you asked for it in the chat, or if you allow it"),
                        (5, "relay sends the output, by itself or if you say so"),
                        (6, "roamspace reads the answer"),
                        (7, "It tells the agent")])
    f.save()


def secrets():
    f = Fig("secrets", 555, "How agents use what you saved",
            "You save a login or a key once. roamspace encrypts it, with a key made from your save key, and keeps it in your storage. Later, an agent asks for it. For a login, roamspace checks which website is in front in the browser, and fills the login in there, or a code that it makes. For a passkey, it signs for the website, and the private key does not go to the workspace. A key for commands goes to one command only.")
    f.card("You", "A card, or a terminal", 16.5, 56.5, 184.5)
    f.host("Your storage", 16.5, 180.5, 184.5, 300.5); f.card("secrets.json", "Encrypted", 28.5, 220.5, 172.5)
    f.host("Your machine", 264.5, 16.5, 703.5, 426.5)
    f.card("roamspace", "Has the save key", 280.5, 56.5, 420.5, 410.5)
    f.host("Workspace", 518.5, 56.5, 691.5, 410.5, "space")
    f.card("Agent", "Only asks", 530.5, 92.5, 679.5)
    f.card("Browser", "On its screen", 530.5, 170.5, 679.5, 320.5, "next")
    f.text("good", 544, 255, "Login"); f.text("good", 544, 305, "Passkey")
    f.card("One command", "Gets the key", 530.5, 334.5, 679.5, cls="next")
    f.line((185.5, 88.5), (279.5, 88.5)); f.step(1, 224.5, 88.5, "save")
    f.line((279.5, 252.5), (173.5, 252.5)); f.step(2, 224.5, 252.5, "encrypts")
    f.line((529.5, 124.5), (421.5, 124.5)); f.step(3, 469.5, 124.5, "asks")
    for n, y, word in (("4a", 200.5, "checks"), ("5a", 250.5, "fills in"), ("4b", 300.5, "signs"), ("4c", 366.5, "gives key")):
        f.line((421.5, y), (529.5, y)); f.step(n, 469.5, y, word)
    f.steps(16.5, 456, [(1, "You save a login or a key"), (2, "Encrypts it, and keeps it in your storage"), (3, "The agent asks for it")])
    f.steps(340, 456, [("4a", "Login: checks which website is in front"), ("5a", "Fills it in there, or a code that it makes"),
                       ("4b", "Passkey: signs for the website, and keeps the key"), ("4c", "Key: gives it to that one command only")])
    f.save()


def primary():
    f = Fig("primary", 456, "How another place becomes the storage",
            "Seven steps, while the workspaces run. Machine A copies all from the old storage to the new one. It closes the old one, which then says where the new one is, encrypted. It copies the rest, says in the new one that it is in use, and uses it. Machine B looks in the old storage each minute, and goes to the new one too. Then the old one is a copy.")
    f.card("Old storage", "Says where the new one is", 16.5, 24.5, 226.5, 250.5, cls="next")
    f.card("New storage", "The same saves", 493.5, 24.5, 703.5, 250.5, cls="space")
    f.card("Machine A", "You run the command", 275.5, 24.5, 444.5, 158.5); f.card("Machine B", "Follows by itself", 275.5, 186.5, 444.5, 250.5)
    f.line((274.5, 104.5), (227.5, 104.5)); f.step(2, 251, 104.5)
    f.line((445.5, 50.5), (492.5, 50.5)); f.step(1, 469, 50.5)
    f.line((445.5, 86.5), (492.5, 86.5)); f.step(3, 469, 86.5)
    f.line((445.5, 122.5), (492.5, 122.5)); f.step(4, 469, 122.5)
    f.line((274.5, 218.5), (227.5, 218.5)); f.step(5, 251, 218.5)
    f.line((445.5, 218.5), (492.5, 218.5)); f.step(6, 469, 218.5)
    f.line((598.5, 251.5), (598.5, 284.5), (121.5, 284.5), (121.5, 251.5), cls="later"); f.step(7, 360, 284.5)
    f.steps(16.5, 330, [(1, "Copies all, while saves go on"), (2, "Closes the old one: saves wait"), (3, "Copies what is new"), (4, "Says that it is in use, and uses it"), ])
    f.steps(366.5, 330, [(5, "Asks each minute where the storage is"), (6, "Uses the new one, and saves again"), (7, "Copies all back, each night")])
    f.save()


def broke():
    f = Fig("what-broke", 521, "What to do after something broke",
            "Four things can have happened. A machine is lost: if it did not keep the storage, continue its workspaces on another machine. If it did, or if only the storage is lost, use the second copy, and then continue the workspaces of the lost machine. Without a second copy, make a new storage: what still runs goes on, and is saved there. All machines are lost: with the save key, and a second copy or an S3 bucket, start again on a new machine. Without those, only what is elsewhere is left, such as in Git. A machine is stolen or sold: take its access away.")
    A, B, C = (16.5, 188.5), (262.5, 452.5), (531.5, 703.5)
    y = [16.5 + 84 * i for i in range(6)]
    mid = [one + 32 for one in y]
    f.card("A machine is lost", "Broken, or gone", A[0], y[0], A[1])
    f.card("The storage is lost", "The machines work", A[0], y[1], A[1])
    f.card("Everything is lost", "All your machines", A[0], y[3], A[1])
    f.card("Stolen, or sold", "Someone else has it", A[0], y[5], A[1])
    f.card("Had the storage?", "Not if that is a bucket", B[0], y[0], B[1])
    f.card("A second copy?", "On a disk or in a bucket", B[0], y[1], B[1])
    f.card("Save key and saves?", "A second copy, or a bucket", B[0], y[3], B[1])
    f.card("Continue", "On another machine", C[0], y[0], C[1], cls="space")
    f.card("Use the copy", "It becomes the storage", C[0], y[1], C[1], cls="space")
    f.card("A new storage", "What runs is saved there", C[0], y[2], C[1], cls="next")
    f.card("Start again", "On a new machine", C[0], y[3], C[1], cls="space")
    f.card("What is elsewhere", "Such as in Git", C[0], y[4], C[1], cls="off")
    f.card("Take access away", "And replace sign-ins", C[0], y[5], C[1], cls="space")
    for i in (0, 1, 3):
        f.line((A[1] + 1, mid[i]), (B[0] - 1, mid[i]))
    for i, word in ((0, "no"), (1, "yes"), (3, "yes")):
        f.line((B[1] + 1, mid[i]), (C[0] - 1, mid[i])); f.word(word, 491.5, mid[i] + 7)
    f.line((357.5, y[0] + 65), (357.5, y[1] - 1)); f.word("yes", 349, y[0] + 74, "right")
    for i in (1, 3):
        f.line((357.5, y[i] + 65), (357.5, mid[i + 1]), (C[0] - 1, mid[i + 1])); f.word("no", 491.5, mid[i + 1] + 7)
    f.line((617.5, y[1] - 1), (617.5, y[0] + 65)); f.word("then", 609, y[0] + 74, "right")
    f.line((A[1] + 1, mid[5]), (C[0] - 1, mid[5]))
    f.save()


overview(); feature_move(); feature_restore(); feature_several(); feature_lend(); feature_rent(); feature_screens(); feature_watch(); feature_relay()
feature_detach(); feature_back(); feature_docker(); feature_copy(); feature_primary(); feature_places(); feature_links(); feature_sign_in(); feature_key()
setup(); moving(); saves(); machines(); files()
parts(); owner(); move(); lost(); broke(); command(); agents(); rented(); relay(); secrets(); primary()
