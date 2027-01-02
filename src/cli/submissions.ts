import { randomUUID } from "node:crypto";
import { access, constants, lstat, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  createApiError,
  DEFAULT_API_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  SparkRayTransportError,
  type SparkRayClientOptions,
} from "@sparkray/sdk";

import { CliUsageError } from "./exit-codes.js";
import { accountRefusal } from "./recovery.js";

const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
const SECRET = /(?:sk-sr-|whsec_sr_)[\w.-]+/i;

export interface TranscribeOptions {
  model: string;
  format: "json" | "text";
  language?: string;
  prompt?: string;
  out?: string;
  idempotencyKey?: string;
}

async function recordingForm(path: string, options: TranscribeOptions): Promise<FormData> {
  if (!options.model.trim()) throw new CliUsageError("Choose a speech-to-text model with --model.");
  const unreadable = () =>
    new CliUsageError("Cannot read the recording. Check the file path and permissions.");
  const file = await stat(path).catch(() => {
    throw unreadable();
  });
  if (!file.isFile()) throw unreadable();
  const tooLarge = () =>
    new CliUsageError("Choose a recording of 25 MiB (26,214,400 bytes) or less.");
  if (file.size > MAX_RECORDING_BYTES) throw tooLarge();
  const bytes = await readFile(path).catch(() => {
    throw unreadable();
  });
  if (bytes.length > MAX_RECORDING_BYTES) throw tooLarge();
  if (!bytes.length) throw new CliUsageError("The recording is empty.");
  if (options.out !== undefined) {
    // Avoid spending on a transcript that would overwrite the source or an existing file.
    const exists = await lstat(options.out).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw new CliUsageError("Cannot check the --out path.");
    });
    if (!options.out || exists) throw new CliUsageError("Choose a new file path for --out.");
    await access(dirname(options.out), constants.W_OK).catch(() => {
      throw new CliUsageError("Choose a writable directory for --out.");
    });
  }
  const form = new FormData();
  form.set("file", new Blob([bytes]), basename(path));
  form.set("model", options.model);
  form.set("response_format", options.format);
  if (options.language !== undefined) form.set("language", options.language);
  if (options.prompt !== undefined) form.set("prompt", options.prompt);
  return form;
}

/** Keep the recovery key even when no response arrived. Never include raw server errors. */
export class SubmissionError extends Error {
  constructor(
    override readonly cause: Error,
    readonly idempotencyKey: string,
    readonly taskId?: string,
  ) {
    super(cause.message);
  }
}

function apiBase(value: string): string {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash)
    throw new CliUsageError("Use an API URL without credentials, query parameters or fragments.");
  const local =
    /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname) ||
    url.hostname.endsWith(".internal");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new CliUsageError("Use HTTPS for the API URL outside local development.");
  return url.href.replace(/\/+$/, "").replace(/\/(?:api\/)?v1$/, "");
}

function failureMessage(
  status: number,
  audio: boolean,
  refusal: ReturnType<typeof accountRefusal>,
): string {
  if (status === 404)
    return audio
      ? "Choose an available speech-to-text model."
      : "Delivery not found. Check the delivery ID and workspace.";
  if (status === 409)
    return audio
      ? "Check that the same key was used with the same recording and options."
      : "Replay conflict. Check the delivery and its destination.";
  if (status === 403 && refusal === "email") return "Verify your account's email address first.";
  if (status === 403 && refusal === "model") return "This account cannot use this model.";
  if (status === 403)
    return `Check the key's ${audio ? "run_models" : "manage_webhooks"} permission.`;
  if (status === 401) return "Check your SparkRay API key.";
  if (status === 402) return "Check your balance and spending limit.";
  if (status === 400 && audio) return "Check the recording, speech-to-text model and options.";
  return "Check the request status before trying again with the same key.";
}

