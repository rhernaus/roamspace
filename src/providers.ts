import { aws } from "./aws.ts";
import { boat, type Provider } from "./clouds.ts";
import { digitalocean } from "./digitalocean.ts";
import { google } from "./google.ts";
import { hetzner } from "./hetzner.ts";

/** By the name that `roamspace cloud add` takes. */
export const CLOUDS: Readonly<Record<string, Provider>> = { boat, aws, google, hetzner, digitalocean };

/** Those where agents can rent. */
export const forAgents = (names: ReadonlyArray<string>) =>
  names.filter((name) => CLOUDS[name]?.endsItself === true);
