import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