// These two POST routes are outside the SDK. A transport failure may follow acceptance,
// so never apply the global retry count or follow a redirect with the recording.
export async function submitOnce(
  config: SparkRayClientOptions,
  fetch: typeof globalThis.fetch,
  request:
    | { path: string; options: TranscribeOptions }
    | { deliveryId: string; options: { idempotencyKey?: string } },
) {
  const audio = "path" in request;
  const form = audio ? await recordingForm(request.path, request.options) : undefined;
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new TypeError("SPARKRAY_API_KEY is required. Run sparkray auth login.");
  const key = request.options.idempotencyKey ?? randomUUID();
  const sensitive = (value: string) => value.includes(apiKey) || SECRET.test(value);
  if (!/^[\x21-\x7e]{1,255}$/.test(key) || sensitive(key))
    throw new CliUsageError(
      "Use a non-secret --idempotency-key of 1–255 visible ASCII characters.",
    );
  if (!audio && (!request.deliveryId.trim() || /^\.{1,2}$/.test(request.deliveryId)))
    throw new CliUsageError("Provide a delivery ID.");
  const path = audio
    ? "/v1/audio/transcriptions"
    : `/api/v1/webhooks/deliveries/${encodeURIComponent(request.deliveryId)}/replay`;
  const url = apiBase(config.apiBaseUrl ?? DEFAULT_API_BASE_URL) + path;
  const timeout = config.timeoutMs ?? (audio ? DEFAULT_UPLOAD_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (timeout < 1 || timeout > 3600000)
    throw new CliUsageError("--timeout-ms must be between 1 and 3600000.");
  let response: Response;
  let raw: string;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Idempotency-Key": key },
      ...(form ? { body: form } : {}),
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    raw = await response.text();
  } catch {
    throw new SubmissionError(
      new SparkRayTransportError(
        "Connection interrupted. Check the request status before retrying with the same key.",
      ),
      key,
    );
  }
  function safeId(name: string) {
    const id = response.headers.get(name);
    return id && /^[\w-]+$/.test(id) && !sensitive(id) ? id : undefined;
  }
  const safeTask = audio ? safeId("x-sparkray-task-id") : undefined;
  const invalid = () =>
    new SubmissionError(
      new Error("Unexpected response. Check the request status before retrying with the same key."),
      key,
      safeTask,
    );
  const plain = audio && request.options.format === "text";
  let body:
    | {
        text?: unknown;
        code?: unknown;
        error?: { code?: unknown; message?: unknown };
        data?: { id?: unknown; status?: unknown; eventType?: unknown };
      }
    | undefined;
  if (!response.ok || !plain) {
    try {
      body = JSON.parse(raw);
    } catch {
      if (response.ok) throw invalid();
    }
  }
  if (!response.ok) {
    const status = response.status;
    const pending = audio && status === 504 && body?.error?.code === "transcription_pending";
    const message = pending
      ? "Transcription is still processing (transcription_pending). Check sparkray list before retrying. Do not submit a new paid request."
      : failureMessage(status, audio, accountRefusal(body?.code, body?.error?.message));
    const code = pending
      ? "transcription_pending"
      : typeof body?.code === "number"
        ? body.code
        : undefined;
    throw new SubmissionError(
      createApiError(`HTTP ${status}: ${message}`, {
        status,
        code,
        requestId: safeId("x-sparkray-request-id"),
      }),
      key,
      safeTask,
    );
  }
  if (audio) {
    const text = plain ? raw : body?.text;
    if (typeof text !== "string" || sensitive(text)) throw invalid();
    if (plain && !response.headers.get("content-type")?.startsWith("text/plain")) throw invalid();
    if (request.options.out !== undefined) {
      try {
        await writeFile(request.options.out, text, { mode: 0o600, flag: "wx" });
      } catch {
        throw new SubmissionError(
          new Error(
            "Transcription finished but saving failed. Use the same key and a new --out path.",
          ),
          key,
          safeTask,
        );
      }
    }
    return { text, idempotencyKey: key };
  }
  function receiptField(value: unknown): string {
    if (typeof value !== "string" || !value || sensitive(value)) throw invalid();
    return value;
  }
  return {
    id: receiptField(body?.data?.id),
    status: receiptField(body?.data?.status),
    eventType: receiptField(body?.data?.eventType),
    idempotencyKey: key,
  };
}
