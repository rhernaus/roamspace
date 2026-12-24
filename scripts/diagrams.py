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
    f = Fig("parts", 749, "The parts of roamspace",
            "Your devices reach a workspace through T3 Connect or Tailscale. The workspace is a container on one of your machines, with an unmodified T3 Code server and one folder. The folder holds all threads, your code, the agents' own sessions, the keys and address, and installed tools. It is saved and moves as a whole. The normal sign-in of Claude Code and Codex, and caches, are not saved. Beside it run an optional Docker helper and the roamspace service, which works with your S3 bucket. The bucket holds the ownership records, the saves, the workspace image, the budgets, and the list of machines that lend. Heavy commands can run on an extra machine, on a copy of the project.")
    f.card("Your devices", "Phone, web and desktop show the threads", 16.5, 16.5, 432.5)
    f.host("One of your machines", 16.5, 122.5, 432.5, 732.5)
    f.card("Workspace", "A container. You can have several", 32.5, 162.5, 416.5, 636.5, "space")
    f.line((224.5, 81.5), (224.5, 161.5))
    f.text("note", 240.5, 107, "T3 Connect or Tailscale")
    f.part("T3 Code server", "Not modified", 46.5, 226.5, 402.5, [
        ("Orchestrator", "records every step"), ("Agents", "Claude Code, Codex, others"), ("Git", "worktrees and checkpoints")])
    f.part("Workspace folder", "Saved, and moves as a whole", 46.5, 370.5, 402.5, [
        ("Threads", "with their full history"), ("Your code", "with uncommitted work"), ("Agent memory", "their own sessions"),
        ("Identity", "keys and address"), ("Tools", "from mise, npm and uv")])
    f.card("Stays on this machine", "Claude and Codex sign-in, caches", 46.5, 558.5, 402.5, cls="off")
    f.card("Docker helper", "Only if you turn it on", 32.5, 652.5, 216.5, cls="off")
    f.card("roamspace", "Starts, saves, restarts", 232.5, 652.5, 416.5)
    f.host("Extra machine, if needed", 480.5, 180.5, 703.5, 300.5, "lost")
    f.card("Copy of a project", "Builds, tests, installs", 496.5, 220.5, 687.5, cls="next")
    f.line((403.5, 252.5), (495.5, 252.5)); f.text("note", 440, 243, "away")
    f.host("Your S3 bucket", 480.5, 316.5, 703.5, 732.5)
    for i, (label, note) in enumerate([("Ownership", "Which machine runs what"), ("Saves", "Encrypted"), ("Workspace image", "Encrypted"),
                                       ("Budgets", "What agents may spend"), ("Lent machines", "How busy, who uses which")]):
        f.card(label, note, 496.5, 356.5 + 72 * i, 687.5)
    f.line((417.5, 684.5), (479.5, 684.5))
    f.line((324.5, 651.5), (324.5, 637.5))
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
    f.line((436.5, 252.5), (518.5, 252.5)); f.step(6, 477.5, 252.5)
    f.line((518.5, 172.5), (436.5, 172.5)); f.step(7, 477.5, 172.5)
    f.line((603.5, 293.5), (603.5, 335.5)); f.step(8, 603.5, 312)
    f.steps(16.5, 444, [(1, "You run the move"), (2, "Stops the workspace"), (3, "Uploads the save"), (4, "Releases ownership")])
    f.steps(360, 444, [(5, "Asks machine B to start it, over SSH"), (6, "Downloads the save"), (7, "Claims ownership"), (8, "Starts the workspace")])
    f.save()


def lost():
    f = Fig("lost-machine", 570, "How a workspace continues after a machine is lost",
            "Machine A is lost. You continue from the last save on machine B, where the command downloads the save, claims ownership and starts the workspace. You then remove the old address and give the new copy a new one. If machine A returns, its roamspace service checks ownership and stops the old copy, whose files are kept.")
    frame(f, ("roamspace", "Background service", "Old copy", "Files are kept", "off"), (*COMMAND, "Workspace", "Running again", "space"), "lost")
    f.card("You", None, M[0], 336.5, M[1])
    f.card("Your address", "Connect or Tailscale", M[0], 444.5, M[1])
    f.line((436.5, 368.5), (477.5, 368.5), (477.5, 278.5), (518.5, 278.5)); f.step(1, 477.5, 326)
    f.line((436.5, 252.5), (518.5, 252.5)); f.step(2, 477.5, 252.5)
    f.line((518.5, 172.5), (436.5, 172.5)); f.step(3, 477.5, 172.5)
    f.line((603.5, 293.5), (603.5, 335.5)); f.step(4, 603.5, 312)
    f.line((360, 401.5), (360, 443.5)); f.step(5, 360, 420)
    f.line((201.5, 172.5), (283.5, 172.5), cls="later"); f.step(6, 242.5, 172.5)
    f.line((116.5, 293.5), (116.5, 335.5), cls="later"); f.step(7, 116.5, 312)
    f.steps(16.5, 444, [(None, "If machine A returns:"), (6, "Checks ownership"), (7, "Stops the old copy")])
    f.steps(467, 444, [(1, "You continue from the last save"), (2, "Downloads the save"), (3, "Claims ownership"), (4, "Starts the workspace"), (5, "You give it a new address")])
    f.save()


