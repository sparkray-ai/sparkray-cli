import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { CliUsageError } from "./exit-codes.js";

export function loadLocal(path: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  throw new CliUsageError("Cannot read the local JSON file. Check its contents and permissions.");
}

// Rename a complete, private snapshot. An interrupted write leaves the last good file intact.
export function saveLocal(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* May not have been created. */
    }
    throw error;
  }
}

interface Lock {
  /** Names this lock, so that nobody removes a newer one by mistake. */
  token: string;
  pid: number;
  host: string;
  /** Linux only: process IDs mean something only inside one PID namespace. */
  namespace?: string;
  /** Tells the process from a later one that was given the same ID. */
  mark?: string;
  since: string;
}

/** Locks held by this process. */
const held = new Set<string>();

function pidNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined;
  }
}

/** Something that stays the same for as long as a process runs, or undefined if it cannot be read. */
function processMark(pid: number): string | undefined {
  try {
    if (process.platform === "win32") return undefined;
    if (process.platform === "linux") {
      // The command name comes second, in brackets, and may itself contain spaces and brackets.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // A killed process that its parent has not collected yet still has an ID.
      if (fields[0] === "Z") return "ended";
      return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${fields[19]}`;
    }
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      // The text must not depend on the terminal that asks.
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    return started.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** False only when the process that made the lock has certainly ended. */
function mayBeRunning(lock: Lock): boolean {
  if (lock.host !== hostname() || lock.namespace !== pidNamespace()) return true;
  if (lock.pid === process.pid) return held.has(lock.token);
  try {
    process.kill(lock.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  if (lock.mark === undefined) return true;
  const mark = processMark(lock.pid);
  return mark === undefined || mark === lock.mark;
}

/** The lock in a file, `undefined` if there is no file, `null` if it is not a complete lock. */
function readLock(file: string): Lock | null | undefined {
  try {
    const lock = JSON.parse(readFileSync(file, "utf8")) as Lock | null;
    return typeof lock?.token === "string" && /^[\w-]+$/.test(lock.token) && Number.isInteger(lock.pid) && lock.pid > 0
      ? lock
      : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

/** Create a file that must not exist yet. False if it does. */
function createOnly(file: string, text: string): boolean {
  let handle: number;
  try {
    handle = openSync(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(handle, text);
  } catch (error) {
    unlinkSync(file);
    throw error;
  } finally {
    closeSync(handle);
  }
  return true;
}

/**
 * Keep other processes off a local file until the returned function is called. A lock left behind by
 * a process that was killed is taken over; one that may still be in use never is.
 */
export function lockLocal(path: string): () => void {
  const file = path + ".lock";
  const mark = processMark(process.pid);
  const namespace = pidNamespace();
  const lock: Lock = {
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    ...(namespace === undefined ? {} : { namespace }),
    ...(mark === undefined ? {} : { mark }),
    since: new Date().toISOString(),
  };
  const busy = (owner: Lock | null) =>
    new CliUsageError(
      `Another batch is using this state file${owner ? ` (process ${owner.pid} on ${owner.host}, since ${owner.since})` : ""}. ` +
        "Wait for it to finish, then run the command again. Nothing was created. " +
        `If you are sure that it is no longer running, delete ${file} and try again.`,
    );
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let tries = 0; !createOnly(file, JSON.stringify(lock) + "\n"); tries += 1) {
    const owner = readLock(file);
    // Released a moment ago. The limit is for a file that exists but cannot be opened.
    if (owner === undefined && tries < 100) continue;
    if (!owner || mayBeRunning(owner)) throw busy(owner ?? null);
    // Several commands may find the same leftover. Only the one that makes this file may remove it,
    // and only after another look: by now it could be someone's new lock.
    const claim = `${file}.${owner.token}`;
    if (!createOnly(claim, "")) throw busy(null);
    try {
      if (readLock(file)?.token === owner.token) unlinkSync(file);
    } finally {
      unlinkSync(claim);
    }
  }
  held.add(lock.token);
  return () => {
    held.delete(lock.token);
    try {
      if (readLock(file)?.token === lock.token) unlinkSync(file);
    } catch {
      /* A leftover lock is taken over by the next run. */
    }
  };
}

export async function hiddenKey(): Promise<string> {
  if (!process.stdin.isTTY) throw new CliUsageError("Pipe the API key with --api-key-stdin.");
  const silent = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const reader = createInterface({ input: process.stdin, output: silent, terminal: true });
  const controller = new AbortController();
  reader.once("SIGINT", () => controller.abort());
  reader.once("close", () => controller.abort());
  process.stderr.write("SparkRay API key (hidden): ");
  try {
    return await reader.question("", { signal: controller.signal });
  } finally {
    reader.close();
    process.stderr.write("\n");
  }
}
