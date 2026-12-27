import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Which start of this machine it is, or "unknown". The clock cannot tell: it can be set. */
const bootOf = () => {
  try {
    return NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").replace(/[^0-9a-f]/gu, "");
  } catch {
    return "unknown";
  }
};
const BOOT = /^[0-9a-f]{32}$/u;

/** One holder across processes. Made from T3 Code's service selection lock. */
export async function acquireLock(
  selectionPath: string,
  options?: { readonly waitForRetry?: () => Promise<void> },
): Promise<() => void> {
  const waitForRetry =
    options?.waitForRetry ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  const directory = NodePath.dirname(selectionPath);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = selectionPath + ".lock";
  const boot = bootOf();
  const owner = `${process.pid}.${boot}.${NodeCrypto.randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  // Longer than a slow start may take. Whoever has it and ended is noticed at once.
  const deadline = performance.now() + 600_000;
  const windows = NodeOS.platform() === "win32";
  const removeEmptyLock = () => {
    try {
      NodeFS.rmdirSync(lock);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code) &&
        !(windows && ["EBUSY", "EPERM", "EACCES"].includes(code))
      )
        throw error;
    }
  };
  NodeFS.mkdirSync(candidate, { mode: 0o700 });
  try {
    NodeFS.writeFileSync(NodePath.join(candidate, owner), "", { mode: 0o600 });
    while (true) {
      try {
        // Publish the owner atomically; rename cannot replace another populated directory.
        NodeFS.renameSync(candidate, lock);
        return () => {
          NodeFS.unlinkSync(NodePath.join(lock, owner));
          removeEmptyLock();
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        // Windows MoveFileExW fails with EPERM/EACCES when the target directory already exists.
        const contended =
          code === "EEXIST" ||
          code === "ENOTEMPTY" ||
          (windows && (code === "EPERM" || code === "EACCES"));
        if (!contended) throw error;
      }
      let owners: string[] = [];
      try {
        owners = NodeFS.readdirSync(lock);
      } catch (error) {
        // A Windows rename can fail with EPERM while no lock exists; keep the deadline and delay.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (owners.length === 1) {
        const previous = owners[0]!;
        const [pidText, bootText] = previous.split(".");
        const pid = Number(pidText);
        if (!Number.isSafeInteger(pid) || pid <= 0)
          throw new Error(`Invalid lock owner at ${lock}.`);
        // A lock from an earlier start is dead, even when its PID is live again. Versions until 0.12.2 wrote a time.
        let dead = BOOT.test(boot) && BOOT.test(bootText ?? "") && bootText !== boot;
        if (!dead) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ESRCH" && code !== "EPERM") throw error;
            dead = code === "ESRCH";
          }
        }
        if (dead) {
          // Remove only this dead owner's unique file, never a replacement owner's.
          try {
            NodeFS.unlinkSync(NodePath.join(lock, previous));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
      removeEmptyLock();
      if (performance.now() >= deadline)
        throw new Error(
          `Another roamspace command is still working on this workspace (${lock}). Try again when it is done.`,
        );
      await waitForRetry();
    }
  } finally {
    NodeFS.rmSync(candidate, { recursive: true, force: true });
  }
}