def burst():
    f = Fig("burst", 409, "How heavy commands run on another machine",
            "The workspace with its agents and their sign-in stays on your machine. roamspace gets an empty container on another machine of yours, or on a rented one. A command with away in front runs there on a copy of the project, with its Git history. Its output comes back, and what changed in the files that are named. roamspace ends it when nobody uses it or its time is over.")
    f.host("Your machine", 16.5, 16.5, 296.5, 280.5)
    f.card("roamspace", "Command or service", 32.5, 56.5, 280.5, 128.5)
    f.card("Workspace", "T3 Code, agents and their sign-in", 32.5, 144.5, 280.5, 264.5, "space")
    f.text("note", 46, 210.5, "Your project, with ignored files")
    f.text("note", 46, 230.5, "Every command without away")
    f.host("Another one of yours, or a rented one", 439.5, 16.5, 703.5, 280.5, "lost")
    f.card("Empty container", "Ends by itself", 455.5, 56.5, 687.5, 264.5, "next")
    f.card("Copy of the project", "With its Git history", 469.5, 144.5, 673.5, 250.5)
    f.text("note", 483, 210.5, "None of your sign-ins")
    f.text("note", 483, 230.5, "Builds, tests and installs")
    for n, y, x, x2, cls in ((1, 78.5, 281.5, 454.5, "line"), (4, 108.5, 281.5, 454.5, "later"),
                             (2, 172.5, 281.5, 468.5, "line"), (3, 222.5, 468.5, 281.5, "line")):
        f.line((x, y), (x2, y), cls=cls); f.step(n, 368, y)
    f.steps(16.5, 308, [(1, "Gets a machine, when you or an agent asks for one"), (2, "Sends the project as it is now, and the command: away pnpm test"),
                        (3, "Output comes back, and what changed in the files that you name with --back"), (4, "Ends it when nobody uses it, when its time is over, or when you say so")])
    f.save()


def agents():
    f = Fig("agents", 465, "How an agent gets another machine",
            "An agent in the workspace asks the roamspace service on your machine for another machine. For one of your own, roamspace writes the request in your S3 bucket. That machine sees it there and starts an empty container, for free. For a rented one, roamspace first sets the price of all its hours aside in the budget in your bucket, and then rents it from the cloud provider. The agent gets an SSH key for this use only.")
    f.host("Your machine", 16.5, 16.5, 232.5, 432.5)
    f.card("roamspace", "Has the provider's key", 32.5, 56.5, 216.5, 272.5)
    f.card("Workspace", "The agent works here", 32.5, 352.5, 216.5, cls="space")
    f.line((78.5, 351.5), (78.5, 273.5)); f.step(1, 78.5, 316)
    f.line((170.5, 273.5), (170.5, 351.5)); f.step(4, 170.5, 309)
    f.host("Your S3 bucket", 284.5, 16.5, 451.5, 216.5)
    f.card("Lent machines", "Who uses which", 300.5, 56.5, 435.5)
    f.card("Budget", "What is left", 300.5, 136.5, 435.5)
    f.host("Another machine of yours", 503.5, 16.5, 703.5, 136.5)
    f.card("Empty container", "Free", 519.5, 56.5, 687.5, cls="next")
    f.host("Cloud provider", 503.5, 168.5, 703.5, 288.5, "lost")
    f.card("Rented machine", "Paid by the hour", 519.5, 208.5, 687.5, cls="next")
    f.line((217.5, 88.5), (299.5, 88.5)); f.step("2a", 258.5, 88.5)
    f.line((436.5, 88.5), (518.5, 88.5)); f.step("3a", 477.5, 88.5)
    f.line((217.5, 168.5), (299.5, 168.5)); f.step("2b", 258.5, 168.5)
    f.line((217.5, 248.5), (518.5, 248.5)); f.step("3b", 368, 248.5)
    f.steps(284.5, 318, [(1, "The agent asks roamspace for a machine"), ("2a", "One of yours: writes down who wants to use it"),
                         ("3a", "That machine sees it there, and starts a container"), ("2b", "Or a rented one: sets the price of all its hours aside"),
                         ("3b", "Rents it from the provider, if that fits in the budget"), (4, "The agent gets an SSH key for this use only")])
    f.save()


