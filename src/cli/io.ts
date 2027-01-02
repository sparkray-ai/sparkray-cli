import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { createInterface } from "node:readline/promises";

import {
  collectOutputFiles,
  isReviewPending,
  SparkRayApiError,
  SparkRayBudgetExceededError,
  SparkRayConcurrencyLimitError,
  SparkRayIdempotencyConflictError,
  SparkRayPermissionError,
  SparkRayPriceChangedError,
  SparkRayPricingUnavailableError,
  SparkRayQuoteUnusableError,
  SparkRayStreamInterruptedError,
  SparkRayTaskFailedError,
  SparkRayWaitTimeoutError,
} from "@sparkray/sdk";
import type { Asset, AssetList, ServiceStatus, TaskRecord, UploadContentType } from "@sparkray/sdk";

import { CliSpendRefusedError, CliUsageError, isMissingApiKeyError } from "./exit-codes.js";
import { accountRefusal, recoveryOf } from "./recovery.js";

export { isMissingApiKeyError };

export const MAX_CLI_INPUT_BYTES = 1_048_576;

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdinIsTTY: boolean;
  readStdin: () => Promise<string>;
  confirm: (message: string) => Promise<boolean>;
  env: NodeJS.ProcessEnv;
}

export function defaultCliIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    readStdin: async () => {
      const chunks: string[] = [];
      const stream: AsyncIterable<unknown> = process.stdin;
      for await (const chunk of stream) {
        if (typeof chunk === "string") chunks.push(chunk);
        else if (chunk instanceof Uint8Array) chunks.push(new TextDecoder().decode(chunk));
        else throw new TypeError("stdin yielded an unsupported value");
      }
      return chunks.join("");
    },
    confirm: async (message) => {
      const prompt = createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      try {
        const answer = await prompt.question(`${message} Continue? [y/N] `);
        return /^(?:y|yes)$/i.test(answer.trim());
      } finally {
        prompt.close();
      }
    },
    env: process.env,
  };
}

