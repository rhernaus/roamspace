/** A storage for tests: what a bucket has, in memory or in a folder. */
import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { encodeRecord, type StoredRecord, WorkspaceRecord } from "../src/Records.ts";

export interface Objects {
  readonly get: (key: string) => Uint8Array | undefined;
  readonly set: (key: string, bytes: Uint8Array) => unknown;
  readonly delete: (key: string) => unknown;
  readonly keys: () => Iterable<string>;
}
/** As versitygw keeps them. */
export const inFolder = (root: string): Objects => ({
  get: (key) => (fs.statSync(path.join(root, key), { throwIfNoEntry: false })?.isFile() ? new Uint8Array(fs.readFileSync(path.join(root, key))) : undefined),
  set: (key, bytes) => {
    fs.mkdirSync(path.dirname(path.join(root, key)), { recursive: true });
    fs.writeFileSync(path.join(root, key), bytes);
  },
  delete: (key) => fs.rmSync(path.join(root, key), { force: true }),
  keys: () =>
    fs.existsSync(root)
      ? fs.readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((one) => (one.isFile() ? [path.relative(root, path.join(one.parentPath, one.name))] : []))
      : [],
});

export const bytesOf = (text: string) => new TextEncoder().encode(text);
export const textIn = (objects: Objects, key: string) => {
  const found = objects.get(key);
  return found === undefined ? undefined : new TextDecoder().decode(found);
};
const etagOf = (bytes: Uint8Array) => `"${NodeCrypto.createHash("md5").update(bytes).digest("hex")}"`;
const decode = Schema.decodeSync(Schema.fromJsonString(WorkspaceRecord));

/** Like src/Records.ts, without the network. `external` goes around each request. */
export const recordsOn = (objects: Objects, external: <A>(ask: Effect.Effect<A>) => Effect.Effect<A> = (ask) => ask) => {
  const ask = <A>(what: () => A) => external(Effect.sync(what));
  const sizeOf = (key: string) => ({ key, size: objects.get(key)!.length });
  const put = (key: string, bytes: Uint8Array, etag: string | null) => {
    const now = objects.get(key);
    if ((now === undefined ? null : etagOf(now)) !== etag) return false;
    objects.set(key, bytes);
    return true;
  };
  const read = (key: string) => {
    const found = objects.get(key);
    return found && { text: new TextDecoder().decode(found), etag: etagOf(found) };
  };
  return {
    names: ask(() => [...objects.keys()].flatMap((key) => /^workspaces\/(.*)\.json$/u.exec(key)?.[1] ?? [])),
    read: (name: string) =>
      ask((): StoredRecord | undefined => {
        const found = read(`workspaces/${name}.json`);
        return found && { record: decode(found.text), etag: found.etag };
      }),
    write: (name: string, record: WorkspaceRecord, etag: string | null) =>
      Effect.flatMap(Effect.orDie(encodeRecord(record)), (text) => ask(() => put(`workspaces/${name}.json`, bytesOf(text), etag))),
    readShared: (key: string) => ask(() => read(`${key}.json`)),
    writeShared: (key: string, text: string, etag: string | null) => ask(() => put(`${key}.json`, bytesOf(text), etag)),
    files: {
      all: (folder: string) => ask(() => [...objects.keys()].filter((key) => key.startsWith(folder)).map(sizeOf)),
      top: ask(() => {
        const keys = [...objects.keys()];
        return { files: keys.filter((key) => !key.includes("/")).map(sizeOf), folders: [...new Set(keys.flatMap((key) => (key.includes("/") ? [key.slice(0, key.indexOf("/") + 1)] : [])))] };
      }),
      read: (key: string) => ask(() => objects.get(key)),
      write: (key: string, bytes: Uint8Array) => ask(() => void objects.set(key, bytes)),
      remove: (key: string) => ask(() => void objects.delete(key)),
    },
  };
};
