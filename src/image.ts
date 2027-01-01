import * as NodeCrypto from "node:crypto";

import away from "../image/away.mjs" with { type: "text" };
import agents from "../image/agents.md" with { type: "text" };
import apt from "../image/apt.sh" with { type: "text" };
import asRoot from "../image/as-root.sh" with { type: "text" };
import bashEnv from "../image/bash-env.sh" with { type: "text" };
import browser from "../image/browser.sh" with { type: "text" };
import chrome from "../image/chrome.desktop" with { type: "text" };
import docker from "../image/docker.sh" with { type: "text" };
import doctor from "../image/doctor.sh" with { type: "text" };
import dockerfile from "../image/Dockerfile" with { type: "text" };
import fill from "../image/fill.mjs" with { type: "text" };
import gitconfig from "../image/gitconfig" with { type: "text" };
import health from "../image/health.sh" with { type: "text" };
import hooks from "../image/hooks" with { type: "text" };
import knownHosts from "../image/known_hosts" with { type: "text" };
import lent from "../image/lent.sh" with { type: "text" };
import load from "../image/load.sh" with { type: "text" };
import main from "../image/main.html" with { type: "text" };
import mimeapps from "../image/mimeapps.list" with { type: "text" };
import missing from "../image/missing.sh" with { type: "text" };
import news from "../image/news.sh" with { type: "text" };
import opencode from "../image/opencode.js" with { type: "text" };
import pkill from "../image/pkill.sh" with { type: "text" };
import profile from "../image/profile.sh" with { type: "text" };
import saves from "../image/saves.mjs" with { type: "text" };
import screen from "../image/screen.html" with { type: "text" };
import screens from "../image/screens.py" with { type: "text" };
import session from "../image/session.sh" with { type: "text" };
import signIn from "../image/sign-in.js" with { type: "text" };
import start from "../image/start.sh" with { type: "text" };
import sudoers from "../image/sudoers" with { type: "text" };
import systemctl from "../image/systemctl.sh" with { type: "text" };
import t3 from "../image/t3.sh" with { type: "text" };
import tailscale from "../image/tailscale.sh" with { type: "text" };
import tint2rc from "../image/tint2rc" with { type: "text" };
import upkeep from "../image/upkeep.sh" with { type: "text" };
import xterm from "../image/xterm" with { type: "text" };
import agentSetup from "../docs/agent-setup.md" with { type: "text" };
import commands from "../docs/commands.md" with { type: "text" };
import guide from "../docs/guide.md" with { type: "text" };
import howItWorks from "../docs/how-it-works.md" with { type: "text" };
import importing from "../docs/import.md" with { type: "text" };
import knownProblems from "../docs/known-problems.md" with { type: "text" };
import olderVersions from "../docs/older-versions.md" with { type: "text" };
import updates from "../docs/updates.md" with { type: "text" };
import whatBroke from "../docs/what-broke.md" with { type: "text" };
import { TESTED_T3 } from "./t3.ts";

export const RECIPE: Readonly<Record<string, string>> = {
  Dockerfile: dockerfile,
  "agents.md": agents,
  "apt.sh": apt,
  "as-root.sh": asRoot,
  "away.mjs": away,
  "bash-env.sh": bashEnv,
  "browser.sh": browser,
  "chrome.desktop": chrome,
  "docker.sh": docker,
  "doctor.sh": doctor,
  "fill.mjs": fill,
  gitconfig,
  "health.sh": health,
  hooks,
  known_hosts: knownHosts,
  "lent.sh": lent,
  "load.sh": load,
  "main.html": main,
  "mimeapps.list": mimeapps,
  "missing.sh": missing,
  "news.sh": news,
  "opencode.js": opencode,
  "pkill.sh": pkill,
  "profile.sh": profile,
  "saves.mjs": saves,
  "screen.html": screen,
  "screens.py": screens,
  "session.sh": session,
  "sign-in.js": signIn,
  "start.sh": start,
  sudoers,
  "systemctl.sh": systemctl,
  "t3.sh": t3,
  "tailscale.sh": tailscale,
  tint2rc,
  "upkeep.sh": upkeep,
  xterm,
  // For agents, who read there what fits the version that they work in.
  "docs/agent-setup.md": agentSetup,
  "docs/commands.md": commands,
  "docs/guide.md": guide,
  "docs/how-it-works.md": howItWorks,
  "docs/import.md": importing,
  "docs/known-problems.md": knownProblems,
  "docs/older-versions.md": olderVersions,
  "docs/updates.md": updates,
  "docs/what-broke.md": whatBroke,
};

