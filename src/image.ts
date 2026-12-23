import * as NodeCrypto from "node:crypto";

import agents from "../image/agents.md" with { type: "text" };
import dockerfile from "../image/Dockerfile" with { type: "text" };
import gitconfig from "../image/gitconfig" with { type: "text" };
import knownHosts from "../image/known_hosts" with { type: "text" };
import profile from "../image/profile.sh" with { type: "text" };
import start from "../image/start.sh" with { type: "text" };
import tailscale from "../image/tailscale.sh" with { type: "text" };
import { TESTED_T3 } from "./t3.ts";

export const RECIPE: Readonly<Record<string, string>> = {
  Dockerfile: dockerfile,
  "agents.md": agents,
  gitconfig,
  known_hosts: knownHosts,
  "profile.sh": profile,
  "start.sh": start,
  "tailscale.sh": tailscale,
};

const TESTED_T3_SHA256 = "bf4f5fb427ccc44d980f67884252febc8f34f5902ac07734c1cac2b2b33f332e";
const PREFIX = "t3code:";

/** How a workspace's record names the image built here for a T3 Code release. */
export const imageForT3 = (version: string) => `${PREFIX}${version}`;

/**
 * What the engine calls `image` on this machine. Two machines can have different roamspace
 * versions, so the record holds the T3 Code version and each machine builds its own recipe.
 */
export const localImage = (
  image: string,
): { readonly tag: string; readonly build: ReadonlyArray<string> | null } => {
  if (!image.startsWith(PREFIX)) return { tag: image, build: null };
  const version = image.slice(PREFIX.length);
  const recipe = NodeCrypto.createHash("sha256").update(JSON.stringify(RECIPE)).digest("hex");
  return {
    tag: `localhost/roamspace:${version}-${recipe.slice(0, 10)}`,
    build: [
      "--build-arg",
      `T3_VERSION=${version}`,
      ...(version === TESTED_T3 ? ["--build-arg", `T3_SHA256=${TESTED_T3_SHA256}`] : []),
    ],
  };
};