export function outputValue(value: unknown, json: boolean, io: CliIo): void {
  if (json) {
    io.stdout(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (typeof value === "string") {
    io.stdout(`${value}\n`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) io.stdout(`${formatRecord(item)}\n`);
    return;
  }
  io.stdout(`${formatRecord(value)}\n`);
}

function formatRecord(value: unknown): string {
  if (value === null || typeof value !== "object") return String(value);
  const rows = Object.entries(value).map(([key, item]) => {
    const formatted =
      item !== null && typeof item === "object"
        ? JSON.stringify(item)
        : item === undefined
          ? ""
          : String(item);
    return `${key}: ${formatted}`;
  });
  return rows.join("\n");
}

function serviceHost(serviceBaseUrl: string): string {
  try {
    return new URL(serviceBaseUrl).host;
  } catch {
    return serviceBaseUrl;
  }
}

/**
 * Turns the structure from `getStatus()` into one sentence a person can read.
 *
 * This is the first command the README recommends, and the only one that needs no key and costs
 * nothing, so the whole burden of demonstrating that the platform is alive rests on it. In four
 * lines of raw JSON the eye lands on `operational: false` and never reaches the health line, so the
 * conclusion has to come first, as a sentence, naming who answered and how fast. Anyone who wants
 * the structure can still add `--json`, where not a field has changed.
 */
export function describeServiceStatus(
  status: ServiceStatus,
  serviceBaseUrl: string,
  elapsedMs: number,
): string {
  const host = serviceHost(serviceBaseUrl);
  if (status.operational) {
    return `SparkRay is reachable — ${host} answered in ${elapsedMs} ms.`;
  }
  // A status of 0 means nothing left or arrived locally: the network, a proxy, or an edited base URL.
  if (status.health.status === 0) {
    const detail = status.health.error ? ` (${status.health.error})` : "";
    return (
      `SparkRay could not be reached — no answer from ${host}${detail}. ` +
      "Check your network or proxy, then SPARKRAY_SERVICE_BASE_URL if you overrode it."
    );
  }
  // A 403 or 451 does not mean the service is broken; it means this request's origin was refused.
  // Reporting it as an outage and pointing at the status page sends people the wrong way - the
  // status page is fine, and what needs checking is the egress: a proxy, a corporate gateway, or a
  // request coming from a region this service does not serve. This deliberately asserts none of
  // them and merely lists the possibilities.
  if (status.health.status === 403 || status.health.status === 451) {
    return (
      `SparkRay refused this request — ${host} answered HTTP ${status.health.status} on /healthz. ` +
      "That is a rejection of where the request came from, not a service fault. " +
      "Check whether a proxy or gateway sits in front of you, and whether this network is in a region SparkRay serves."
    );
  }
  if (!status.health.ok) {
    return (
      `SparkRay is not healthy — ${host} answered HTTP ${status.health.status} on /healthz. ` +
      "Current incidents are at https://status.sparkray.ai."
    );
  }
  return (
    `SparkRay answered but reports it is not ready — ${host} returned ` +
    `HTTP ${status.readiness.status} on /readyz. Current incidents are at https://status.sparkray.ai.`
  );
}

function describeApiKeyState(env: NodeJS.ProcessEnv): string {
  const key = env.SPARKRAY_API_KEY;
  if (!key) return "SPARKRAY_API_KEY is not set in this shell.";
  // Only the first 6 characters, the length of `sk-sr-`: enough to tell "pasted somebody else's
  // key" or "used a console cookie as a key" apart, without printing the secret itself into a
  // terminal or a CI log.
  if (!key.startsWith("sk-sr-")) {
    return `SPARKRAY_API_KEY starts with "${key.slice(0, 6)}", not "sk-sr-", so this shell holds the wrong value.`;
  }
  return "SPARKRAY_API_KEY is set with the right prefix, so the key itself is revoked, expired, or from another account.";
}

/** A 403 is never a balance problem; the SDK already tells its causes apart. */
function describeForbidden(error: SparkRayApiError): string {
  switch (accountRefusal(error.code, error.message)) {
    case "email":
      return "Next: verify your account's email address at https://sparkray.ai/console, then run the command again. Changing the key does not help.";
    case "model":
      return "Next: this account cannot use this model. `sparkray models list` shows the models you can call. Changing the key does not help.";
    default:
      break;
  }
  if (error instanceof SparkRayPermissionError) {
    switch (error.kind) {
      case "model_not_allowed":
        return "Next: this key may not call this model. Check the key's model restrictions at https://sparkray.ai/console/keys.";
      case "ip_not_allowed":
        return "Next: this network address is not on the key's IP allowlist. Add it, or use a key without one, at https://sparkray.ai/console/keys.";
      case "missing_capability":
        return "Next: give this key the permission named above, or use a key that has it, at https://sparkray.ai/console/keys. Topping up does not change permissions.";
      default:
        break;
    }
  }
  if (error.dialect === "foreign") {
    return "Next: this refusal did not come from SparkRay, so something in between most likely answered. Check any proxy, VPN or corporate gateway between this machine and api.sparkray.ai.";
  }
  return "Next: this key is not allowed to do that. Check its permissions, model restrictions and IP allowlist at https://sparkray.ai/console/keys.";
}

/** Which command failed, so a hint can depend on it: an asset 404 is not an unknown model. */
export interface NextStepContext {
  /** An `assets` command. */
  assets?: boolean;
  /** `prompt enhance`, whose keys do not behave like a task's. */
  rewrite?: boolean;
}

/**
 * The server's message says what happened; the terminal still owes a sentence about what to do now.
 * Printed only in human-readable mode, never under `--json`.
 */
export function describeNextStep(
  error: unknown,
  env: NodeJS.ProcessEnv,
  context: NextStepContext = {},
): string | undefined {
  if (isMissingApiKeyError(error)) {
    return (
      'Next: SPARKRAY_API_KEY is not set in this shell. Set it with export SPARKRAY_API_KEY="sk-sr-..." ' +
      '(PowerShell: $env:SPARKRAY_API_KEY = "sk-sr-..."), then run the command again. ' +
      "Create a key at https://sparkray.ai/console/keys. `sparkray status` and `sparkray docs search` work without one."
    );
  }
  if (error instanceof SparkRayWaitTimeoutError) {
    return `Next: the task keeps running and is billed normally. Resume with \`sparkray wait ${error.taskId}\` or check it with \`sparkray get ${error.taskId}\`. Do not run the create again.`;
  }
  if (error instanceof SparkRayTaskFailedError) {
    return `Next: \`sparkray get ${error.taskId}\` shows the full record. \`sparkray retry ${error.taskId}\` creates a new paid task.`;
  }
  if (error instanceof SparkRayStreamInterruptedError) {
    return `Next: the stream ended before it finished${error.taskId ? ` (task ${error.taskId})` : ""}. Running chat again is a second paid request.`;
  }
  if (error instanceof SparkRayQuoteUnusableError || error instanceof SparkRayBudgetExceededError) {
    return "Next: nothing was created. `sparkray quote <model> --input ...` shows the price for this exact input.";
  }
  if (error instanceof SparkRayPriceChangedError) {
    return "Next: nothing was created. Quote again with `sparkray quote` and decide on the new price; the CLI never resubmits at a higher price.";
  }
  if (error instanceof SparkRayPricingUnavailableError) {
    if (recoveryOf(error).outcomeUnknown) {
      return "Next: pricing is temporarily unavailable. Try the same request again shortly.";
    }
    return "Next: pricing is temporarily unavailable, so nothing was created. Try again shortly.";
  }
  if (error instanceof SparkRayConcurrencyLimitError) {
    return "Next: too many of your tasks are running. Wait for one to finish; retrying sooner does not help.";
  }
  if (error instanceof SparkRayIdempotencyConflictError) {
    return "Next: this idempotency key was already used for a different request. A changed request needs a new --idempotency-key.";
  }
  if (!(error instanceof SparkRayApiError)) return undefined;
  if (context.rewrite === true && error.status === 409) {
    return "Next: an earlier rewrite with this key is still running, or it failed without a charge. Wait a moment and run the same command again. If it failed, use a new --idempotency-key.";
  }
  if (context.assets === true && error.status === 404) {
    return "Next: check the asset id. `sparkray assets list` shows the assets this key's library holds; a deleted asset is gone for good.";
  }
  switch (error.status) {
    case 400:
      return "Next: re-read the schema with `sparkray models get <model>` and build --input from it.";
    case 401:
      return `Next: ${describeApiKeyState(env)} Create or rotate a key at https://sparkray.ai/console/keys.`;
    case 402:
      return "Next: top up, or raise the key's spend cap, at https://sparkray.ai/console. Asking again does not change a balance or a cap.";
    case 403:
      return describeForbidden(error);
    case 404:
      return "Next: check the id. A key only sees the tasks it created itself; `sparkray models list` shows the models this account can call.";
    case 409:
      return "Next: the request conflicts with the task's current state. `sparkray get <task-id>` shows it.";
    case 410:
      return "Next: this output is no longer available.";
    case 413:
      return "Next: the body is too large. Upload the media with `sparkray upload` and send the returned sparkray:// URI instead.";
    case 429: {
      const wait =
        error.retryAfterSeconds === undefined
          ? "after a short backoff"
          : `in ${error.retryAfterSeconds}s (Retry-After)`;
      return `Next: back off and retry ${wait}. The limit counts per account, so creating more keys does not raise it.`;
    }
    default:
      if (error.status >= 500) {
        return "Next: this one is on our side. Retry with backoff; if it persists, quote the request id at https://sparkray.ai/contact.";
      }
      return undefined;
  }
}

function describeAssetLine(asset: Asset): string {
  const favorite = asset.favorite === true ? "  (favorite)" : "";
  return `${asset.uri}  ${asset.kind}  ${formatBytes(asset.bytes)}  ${asset.name}${favorite}`;
}

const BYTE_UNITS = ["KB", "MB", "GB", "TB"] as const;

/** Binary units, as the asset API counts them (500 MB = 524288000 bytes). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  let value = bytes;
  let unit: (typeof BYTE_UNITS)[number] = "KB";
  for (const candidate of BYTE_UNITS) {
    value /= 1024;
    unit = candidate;
    if (value < 1024) break;
  }
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${unit}`;
}

/** One line per asset, led by the reference you paste into a model input. */
export function describeAssetList(page: Pick<AssetList, "items">): string[] {
  if (page.items.length === 0) return ["No saved assets match."];
  return page.items.map(describeAssetLine);
}

export function describeFavoriteChange(asset: Asset): string[] {
  return [
    `${asset.favorite === true ? "Marked as a favorite" : "No longer a favorite"}: ${describeAssetLine(asset)}`,
  ];
}

export function describeSavedAsset(asset: Asset): string[] {
  return [
    `Saved: ${describeAssetLine(asset)}`,
    `Put ${asset.uri} in any media field of a model input; it works until you delete it.`,
  ];
}

/** `cost` is the reservation until the task is settled, the final charge after. */
export function describeCost(task: Pick<TaskRecord, "cost" | "settled">): string | undefined {
  if (task.cost === undefined) return undefined;
  return task.settled === true
    ? `charged USD ${task.cost}`
    : `reserved USD ${task.cost} (not settled)`;
}

/** A task record for people: the facts and its output keys, never a signed URL. */
export function describeTask(task: TaskRecord): string[] {
  const lines = [`Task: ${task.taskId}`, `Model: ${task.model}`, `State: ${task.state}`];
  const cost = describeCost(task);
  if (cost) lines.push(`Cost: ${cost}`);
  if (task.createdAt) lines.push(`Created: ${task.createdAt}`);
  if (task.completedAt) lines.push(`Completed: ${task.completedAt}`);
  if (task.sourceTaskId) lines.push(`Retry of: ${task.sourceTaskId}`);
  if (isReviewPending(task)) {
    lines.push("Being verified: the task exists. Keep this ID and keep polling; do not resubmit.");
  }
  if (task.errorCode || task.errorMessage) {
    lines.push(`Error: ${[task.errorCode, task.errorMessage].filter(Boolean).join(": ")}`);
  }
  const files = task.output === undefined ? [] : collectOutputFiles(task.output);
  for (const file of files) {
    if (file.key) lines.push(`Output: ${file.key}${file.mime ? ` (${file.mime})` : ""}`);
  }
  if (files.some((file) => file.key)) {
    lines.push(`Download: sparkray download ${task.taskId} --key <key>`);
  } else if (files.length > 0) {
    lines.push("Output: present; `--json` shows the raw record.");
  }
  lines.push(...describeTaskRetention(task));
  return lines;
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  if (Buffer.byteLength(raw, "utf8") > MAX_CLI_INPUT_BYTES) {
    throw new CliUsageError(`${label} exceeds ${MAX_CLI_INPUT_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliUsageError(`${label} is not valid JSON`, { cause: error });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliUsageError(`${label} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Strips a leading UTF-8 BOM.
 *
 * Windows PowerShell 5.1 writes one with both `Out-File -Encoding utf8` and
 * `Set-Content -Encoding UTF8`, and `readFile(..., "utf8")` leaves it in place as `\uFEFF`, so
 * `JSON.parse` calls the whole file "not valid JSON" when its contents are perfectly correct.
 * Only the leading one is removed: a U+FEFF anywhere else is content, and none of this function's
 * business.
 */
function stripUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export interface InputFlags {
  /** A JSON object, `@path` to read one from a file, or `-` for stdin. */
  input?: string | undefined;
  inputJson?: string | undefined;
  inputFile?: string | undefined;
}

export interface ReadInput {
  input: Record<string, unknown>;
  /** Stdin was consumed, so it cannot also answer a confirmation prompt. */
  fromStdin: boolean;
}

export async function readInputObject(flags: InputFlags, io: CliIo): Promise<ReadInput> {
  const given = [flags.input, flags.inputJson, flags.inputFile].filter((v) => v !== undefined);
  if (given.length > 1) {
    throw new CliUsageError("use only one of --input, --input-json or --input-file");
  }
  let inputFile = flags.inputFile;
  let inputJson = flags.inputJson;
  if (flags.input !== undefined) {
    if (flags.input === "-") inputFile = "-";
    else if (flags.input.startsWith("@")) inputFile = flags.input.slice(1);
    else inputJson = flags.input;
  }
  if (inputJson !== undefined) {
    return { input: parseJsonObject(inputJson, "--input"), fromStdin: false };
  }
  // Every model in the catalogue has required fields and an empty object is never right, so refuse
  // before any request. Anyone who really wants to send an empty object can write --input '{}'.
  if (inputFile === undefined || inputFile === "") {
    throw new CliUsageError(
      "model input is required: pass --input '<json object>', --input @file.json, or --input - to read stdin. " +
        "`sparkray models get <model>` shows the input schema; to send an empty object on purpose, write --input '{}'",
    );
  }
  const fromStdin = inputFile === "-";
  let raw: string;
  try {
    raw = fromStdin ? await io.readStdin() : await readFile(inputFile, "utf8");
  } catch (error) {
    throw new CliUsageError(
      `cannot read ${inputFile}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    input: parseJsonObject(stripUtf8Bom(raw), fromStdin ? "stdin" : inputFile),
    fromStdin,
  };
}

/**
 * Destroying content needs an answer at an interactive terminal or an explicit `--yes`. (Spending
 * money has a stricter gate of its own; see spend.ts.)
 */
export async function requireConfirmation(message: string, yes: boolean, io: CliIo): Promise<void> {
  if (yes) return;
  if (!io.stdinIsTTY) {
    throw new CliUsageError("this destructive command needs an interactive confirmation or --yes");
  }
  if (!(await io.confirm(message)))
    throw new CliSpendRefusedError("operation canceled; nothing was changed");
}

/**
 * Puts a task's content state and expiry into plain words.
 *
 * "It expired" and "you deleted it" have to be said differently: describing the second as the first
 * leaves the user believing the platform lost their work.
 */
export function describeTaskRetention(task: TaskRecord): string[] {
  const lines: string[] = [];
  const retention = task.retention;
  /* `purgedAt` is top-level on TaskRecord rather than inside `retention`: the latter describes the
     policy for keeping content, while this describes what has already happened to it. A historical
     task with no per-task retention decision omits `retention` entirely, and the purge time still
     has to be reportable then. */
  const removedOn = task.purgedAt ?? retention?.outputsExpireAt;
  if (task.contentState === "purged") {
    lines.push(
      `Content: Destroyed — you removed the outputs${removedOn ? ` on ${removedOn}` : ""}. Billing records are unaffected.`,
    );
  } else if (task.contentState === "expired") {
    lines.push(
      `Content: Expired — outputs were removed${removedOn ? ` on ${removedOn}` : ""} under your retention settings.`,
    );
  }
  if (retention?.outputsExpireAt) lines.push(`Outputs expire: ${retention.outputsExpireAt}`);
  if (retention?.promptsExpireAt) lines.push(`Prompts erased: ${retention.promptsExpireAt}`);
  if (retention?.source) lines.push(`Retention set by: ${retention.source}`);
  return lines;
}

/**
 * Reference documents the upload endpoint accepts on top of images, audio and video (up to 90 MiB),
 * for input fields such as `reference_file_url`.
 *
 * They were first listed here because the SDK's `UploadContentType` stopped at the eight media
 * types when the server began accepting documents on 2026-09-29. The SDK has listed them since
 * 0.8.0, so this union now overlaps with it; it stays so the CLI keeps naming every type it takes.
 */
export type DocumentContentType =
  | "application/pdf"
  | "application/msword"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/vnd.ms-excel"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.ms-powerpoint"
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  | "application/vnd.apple.keynote"
  | "application/vnd.apple.pages"
  | "application/vnd.apple.numbers"
  | "text/plain"
  | "text/markdown";

export type CliUploadContentType = UploadContentType | DocumentContentType;

/* Must cover the `UploadURLRequest.contentType` enum in the contract value for value. Before
   2026-09-12 the CLI listed four image types while the server and the SDK had long accepted audio
   and video - so anyone uploading an mp4 with an explicit MIME type was stopped by the CLI itself,
   with a message reading "content type must be one of: <four image types>", which looks like the
   platform not supporting video. The same thing happened again with documents, which is why the
   extension table and the accepted types now live side by side in one place. */
const UPLOAD_CONTENT_TYPES_BY_EXTENSION: Readonly<Record<string, CliUploadContentType>> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".key": "application/vnd.apple.keynote",
  ".pages": "application/vnd.apple.pages",
  ".numbers": "application/vnd.apple.numbers",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  // LoRA weights for `loras[].path`: a .safetensors file of up to 2 GiB.
  ".safetensors": "application/octet-stream",
};

export const SUPPORTED_UPLOAD_CONTENT_TYPES: readonly CliUploadContentType[] = [
  ...new Set(Object.values(UPLOAD_CONTENT_TYPES_BY_EXTENSION)),
];

/**
 * The content type for `files upload`, taken from the file extension (case-insensitive).
 *
 * The error lists the extensions this table knows, so it can never name fewer types than the CLI
 * actually accepts.
 */
export function inferUploadContentType(filePath: string): CliUploadContentType {
  const contentType = UPLOAD_CONTENT_TYPES_BY_EXTENSION[extname(filePath).toLowerCase()];
  if (!contentType) {
    const known = Object.keys(UPLOAD_CONTENT_TYPES_BY_EXTENSION)
      .map((extension) => extension.slice(1))
      .join(", ");
    throw new CliUsageError(
      `--content-type is required unless the file extension is one of: ${known}`,
    );
  }
  return contentType;
}

/** Any `type/subtype` MIME type: the upload endpoint does not restrict the list. */
export function parseUploadContentType(value: string): CliUploadContentType {
  const trimmed = value.trim();
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(trimmed)) {
    throw new TypeError(`content type must be a MIME type such as image/png (got "${value}")`);
  }
  return trimmed;
}