const hash = (what: object) => NodeCrypto.createHash("sha256").update(JSON.stringify(what)).digest("hex");

/** Where a workspace has the programs of roamspace. It can only read them, so they work whatever an agent changes. */
export const PROGRAMS = "/opt/roamspace";
/** Where it has the folder with those of all versions on this machine. T3 Code can start again from another one than the rest: see image/t3.sh. */
export const ALL_PROGRAMS = "/run/roamspace-programs";
/** Beside those on this machine: the scripts for a container that is lent or rented. */
export const FOR_AWAY = "scripts";
/** Which file goes where. The Dockerfile says that, so there is no second list. */
const COPIES = [...dockerfile.matchAll(/^COPY (?:--chmod=(\d+) )?(?!--)(.+) (\S+)$/gmu)].flatMap(([, mode = "644", sources, to]) =>
  sources!.split(" ").flatMap((source) =>
    Object.keys(RECIPE)
      .filter((file) => (source.endsWith("/") ? file.startsWith(source) : file === source))
      .map((file) => ({ file, to: to!.endsWith("/") ? `${to}${file.slice(file.lastIndexOf("/") + 1)}` : to!, mode: Number.parseInt(mode, 8) })),
  ),
);
/** The scripts and docs of this version, by their name in `PROGRAMS`. An update brings all of them to the workspaces that run. */
export const SCRIPTS: Readonly<Record<string, { readonly text: string; readonly mode: number }>> = Object.fromEntries(
  COPIES.filter(({ to }) => to.startsWith(`${PROGRAMS}/`)).map(({ file, to, mode }) => [to.slice(PROGRAMS.length + 1), { text: RECIPE[file]!, mode }]),
);
/** Which version of those. */
export const NEWEST = hash(SCRIPTS).slice(0, 16);
/** All else makes the system. Only a change in this needs a new image. */
export const SYSTEM: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(RECIPE).filter(([name]) => !COPIES.some(({ file, to }) => file === name && to.startsWith(`${PROGRAMS}/`))),
);

const TESTED_T3_SHA256 = "f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2";
const PREFIX = "t3code:";

/** How a workspace's record names the image built here for a T3 Code release. */
export const imageForT3 = (version: string) => `${PREFIX}${version}`;
/** Made here from the recipe of this version, and a release of T3 Code. Nothing in this name can lead to another place. */
export const isRelease = (image: string) => image.startsWith(PREFIX) && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/u.test(image.slice(PREFIX.length));
export const describeImage = (image: string) =>
  image.startsWith(PREFIX) ? `T3 Code ${image.slice(PREFIX.length)}` : `the image ${image}`;

/** Docker's own rootless engine, for containers in a workspace. The version of its commands in the Dockerfile has to fit. */
export const HELPER_RECIPE = {
  Dockerfile: `FROM docker.io/library/docker:29.10.2-dind-rootless@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9
USER root
RUN mv /usr/local/bin/rootlesskit /usr/bin/rootlesskit
# Its own cp leaves out the attributes of files. A new volume gets its user from the folder.
RUN apk add --no-cache coreutils && mkdir /images && chown 1000:1000 /images
ENTRYPOINT []
CMD ["sh"]
`,
};
export const HELPER_IMAGE = `localhost/roamspace-docker:${hash(HELPER_RECIPE).slice(0, 10)}`;

/**
 * What the engine calls `image` on this machine. Two machines can have different roamspace
 * versions, so the record holds the T3 Code version and each machine builds its own recipe.
 */
export const localImage = (
  image: string,
): { readonly tag: string; readonly build: ReadonlyArray<string> | null } => {
  if (!image.startsWith(PREFIX)) return { tag: image, build: null };
  const version = image.slice(PREFIX.length);
  return {
    tag: `localhost/roamspace:${version}-${hash(SYSTEM).slice(0, 10)}`,
    build: [
      "--build-arg",
      `T3_VERSION=${version}`,
      ...(version === TESTED_T3 ? ["--build-arg", `T3_SHA256=${TESTED_T3_SHA256}`] : []),
    ],
  };
};

/**
 * The folder on this machine with what a workspace has in `PROGRAMS`. All that is not in `SCRIPTS` comes from the image, and never changes there.
 * A container that was made for other `needs` has another folder, so it keeps the scripts that it can work with until it restarts.
 */
export const programsFor = (tag: string, needs: number) => hash([tag, needs]).slice(0, 16);