def rented():
    f = Fig("rented-machine", 625, "How a rented machine gets ready",
            "roamspace at home makes an SSH key for this rental, the rental key. It asks the cloud provider for a machine, and sends a start script along that allows this key. The provider makes the machine, which runs the script. The script gets or builds the workspace image, and starts an empty container. It then reports in your S3 bucket that the machine is ready, with the public part of the machine's own SSH key. roamspace reads the report, asks the provider for the address, and checks that the machine answers with that key. It gives the workspace the address and the keys, in a folder that is read-only there. From then on, away connects to the machine over SSH, and enters the container.")
    f.host("Your machine", 16.5, 16.5, 232.5, 496.5)
    f.card("roamspace", "Makes the rental key", 32.5, 56.5, 216.5, 336.5)
    f.card("Workspace", "An agent uses away", 32.5, 416.5, 216.5, cls="space")
    f.card("Cloud provider", "Makes the machine", 284.5, 56.5, 451.5)
    f.host("Your S3 bucket", 284.5, 152.5, 451.5, 352.5)
    f.card("Image", "Encrypted", 300.5, 192.5, 435.5)
    f.card("Report", "Its public key", 300.5, 272.5, 435.5)
    f.host("Rented machine", 503.5, 16.5, 703.5, 496.5, "lost")
    f.card("Start script", "Allows the rental key", 519.5, 56.5, 687.5, 336.5)
    f.card("Empty container", "Runs the commands", 519.5, 416.5, 687.5, cls="next")
    f.line((217.5, 88.5), (283.5, 88.5)); f.step(1, 248.5, 88.5)
    f.line((452.5, 88.5), (518.5, 88.5)); f.step(2, 483.5, 88.5)
    f.line((436.5, 224.5), (518.5, 224.5)); f.step(3, 477.5, 224.5)
    f.line((603.5, 337.5), (603.5, 415.5)); f.step(4, 603.5, 373)
    f.line((518.5, 304.5), (436.5, 304.5)); f.step(5, 477.5, 304.5)
    f.line((299.5, 304.5), (217.5, 304.5)); f.step(6, 258.5, 304.5)
    f.line((124.5, 337.5), (124.5, 415.5)); f.step(7, 124.5, 373)
    f.line((217.5, 448.5), (502.5, 448.5)); f.step(8, 368, 448.5)
    f.steps(16.5, 524, [(1, "Asks for a machine, and sends a start script"), (2, "Makes it, and the machine runs the script"),
                        (3, "Gets or builds the workspace image"), (4, "Starts an empty container")])
    f.steps(360, 524, [(5, "Reports that it is ready, with the machine's key"), (6, "Gets the address, and checks the machine's key"),
                       (7, "Gives the workspace the address and the keys"), (8, "Connects over SSH, and enters the container")])
    f.save()


def relay():
    f = Fig("relay", 497, "How an agent works on a machine that only you can reach",
            "An agent in the workspace asks for one command, and says why. roamspace on your machine uploads it to your S3 bucket, encrypted, with the risk score of a second AI. relay.sh on the other machine, where you logged in yourself, fetches it. Nothing connects to that machine. You allow the command, or not. relay.sh sends the output, if you say so. roamspace reads the answer, and tells the agent.")
    def verb(x, y, s, anchor="middle"):
        f.text("note", x, y, s, f' text-anchor="{anchor}"')
    f.host("Your machine", 16.5, 16.5, 202.5, 292.5)
    f.card("roamspace", "Keeps the secret", 28.5, 56.5, 190.5, 152.5)
    f.card("Workspace", "The agent works here", 28.5, 212.5, 190.5, cls="space")
    f.line((52.5, 211.5), (52.5, 153.5)); f.step(1, 52.5, 184); verb(68, 188.5, "asks", "start")
    f.line((134.5, 153.5), (134.5, 211.5)); f.step(7, 134.5, 181); verb(150, 185.5, "tells", "start")
    f.host("Your S3 bucket", 300.5, 16.5, 450.5, 292.5)
    f.card("Command", "Encrypted", 312.5, 56.5, 438.5)
    f.card("Answer", "Encrypted", 312.5, 212.5, 438.5)
    f.host("Only you log in here", 540.5, 16.5, 703.5, 292.5, "lost")
    f.card("relay.sh", "You started it", 552.5, 56.5, 691.5, 276.5)
    f.step(4, 576.5, 166.5); verb(592, 171, "you allow it", "start")
    f.line((191.5, 88.5), (311.5, 88.5)); f.step(2, 251.5, 88.5); verb(251.5, 114, "uploads")
    f.line((439.5, 88.5), (551.5, 88.5)); f.step(3, 495.5, 88.5); verb(495.5, 114, "fetches")
    f.line((551.5, 244.5), (439.5, 244.5)); f.step(5, 495.5, 244.5); verb(495.5, 270, "sends")
    f.line((311.5, 244.5), (242.5, 244.5), (242.5, 132.5), (191.5, 132.5)); f.step(6, 242.5, 192); verb(258, 196.5, "reads", "start")
    f.steps(16.5, 321, [(1, "Asks for one command, and says why"),
                        (2, "Uploads it, with the risk score of a second AI"),
                        (3, "Fetches it. Nothing ever connects to that machine"),
                        (4, "You allow it, or not. Without that, it never runs"),
                        (5, "Sends the output, if you say so"),
                        (6, "Reads the answer"),
                        (7, "Tells the agent")])
    f.save()


overview(); parts(); move(); lost(); burst(); agents(); rented(); relay()
