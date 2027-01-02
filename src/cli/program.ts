import { CLI_VERSION } from "../generated/package-version.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { Command, CommanderError, InvalidArgumentError } from "commander";

import {
  DEFAULT_SERVICE_BASE_URL,
  compareQuotes,
  quoteBatch,
  evaluateQuote,
  searchDocumentation,
  SparkRayApiError,
  SparkRayBudgetExceededError,
  SparkRayClient,
  SparkRayPermissionError,
  SparkRayPriceChangedError,
  SparkRayQuoteUnusableError,
  SparkRaySpendDeclinedError,
  SparkRayStreamError,
  SparkRayTaskFailedError,
  SparkRayWaitTimeoutError,
  SparkRayWebhookVerificationError,
  verifyWebhook,
  type AssetKind,
  type AssetSort,
  type AssetSource,
  type CreateAssetInput,
  type CreatedTask,
  type EnhancePromptInput,
  type ListAssetsOptions,
  type ListTasksOptions,
  type QuoteCheck,
  type SparkRayClientOptions,
  type TaskRecord,
  type TaskState,
  type UsageOptions,
} from "@sparkray/sdk";
import { CliBatchError, executeBatch, manifest, type BatchRowReport } from "./batch.js";
import { hiddenKey, loadLocal, saveLocal } from "./local.js";
import { CliSpendRefusedError, CliUsageError, EXIT, exitCodeFor } from "./exit-codes.js";
import {
  defaultCliIo,
  describeAssetList,
  describeCost,
  describeFavoriteChange,
  describeNextStep,
  describeSavedAsset,
  describeServiceStatus,
  describeTask,
  formatBytes,
  inferUploadContentType,
  isMissingApiKeyError,
  outputValue,
  parseUploadContentType,
  readInputObject,
  requireConfirmation,
  type CliIo,
  type InputFlags,
} from "./io.js";
import { accountRefusal, recoveryOf, withRewriteKey } from "./recovery.js";
import {
  confirmSpend,
  describeQuote,
  parseMaxCost,
  resolveSpendPolicy,
  type SpendFlags,
} from "./spend.js";
import { SubmissionError, submitOnce, type TranscribeOptions } from "./submissions.js";

interface GlobalOptions {
  json?: boolean;
  apiBaseUrl?: string;
  serviceBaseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

interface WaitFlags {
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
}

interface PaidCommandOptions extends SpendFlags, WaitFlags {
  idempotencyKey?: string;
  wait?: boolean;
}

interface RunCommandOptions extends PaidCommandOptions, InputFlags {
  download?: string;
  webhookUrl?: string;
}

interface SaveAssetCommandOptions {
  task?: string;
  key?: string;
  file?: string;
  fileId?: string;
  name?: string;
  contentType?: string;
  idempotencyKey?: string;
}

const ASSET_KINDS: readonly AssetKind[] = ["image", "video", "audio"];
const ASSET_SOURCES: readonly AssetSource[] = ["upload", "task_output"];
const ASSET_SORTS: readonly AssetSort[] = ["recent", "oldest", "name", "size"];
const TASK_STATES: readonly TaskState[] = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "expired",
  "canceled",
];

interface CliErrorDetails {
  error: string;
  type: string;
  exitCode: number;
  status?: number;
  code?: number | string;
  reason?: string;
  requestId?: string;
  retryAfterSeconds?: number;
  /** The task exists on the server; only the local step after acceptance failed. */
  taskId?: string;
  /** The idempotency key that went with that acceptance: only replaying it returns the same task. */
  idempotencyKey?: string;
  /** Whether this failed create may still have made a task; absent when that is not known. */
  outcomeUnknown?: boolean;
  /** A recovery command that can be pasted straight back into the terminal. */
  recover?: string;
  state?: string;
  errorCode?: string;
  errorMessage?: string;
  settled?: boolean;
  cost?: string;
  worstCaseUsd?: string;
  maxCostUsd?: string;
  partialText?: string;
  /** `batch run`: where every row stands, and the file to resume from. */
  summary?: string;
  stateFile?: string;
  rows?: Array<Omit<BatchRowReport, "error"> & { error?: CliErrorDetails }>;
}

/**
 * "The task was accepted, but something went wrong while waiting for it to finish."
 *
 * Its own type so the acceptance details reach the outermost error serialisation: both the
 * human-readable mode and `--json` need the taskId, and the exit code comes from the cause.
 */
class TaskAcceptedButWaitFailedError extends Error {
  constructor(
    readonly taskId: string,
    readonly idempotencyKey: string | undefined,
    override readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "waiting for the task failed");
    this.name = "TaskAcceptedButWaitFailedError";
  }
}

export interface CliDependencies {
  io?: CliIo;
  createClient?: (options: SparkRayClientOptions) => SparkRayClient;
  /** Used for downloads and direct API requests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

function integer(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError("must be a non-negative integer");
  }
  return parsed;
}

function oneOf<T extends string>(allowed: readonly T[]): (value: string) => T {
  return (value) => {
    if (!(allowed as readonly string[]).includes(value)) {
      throw new InvalidArgumentError(`must be one of: ${allowed.join(", ")}`);
    }
    return value as T;
  };
}

function commaList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function taskStates(value: string): TaskState[] {
  const states = commaList(value);
  const check = oneOf(TASK_STATES);
  return states.map(check);
}

function uploadContentType(value: string): string {
  try {
    return parseUploadContentType(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : "invalid content type");
  }
}

/** Exactly one source per save; naming two would make the request ambiguous. */
function saveSource(options: SaveAssetCommandOptions): "task" | "file" | "fileId" {
  const given = (
    [
      ["task", options.task],
      ["file", options.file],
      ["fileId", options.fileId],
    ] as const
  ).filter(([, value]) => value !== undefined);
  if (given.length !== 1) {
    throw new CliUsageError(
      "choose exactly one source: --task <task-id> [--key <key>], --file <path> or --file-id <id>",
    );
  }
  const source = given[0]![0];
  if (source !== "task" && options.key !== undefined) {
    throw new CliUsageError("--key picks a task output, so it only goes with --task");
  }
  if (source !== "file" && options.contentType !== undefined) {
    throw new CliUsageError("--content-type only goes with --file");
  }
  return source;
}

export const DEFAULT_CONFIG_DIR = join(homedir(), ".sparkray");

function readStoredConfig(env: NodeJS.ProcessEnv = process.env): {
  apiKey?: string;
  apiBaseUrl?: string;
  serviceBaseUrl?: string;
} {
  try {
    const dir = env.SPARKRAY_CONFIG_DIR?.trim() || DEFAULT_CONFIG_DIR;
    const raw = readFileSync(join(dir, "config.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...(typeof parsed.apiKey === "string" && parsed.apiKey.trim()
        ? { apiKey: parsed.apiKey.trim() }
        : {}),
      ...(typeof parsed.apiBaseUrl === "string" && parsed.apiBaseUrl.trim()
        ? { apiBaseUrl: parsed.apiBaseUrl.trim() }
        : {}),
      ...(typeof parsed.serviceBaseUrl === "string" && parsed.serviceBaseUrl.trim()
        ? { serviceBaseUrl: parsed.serviceBaseUrl.trim() }
        : {}),
    };
  } catch {
    return {};
  }
}

function clientOptions(program: Command, env: NodeJS.ProcessEnv): SparkRayClientOptions {
  const options = program.opts<GlobalOptions>();
  const stored = readStoredConfig(env);
  const apiBaseUrl = options.apiBaseUrl ?? env.SPARKRAY_API_BASE_URL ?? stored.apiBaseUrl;
  const serviceBaseUrl =
    options.serviceBaseUrl ?? env.SPARKRAY_SERVICE_BASE_URL ?? stored.serviceBaseUrl;
  const apiKey = env.SPARKRAY_API_KEY ?? stored.apiKey;
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
    ...(serviceBaseUrl === undefined ? {} : { serviceBaseUrl }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
  };
}

function isJson(program: Command): boolean {
  return Boolean(program.opts<GlobalOptions>().json);
}

/** Validated before anything is quoted or created, so a typo cannot fail after the spend. */
function taskWaitOptions(options: WaitFlags): {
  intervalMs?: number;
  timeoutMs?: number;
} {
  const { pollIntervalMs, waitTimeoutMs } = options;
  if (pollIntervalMs !== undefined && (pollIntervalMs < 100 || pollIntervalMs > 60_000)) {
    throw new CliUsageError("--poll-interval-ms must be between 100 and 60000");
  }
  if (waitTimeoutMs !== undefined && (waitTimeoutMs < 1 || waitTimeoutMs > 86_400_000)) {
    throw new CliUsageError("--wait-timeout-ms must be between 1 and 86400000");
  }
  return {
    ...(pollIntervalMs === undefined ? {} : { intervalMs: pollIntervalMs }),
    ...(waitTimeoutMs === undefined ? {} : { timeoutMs: waitTimeoutMs }),
  };
}

/** Older SDK releases word an account-level 403 as a missing key permission. Show the reply itself. */
function apiErrorMessage(error: SparkRayApiError): string {
  if (error.status !== 403 || !accountRefusal(error.code, error.message)) return error.message;
  return /^this key lacks the \w+ permission \((.*)\)$/s.exec(error.message)?.[1] ?? error.message;
}

/** The quote check without its bigint fields, which JSON cannot carry. */
function checkJson(check: QuoteCheck): Record<string, string> {
  return {
    amountUsd: check.amountUsd,
    worstCaseUsd: check.worstCaseUsd,
    ...(check.maxCostUsd === undefined ? {} : { maxCostUsd: check.maxCostUsd }),
  };
}

function describeError(error: unknown): CliErrorDetails {
  const details = describeKnownError(error);
  const { taskId, idempotencyKey, outcomeUnknown } = recoveryOf(error);
  return {
    ...details,
    ...(taskId === undefined || details.taskId !== undefined
      ? {}
      : { taskId, recover: `sparkray wait ${taskId}` }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(outcomeUnknown === undefined ? {} : { outcomeUnknown }),
  };
}

function describeKnownError(error: unknown): CliErrorDetails {
  if (error instanceof CliBatchError) {
    return {
      ...describeError(error.cause),
      summary: error.message,
      stateFile: error.stateFile,
      worstCaseUsd: error.worstCaseUsd,
      rows: error.rows.map(({ error: reason, ...row }) => ({
        ...row,
        ...(reason === undefined ? {} : { error: describeError(reason) }),
      })),
    };
  }
  if (error instanceof SubmissionError) {
    return {
      ...describeError(error.cause),
      idempotencyKey: error.idempotencyKey,
      ...(error.taskId ? { taskId: error.taskId, recover: `sparkray wait ${error.taskId}` } : {}),
    };
  }
  const exitCode = exitCodeFor(
    error instanceof TaskAcceptedButWaitFailedError ? error.cause : error,
  );
  if (isMissingApiKeyError(error)) {
    return { error: error.message, type: "MissingApiKeyError", exitCode };
  }
  if (error instanceof TaskAcceptedButWaitFailedError) {
    return {
      ...describeError(error.cause),
      taskId: error.taskId,
      ...(error.idempotencyKey === undefined ? {} : { idempotencyKey: error.idempotencyKey }),
      recover: `sparkray wait ${error.taskId}`,
    };
  }
  if (error instanceof SparkRayApiError) {
    return {
      error: apiErrorMessage(error),
      type: error.name,
      exitCode,
      status: error.status,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
    };
  }
  if (error instanceof SparkRayWaitTimeoutError) {
    return {
      error: error.message,
      type: error.name,
      exitCode,
      taskId: error.taskId,
      recover: `sparkray wait ${error.taskId}`,
    };
  }
  if (error instanceof SparkRayTaskFailedError) {
    return {
      error: error.message,
      type: error.name,
      exitCode,
      taskId: error.taskId,
      state: error.state,
      ...(error.errorCode === undefined ? {} : { errorCode: error.errorCode }),
      ...(error.errorMessage === undefined ? {} : { errorMessage: error.errorMessage }),
      ...(error.settled === undefined ? {} : { settled: error.settled }),
      ...(error.cost === undefined ? {} : { cost: error.cost }),
    };
  }
  if (error instanceof SparkRayQuoteUnusableError) {
    return {
      error: error.message,
      type: error.name,
      exitCode,
      reason: error.reason,
    };
  }
  if (error instanceof SparkRayBudgetExceededError) {
    return {
      error: error.message,
      type: error.name,
      exitCode,
      worstCaseUsd: error.worstCaseUsd,
      maxCostUsd: error.maxCostUsd,
    };
  }
  if (error instanceof SparkRayStreamError) {
    return {
      error: error.message,
      type: error.name,
      exitCode,
      ...(error.taskId === undefined ? {} : { taskId: error.taskId }),
      partialText: error.partialText,
    };
  }
  if (error instanceof SparkRayWebhookVerificationError) {
    return {
      error: error.message,
      type: error.name,
      exitCode,
      reason: error.reason,
    };
  }
  if (error instanceof CommanderError)
    return { error: error.message, type: "UsageError", exitCode };
  if (error instanceof Error) return { error: error.message, type: error.name, exitCode };
  return { error: "unknown error", type: "Error", exitCode };
}

export function createCli(dependencies: CliDependencies = {}): Command {
  const io = dependencies.io ?? defaultCliIo();
  const createClient = dependencies.createClient ?? ((options) => new SparkRayClient(options));
  const fetchImplementation = dependencies.fetch ?? ((input, init) => fetch(input, init));
  const program = new Command();
  // exitOverride has to be set before any subcommand is created: commander copies inherited
  // settings inside .command(), so a later call would leave `run --help` calling process.exit.
  program.exitOverride();
  program
    .name("sparkray")
    .description("Official CLI for the SparkRay public API")
    .version(CLI_VERSION)
    .option("--json", "emit machine-readable JSON on stdout")
    .option("--api-base-url <url>", "override SPARKRAY_API_BASE_URL")
    .option("--service-base-url <url>", "override SPARKRAY_SERVICE_BASE_URL")
    .option("--timeout-ms <milliseconds>", "per-request timeout", integer)
    .option("--max-retries <count>", "automatic retries for safe requests (0-5)", integer)
    .showSuggestionAfterError()
    .configureOutput({
      writeOut: (text) => io.stdout(text),
      writeErr: (text) => io.stderr(text),
    });

  const client = () => createClient(clientOptions(program, io.env));
  const json = () => isJson(program);

  /** Prints the task identity to stderr the moment it exists, so an interrupted wait can resume. */
  function announceAccepted(created: CreatedTask): void {
    io.stderr(
      `Task: ${created.taskId}\n` +
        `Idempotency-Key: ${created.idempotencyKey}\n` +
        (created.pendingVerification
          ? "Being verified: the task exists. Keep this ID and keep polling; do not resubmit.\n"
          : "") +
        `Resume: sparkray wait ${created.taskId}\n`,
    );
  }

  async function waitAfterAccepted(
    sdk: SparkRayClient,
    created: CreatedTask,
    wait: { intervalMs?: number; timeoutMs?: number },
  ): Promise<TaskRecord> {
    let lastState: string = created.state;
    try {
      return await sdk.waitForTask(created.taskId, {
        ...wait,
        throwOnFailure: true,
        onUpdate: (task) => {
          if (!json() && task.state !== lastState) io.stderr(`State: ${task.state}\n`);
          lastState = task.state;
        },
      });
    } catch (error) {
      throw new TaskAcceptedButWaitFailedError(created.taskId, created.idempotencyKey, error);
    }
  }

  function printTask(task: TaskRecord): void {
    if (json()) outputValue(task, true, io);
    else for (const line of describeTask(task)) io.stdout(`${line}\n`);
  }

  /**
   * Quote → check → confirm for a paid call the SDK has no guarded helper for (retry, chat).
   * Uses the SDK's `evaluateQuote`, so an unusable quote or a worst case above the ceiling throws
   * the SDK's own errors; a decline throws `SparkRaySpendDeclinedError`.
   */
  async function guardSpend(
    sdk: SparkRayClient,
    payload: { model: string; input: Record<string, unknown> },
    policy: ReturnType<typeof resolveSpendPolicy>,
    action: string,
  ): Promise<QuoteCheck> {
    const quote = await sdk.quoteTask(payload);
    const check = evaluateQuote(quote, { maxCostUsd: policy.maxCostUsd });
    const approved = await confirmSpend(policy, io, action)({ quote, check });
    if (approved !== true) throw new SparkRaySpendDeclinedError(quote);
    return check;
  }

  const auth = program.command("auth").description("manage the local API key");
  const configPath = join(io.env.SPARKRAY_CONFIG_DIR?.trim() || DEFAULT_CONFIG_DIR, "config.json");
  async function verifyKey(apiKey: string) {
    if (!apiKey || /\s/.test(apiKey)) throw new CliUsageError("Provide one non-empty API key.");
    try {
      const sdk = createClient({
        ...clientOptions(program, io.env), apiKey,
        fetch: async (input, init) => {
          const route = new URL(input instanceof Request ? input.url : input);
          const balance = new URL("/api/v1/balance", route);
          const response = await fetchImplementation(balance, { ...init, redirect: "error" });
          // Older API deployments expose only the SDK's documented balance route.
          if (response.status !== 404) return response;
          await response.body?.cancel();
          return fetchImplementation(route, { ...init, redirect: "error" });
        },
      });
      const balance = await sdk.getBalance();
      if (typeof balance.available !== "string" && typeof balance.balance !== "string")
        throw new Error();
    } catch {
      // Never forward an authentication response that might echo credentials.
      io.stderr(json() ? JSON.stringify({ error: "Could not verify the key or read the balance.", exitCode: EXIT.AUTH }) + "\n" : "Could not verify the key or read the balance. Check the key and its read_balance permission.\n");
      throw new CliReportedFailure(EXIT.AUTH);
    }
  }
  auth.command("login").description("verify a key and save it privately")
    .option("--api-key-stdin", "read one API key from standard input")
    .action(async (options: { apiKeyStdin?: boolean }) => {
      if (!options.apiKeyStdin && !io.stdinIsTTY) throw new CliUsageError("Use --api-key-stdin when piping a key.");
      const key = (await (options.apiKeyStdin ? io.readStdin() : hiddenKey())).trim();
      const config = loadLocal(configPath) ?? {};
      await verifyKey(key);
      saveLocal(configPath, { ...config, apiKey: key });
      outputValue(json() ? { saved: true } : "Verified and saved the API key.", json(), io);
    });
  auth.command("status").description("verify the active key without displaying it")
    .action(async () => {
      const key = clientOptions(program, io.env).apiKey;
      if (!key) throw new TypeError("SPARKRAY_API_KEY is required. Run sparkray auth login.");
      await verifyKey(key);
      const source = io.env.SPARKRAY_API_KEY ? "environment" : "config";
      outputValue(json() ? { authenticated: true, source } : `Authenticated via ${source}.`, json(), io);
    });
  auth.command("logout").description("remove the saved key, leaving the environment unchanged")
    .action(() => {
      const config = loadLocal(configPath);
      if (config && "apiKey" in config) {
        delete config.apiKey;
        saveLocal(configPath, config);
      }
      outputValue(json() ? { saved: false, environmentKey: Boolean(io.env.SPARKRAY_API_KEY) } :
        "No key saved." + (io.env.SPARKRAY_API_KEY ? " SPARKRAY_API_KEY is still active." : ""), json(), io);
    });

  program
    .command("status")
    .description("check whether the public API is reachable; no API key needed")
    .action(async () => {
      const options = clientOptions(program, io.env);
      const startedAt = Date.now();
      const status = await createClient(options).getStatus();
      const elapsedMs = Date.now() - startedAt;
      if (json()) {
        outputValue(status, true, io);
        return;
      }
      const serviceBaseUrl =
        options.serviceBaseUrl ?? io.env.SPARKRAY_SERVICE_BASE_URL ?? DEFAULT_SERVICE_BASE_URL;
      io.stdout(`${describeServiceStatus(status, serviceBaseUrl, elapsedMs)}\n`);
    });

  program
    .command("doctor")
    .description(
      "free, read-only check of connectivity, the API key and its read permissions; never spends",
    )
    .action(async () => {
      const sdk = client();
      const checks: { check: string; ok: boolean; detail: string }[] = [];
      const record = (check: string, ok: boolean, detail: string) => {
        checks.push({ check, ok, detail });
        if (!json()) io.stdout(`${ok ? "ok  " : "FAIL"}  ${check}: ${detail}\n`);
      };
      const key = io.env.SPARKRAY_API_KEY ?? clientOptions(program, io.env).apiKey;
      if (!key) {
        record("api key", false, "SPARKRAY_API_KEY is not set");
      } else {
        record(
          "api key",
          key.startsWith("sk-sr-"),
          key.startsWith("sk-sr-") ? "set (sk-sr-…)" : 'set, but it does not start with "sk-sr-"',
        );
      }
      let reachable = false;
      let authenticated = false;
      if (key) {
        try {
          const ids = await sdk.listModelIds();
          reachable = true;
          authenticated = true;
          record("connectivity", true, `GET /v1/models answered with ${ids.data.length} model IDs`);
        } catch (error) {
          const details = describeError(error);
          reachable = error instanceof SparkRayApiError;
          record(
            "connectivity",
            false,
            `${details.error}${details.requestId ? ` (request ${details.requestId})` : ""}`,
          );
        }
      }
      if (authenticated) {
        const probes: [string, string, () => Promise<unknown>][] = [
          ["read_balance", "GET /api/v1/chat/credit", () => sdk.getBalance()],
          ["read_usage", "GET /api/v1/usage", () => sdk.getUsage()],
          ["read_tasks", "GET /v1/tasks", () => sdk.listTasks({ limit: 1 })],
        ];
        for (const [capability, route, probe] of probes) {
          try {
            await probe();
            record(`permission ${capability}`, true, `${route} allowed`);
          } catch (error) {
            const missing = error instanceof SparkRayPermissionError;
            record(
              `permission ${capability}`,
              false,
              missing ? "this key lacks it (403)" : describeError(error).error,
            );
          }
        }
        if (!json()) {
          io.stdout(
            "note  permission run_models is not probed (that would need a paid-capable call); `sparkray quote` checks it for free.\n",
          );
        }
      }
      if (json()) outputValue({ ok: checks.every((item) => item.ok), checks }, true, io);
      if (!authenticated) throw new CliReportedFailure(reachable || !key ? EXIT.AUTH : EXIT.NETWORK);
    });

  const docs = program.command("docs").description("discover first-party SparkRay documentation");
  docs
    .command("search")
    .argument("[query]", "words to match", "")
    .option("--limit <count>", "maximum results (1-25)", integer, 10)
    .description("search the bundled first-party documentation index")
    .action((query: string, options: { limit: number }) => {
      const results = searchDocumentation(query, options.limit);
      if (results.length === 0 && !json()) {
        io.stdout(
          `No documentation matched "${query}". Try fewer or different words, or run \`sparkray docs search\` without words to browse pages.\n`,
        );
        return;
      }
      outputValue(results, json(), io);
    });

  const models = program.command("models").description("inspect the model catalog (free)");
  models
    .command("list")
    .option("--modality <type>", "image, video, audio, or text")
    .option("--provider <name>")
    .option("--task <task>")
    .option("--search <text>")
    .option("--include-schema", "include each model input schema")
    .option("--include-examples", "include validated examples")
    .description("list models with their catalog prices")
    .action(
      async (options: {
        modality?: string;
        provider?: string;
        task?: string;
        search?: string;
        includeSchema?: boolean;
        includeExamples?: boolean;
      }) => {
        outputValue(await client().listModels(options), json(), io);
      },
    );
  models
    .command("get")
    .argument("<model>", "exact model ID; slashes are supported")
    .description("get one model with its input schema and pricing detail")
    .action(async (model: string) => {
      outputValue(await client().getModel(model), json(), io);
    });

  const inputOptions = (command: Command) =>
    command
      .option(
        "-i, --input <json|@file|->",
        "model input: a JSON object, @path to a JSON file, or - for stdin",
      )
      .option("--input-json <json>", "model input JSON object (same as --input '<json>')")
      .option("--input-file <path>", "model input JSON file; - for stdin (same as --input @path)");

  const paidOptions = (command: Command) =>
    command
      .option(
        "--max-cost <usd>",
        "refuse when the quoted worst case is above this USD amount; required without a terminal",
      )
      .option("--yes", "with --max-cost, skip the interactive confirmation")
      .option("--idempotency-key <key>", "replay key for this create; generated when omitted")
      .option("--no-wait", "return right after the task is created")
      .option("--poll-interval-ms <milliseconds>", "fixed poll interval (100-60000)", integer)
      .option(
        "--wait-timeout-ms <milliseconds>",
        "local wait limit; the task keeps running after it",
        integer,
      );

  inputOptions(program.command("compare").argument("<models...>").description("compare free USD quotes"))
    .action(async (models: string[], options: InputFlags) => {
      if (models.length < 2) throw new CliUsageError("Provide at least two model IDs.");
      const { input } = await readInputObject(options, io);
      const rows = await compareQuotes(client(), models, input);
      if (json()) return outputValue(rows, true, io);
      const width = Math.max(5, ...models.map(model => model.length));
      io.stdout(`${"Model".padEnd(width)}  USD           Unit\n`);
      for (const row of rows)
        io.stdout(`${row.model.padEnd(width)}  ${(row.usdAmount ?? "—").padEnd(12)}  ${row.unit ?? row.error}\n`);
    });

  const batch = program.command("batch").description("quote and run local JSONL or CSV manifests");
  batch.command("quote").argument("<manifest>").description("quote every row without creating tasks")
    .action(async (path: string) => {
      const plan = await quoteBatch(client(), await manifest(path));
      if (json()) return outputValue(plan, true, io);
      for (const row of plan.items) io.stdout(`${row.model}  USD ${row.amountUsd}  up to ${row.worstCaseUsd}\n`);
      io.stdout(`Total USD ${plan.totalUsd}, worst case USD ${plan.worstCaseUsd}\n`);
    });
  batch.command("run").argument("<manifest>").description("paid, guarded batch with automatic resume")
    .requiredOption("--max-total-cost <usd>", "maximum combined worst case in USD")
    .option("--concurrency <count>", "parallel tasks (1–64)", integer, 4)
    .option("--state-file <path>", "checkpoint path (default: beside manifest)")
    .option("--download <dir>", "save all available output files")
    .option("--retry-failed", "run failed, expired and canceled rows again as new paid tasks")
    .action(async (path: string, options: Parameters<typeof executeBatch>[2]) => {
      if (options.concurrency < 1 || options.concurrency > 64) throw new CliUsageError("Concurrency must be 1–64.");
      parseMaxCost(options.maxTotalCost);
      const printRow = (row: { taskId?: string; state?: string; downloads?: string[] | undefined }) =>
        io.stdout(`${row.taskId}  ${row.state}  ${row.downloads?.join(" ") ?? ""}\n`);
      const result = await executeBatch(client(), path, options, fetchImplementation).catch((error) => {
        if (error instanceof CliBatchError && !json())
          error.rows.filter((row) => row.status === "succeeded").forEach(printRow);
        throw error;
      });
      if (json()) return outputValue(result, true, io);
      result.tasks.forEach(printRow);
      io.stdout(`Worst case USD ${result.worstCaseUsd}. State saved to ${result.stateFile}\n`);
    });

  inputOptions(
    program
      .command("quote")
      .argument("<model>", "exact model ID")
      .option("--max-cost <usd>", "also check the worst case against this USD amount")
      .description(
        "free, read-only price estimate for this exact input; creates and reserves nothing",
      ),
  ).action(async (model: string, options: InputFlags & { maxCost?: string }) => {
    const maxCostUsd = parseMaxCost(options.maxCost);
    const { input } = await readInputObject(options, io);
    const quote = await client().quoteTask({ model, input });
    const check = evaluateQuote(quote, { maxCostUsd });
    if (json()) {
      outputValue({ quote, check: checkJson(check) }, true, io);
      return;
    }
    for (const line of describeQuote(quote, check)) io.stdout(`${line}\n`);
    if (quote.unit !== undefined && quote.quantity === undefined)
      io.stdout(`Unit: ${quote.unit}\n`);
  });

  paidOptions(
    inputOptions(
      program
        .command("run")
        .argument("<model>", "exact model ID")
        .option("--download <dir>", "save all available output files after success")
        .option("--webhook-url <url>", "public HTTPS URL notified when the task finishes")
        .description(
          "paid: quote, confirm, create a task, and wait for it. Without a terminal, --max-cost is required",
        ),
    ),
  ).action(async (model: string, options: RunCommandOptions) => {
    if (options.download && options.wait === false) throw new CliUsageError("--download requires waiting. Remove --no-wait.");
    const wait = taskWaitOptions(options);
    const { input, fromStdin } = await readInputObject(options, io);
    const policy = resolveSpendPolicy(options, io.stdinIsTTY && !fromStdin);
    const sdk = client();
    const { task: created, check } = await sdk.createGuardedTask(
      {
        model,
        input,
        ...(options.webhookUrl === undefined ? {} : { webhookUrl: options.webhookUrl }),
      },
      {
        ...(policy.maxCostUsd === undefined ? {} : { maxCostUsd: policy.maxCostUsd }),
        confirm: confirmSpend(policy, io, `Create a paid ${model} task`),
        ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      },
    );
    announceAccepted(created);
    if (options.wait === false) {
      outputValue(json() ? { accepted: created, quote: checkJson(check) } : created, json(), io);
      return;
    }
    const task = await waitAfterAccepted(sdk, created, wait);
    if (!options.download) return printTask(task);
    try {
      const downloads = await sdk.downloadOutputs(task, options.download, fetchImplementation);
      if (json()) return outputValue({ ...task, downloads }, true, io);
      printTask(task);
      for (const path of downloads) io.stdout(`Saved ${path}\n`);
    } catch (error) {
      throw new TaskAcceptedButWaitFailedError(task.taskId, created.idempotencyKey, error);
    }
  });

  program
    .command("get")
    .argument("<task-id>")
    .description("get a task created with this API key (free)")
    .action(async (taskId: string) => {
      printTask(await client().getTask(taskId));
    });

  program
    .command("wait")
    .argument("<task-id>")
    .option("--poll-interval-ms <milliseconds>", "fixed poll interval (100-60000)", integer)
    .option("--wait-timeout-ms <milliseconds>", "local wait limit", integer)
    .description("poll until a task finishes; waiting never creates or cancels anything")
    .action(async (taskId: string, options: WaitFlags) => {
      const task = await client().waitForTask(taskId, {
        ...taskWaitOptions(options),
        throwOnFailure: true,
      });
      printTask(task);
    });

  program
    .command("list")
    .option("--limit <count>", "page size (1-100, default 50)", integer)
    .option("--cursor <cursor>", "next cursor from the previous page")
    .option("--all", "follow every page")
    .option("--state <states>", `comma-separated: ${TASK_STATES.join(", ")}`, taskStates)
    .option("--model <models>", "comma-separated exact model IDs", commaList)
    .option("--from <time>", "inclusive, RFC 3339 or YYYY-MM-DD (UTC)")
    .option("--to <time>", "exclusive, RFC 3339 or YYYY-MM-DD (UTC)")
    .description("list tasks created with this API key, newest first (free)")
    .action(
      async (options: {
        limit?: number;
        cursor?: string;
        all?: boolean;
        state?: TaskState[];
        model?: string[];
        from?: string;
        to?: string;
      }) => {
        const filters: ListTasksOptions = {
          ...(options.limit === undefined ? {} : { limit: options.limit }),
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
          ...(options.state === undefined ? {} : { state: options.state }),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.from === undefined ? {} : { from: options.from }),
          ...(options.to === undefined ? {} : { to: options.to }),
        };
        const sdk = client();
        let page: {
          items: TaskRecord[];
          hasMore?: boolean;
          nextCursor?: string | undefined;
        };
        if (options.all) {
          const items: TaskRecord[] = [];
          for await (const task of sdk.listAllTasks(filters)) items.push(task);
          page = { items };
        } else {
          page = await sdk.listTasks(filters);
        }
        if (json()) {
          outputValue(page, true, io);
          return;
        }
        if (page.items.length === 0) io.stdout("No tasks match.\n");
        for (const task of page.items) {
          const cost = describeCost(task);
          io.stdout(
            `${task.taskId}  ${task.state}  ${task.model}${cost ? `  ${cost}` : ""}${task.createdAt ? `  ${task.createdAt}` : ""}\n`,
          );
        }
        if (page.hasMore && page.nextCursor) {
          io.stdout(
            `More: sparkray list --cursor ${page.nextCursor} (same filters), or add --all\n`,
          );
        }
      },
    );

  paidOptions(
    program
      .command("retry")
      .argument("<task-id>", "a failed or expired task of yours whose request is still retained")
      .description(
        "paid: quote the retained request again, confirm, and create a NEW task from it",
      ),
  ).action(async (taskId: string, options: PaidCommandOptions) => {
    const wait = taskWaitOptions(options);
    const policy = resolveSpendPolicy(options, io.stdinIsTTY);
    const sdk = client();
    const source = await sdk.getTask(taskId);
    if (source.input === undefined) {
      throw new CliSpendRefusedError(
        `cannot price a retry of ${taskId}: its input is no longer retained, so there is nothing to quote. Nothing was created.`,
      );
    }
    const check = await guardSpend(
      sdk,
      { model: source.model, input: source.input },
      policy,
      `Retry ${taskId} as a new paid task`,
    );
    const created = await sdk.retryTask(taskId, {
      expectedCost: check.amountUsd,
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
    });
    announceAccepted(created);
    if (options.wait === false) {
      outputValue(json() ? { accepted: created, quote: checkJson(check) } : created, json(), io);
      return;
    }
    printTask(await waitAfterAccepted(sdk, created, wait));
  });

  program
    .command("purge")
    .argument("<task-id>", "a finished task of yours")
    .option("--yes", "confirm without a prompt")
    .description(
      "permanently delete a finished task's inputs and outputs; billing records stay. This is not cancel: a running task cannot be stopped",
    )
    .action(async (taskId: string, options: { yes?: boolean }) => {
      await requireConfirmation(
        `Permanently delete the inputs and outputs of task ${taskId}? This cannot be undone. It does not cancel anything: only a finished task can be purged. Billing records are kept.`,
        Boolean(options.yes),
        io,
      );
      const result = await client().purgeTask(taskId);
      outputValue(result, json(), io);
      // The follow-up names the same scope as the confirmation; `--json` gets the record only.
      if (!json()) {
        io.stdout(
          `Purged: the inputs and outputs of task ${taskId} are permanently deleted. Billing records are kept.\n`,
        );
      }
    });

  program
    .command("balance")
    .description("show the available and held USD balance (free)")
    .action(async () => {
      const balance = await client().getBalance();
      if (json()) outputValue(balance, true, io);
      else io.stdout(`Available: USD ${balance.available}\nHeld: USD ${balance.held}\n`);
    });

  program
    .command("usage")
    .description(
      "show USD usage; dates are UTC and both ends are inclusive (default: last 30 days)",
    )
    .option("--from <date>", "first day, YYYY-MM-DD")
    .option("--to <date>", "last day, YYYY-MM-DD")
    .option("--model <model>", "one model ID")
    .option("--state <state>", "one task state")
    .option("--origin <origin>", "one request origin")
    .action(async (options: UsageOptions) => {
      outputValue(await client().getUsage(options), json(), io);
    });

  program.command("files").description("import remote files")
    .command("import")
    .argument("<url>", "direct public HTTP(S) file URL")
    .description("import a file for temporary use in model input")
    .action(async (url: string) => {
      const file = await client().importFile({ url });
      if (json()) outputValue(file, true, io);
      else io.stdout(`${file.uri}\n`);
    });

  program.command("prompt").description("work with prompts")
    .command("enhance")
    .argument("<prompt>")
    .description("paid: rewrite a prompt without submitting a generation task")
    .option("--task-type <task>", "target task, such as text-to-image")
    .option("--model <id>", "target model")
    .option("--approach <approach>", "rewrite approach", oneOf(["balanced", "expand", "tighten", "polish", "structure"]))
    .option("--look <look>", "visual style", oneOf(["cinematic", "photoreal", "anime", "illustration", "3d-render", "product-shot"]))
    .option("--idempotency-key <key>", "reuse only for an unchanged request")
    .option("--max-cost <usd>", "maximum reservation in USD, required without a terminal")
    .option("--yes", "with --max-cost, skip the interactive confirmation")
    .action(async (prompt: string, options: Omit<EnhancePromptInput, "prompt"> & SpendFlags & { idempotencyKey?: string }) => {
      const { yes, maxCost, idempotencyKey = randomUUID(), ...input } = options;
      const policy = resolveSpendPolicy(options, io.stdinIsTTY);
      const sdk = client();
      const offer = await sdk.getPromptEnhanceOffer();
      const quote = { amountUsd: offer.available === true ? offer.maxCostUsd : undefined };
      const check = evaluateQuote(quote, { maxCostUsd: policy.maxCostUsd });
      if (policy.prompt && !(await io.confirm(`Enhance this prompt? Up to USD ${check.amountUsd} will be reserved.`)))
        throw new CliSpendRefusedError("Prompt enhancement canceled.");
      const result = await sdk.enhancePrompt({ ...input, prompt }, { idempotencyKey }).catch((error) => {
        throw withRewriteKey(error, idempotencyKey);
      });
      if (json()) outputValue(result, true, io);
      else {
        io.stdout(`${result.prompt}\n`);
        io.stderr(`${result.settled ? "Charged" : "Reserved"} USD ${result.costUsd}\n`);
      }
    });

  program
    .command("upload")
    .argument("<path>", "local file to upload")
    .option(
      "--content-type <type>",
      "MIME type; inferred from the extension when omitted",
      uploadContentType,
    )
    .description("upload a file and print its sparkray://f/ URI for use in model input (temporary)")
    .action(async (filePath: string, options: { contentType?: string }) => {
      const contentType = options.contentType ?? inferUploadContentType(filePath);
      const uploaded = await client().uploadFile(filePath, { contentType });
      if (json()) outputValue(uploaded, true, io);
      else {
        io.stdout(
          `${uploaded.uri}  ${uploaded.contentType}  ${formatBytes(uploaded.bytes)}${uploaded.expiresAt ? `  expires ${uploaded.expiresAt}` : ""}\n`,
        );
      }
    });

  program
    .command("download")
    .argument("<task-id>")
    .option("--key <key>", "output key (from `sparkray get`); the first output when omitted")
    .option("-o, --output <path>", "file to write; defaults to the output key's file name")
    .option("--print-url", "print the short-lived signed URL instead of downloading")
    .description(
      "download a task output; the signed URL is never printed unless --print-url is given",
    )
    .action(
      async (taskId: string, options: { key?: string; output?: string; printUrl?: boolean }) => {
        const ticket = await client().createDownloadUrl(taskId, options.key);
        if (options.printUrl) {
          if (json()) outputValue(ticket, true, io);
          else io.stdout(`${ticket.url}\n`);
          return;
        }
        const response = await fetchImplementation(ticket.url);
        if (!response.ok) {
          throw new Error(`downloading ${ticket.key} failed with HTTP ${response.status}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const path = options.output ?? (basename(ticket.key) || taskId);
        await writeFile(path, bytes);
        const result = {
          taskId,
          key: ticket.key,
          path,
          bytes: bytes.byteLength,
        };
        if (json()) outputValue(result, true, io);
        else io.stdout(`Saved ${ticket.key} to ${path} (${formatBytes(bytes.byteLength)})\n`);
      },
    );

  program
    .command("audio")
    .description("work with recordings")
    .command("transcribe")
    .argument("<file>", "local recording up to 25 MiB")
    .description("transcribe a recording (paid, sent immediately without a price cap)")
    .requiredOption("--model <id>", "choose a callable /speech-to-text model from sparkray models list")
    .option("--format <format>", "API response format (json or text)", oneOf(["json", "text"]), "json")
    .option("--language <code>", "spoken language code")
    .option("--prompt <text>", "context for the transcription")
    .option("--out <path>", "save the transcript as a new UTF-8 text file")
    .option("--idempotency-key <key>", "reuse for the same recording and options, generated if omitted")
    .action(async (path: string, options: TranscribeOptions) => {
      const result = await submitOnce(clientOptions(program, io.env), fetchImplementation, {
        path,
        options,
      });
      if (json()) outputValue(result, true, io);
      else {
        io.stderr(`Idempotency-Key: ${result.idempotencyKey}\n`);
        outputValue(result.text, false, io);
      }
    });

  const webhook = program
    .command("webhook")
    .alias("webhooks")
    .description("verify or replay SparkRay webhook deliveries");
  webhook
    .command("replay")
    .argument("<delivery-id>", "delivery to send again")
    .description("send an event again to its webhook destination")
    .option("--idempotency-key <key>", "reuse for the same replay, generated if omitted")
    .action(async (deliveryId: string, options: { idempotencyKey?: string }) => {
      const result = await submitOnce(clientOptions(program, io.env), fetchImplementation, {
        deliveryId,
        options,
      });
      outputValue(result, json(), io);
    });
  webhook
    .command("verify")
    .option("--body-file <path>", "the raw, unmodified request body; - or omitted reads stdin", "-")
    .requiredOption("--timestamp <seconds>", "X-SparkRay-Timestamp header")
    .requiredOption("--signature <v1=hex>", "X-SparkRay-Signature header")
    .option(
      "--previous-signature <v1=hex>",
      "X-SparkRay-Previous-Signature header, during a secret rotation",
    )
    .option("--delivery-id <id>", "X-SparkRay-Delivery header")
    .option(
      "--secret-env <name>",
      "environment variable holding the signing secret",
      "SPARKRAY_WEBHOOK_SECRET",
    )
    .option("--tolerance-seconds <seconds>", "accepted clock skew", integer, 300)
    .description(
      "verify a delivery's signature over the exact raw body; the secret is never a command argument",
    )
    .action(
      async (options: {
        bodyFile: string;
        timestamp: string;
        signature: string;
        previousSignature?: string;
        deliveryId?: string;
        secretEnv: string;
        toleranceSeconds: number;
      }) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.secretEnv)) {
          throw new CliUsageError("--secret-env must be an environment variable name");
        }
        const secret = io.env[options.secretEnv];
        if (!secret) throw new CliUsageError(`${options.secretEnv} is not set`);
        const rawBody =
          options.bodyFile === "-"
            ? Buffer.from(await io.readStdin(), "utf8")
            : await readFile(options.bodyFile);
        const verified = verifyWebhook({
          rawBody,
          secret,
          timestamp: options.timestamp,
          signature: options.signature,
          ...(options.previousSignature === undefined
            ? {}
            : { previousSignature: options.previousSignature }),
          ...(options.deliveryId === undefined ? {} : { deliveryId: options.deliveryId }),
          toleranceSeconds: options.toleranceSeconds,
        });
        if (json()) outputValue({ valid: true, ...verified }, true, io);
        else {
          io.stdout(
            `Valid: ${verified.event.event}${verified.taskId ? ` for ${verified.taskId}. Re-read the task with \`sparkray get\` for the authoritative record` : ""}.\n`,
          );
        }
      },
    );

  paidOptions(
    program
      .command("chat")
      .argument("<model>", "exact text model ID")
      .option("-m, --message <text>", "the user message; read from stdin when omitted")
      .option("--system <text>", "an optional system message")
      .description(
        "paid: quote, confirm, then stream a text model's reply. Never retried: running it again is a second paid request",
      ),
  ).action(async (model: string, options: SpendFlags & { message?: string; system?: string }) => {
    const fromStdin = options.message === undefined;
    const message = fromStdin ? (await io.readStdin()).trim() : options.message!;
    if (!message)
      throw new CliUsageError("a message is required: pass --message or pipe it on stdin");
    const policy = resolveSpendPolicy(options, io.stdinIsTTY && !fromStdin);
    const messages = [
      ...(options.system === undefined ? [] : [{ role: "system", content: options.system }]),
      { role: "user", content: message },
    ];
    const sdk = client();
    const input = { messages };
    await guardSpend(sdk, { model, input }, policy, `Send a paid ${model} chat request`);
    const stream = await sdk.streamTask({ model, input });
    if (stream.taskId) io.stderr(`Task: ${stream.taskId}\n`);
    if (json()) {
      const text = await stream.collectText();
      outputValue({ taskId: stream.taskId, text }, true, io);
      return;
    }
    let printed = 0;
    try {
      for await (const _chunk of stream) {
        void _chunk;
        io.stdout(stream.text.slice(printed));
        printed = stream.text.length;
      }
    } finally {
      if (printed > 0) io.stdout("\n");
    }
  });

  const assets = program
    .command("assets")
    .description(
      "keep files in your asset library and reference them as sparkray://a/<id> in model input",
    );
  assets.command("usage").description("show library storage usage and limits")
    .action(async () => {
      const usage = await client().getAssetsUsage();
      if (json()) outputValue(usage, true, io);
      else io.stdout(`${usage.count}/${usage.maxCount} files, ${formatBytes(usage.bytes)} of ${formatBytes(usage.limitBytes)}\n`);
    });
  const characters = assets.command("characters").description("browse saved characters");
  characters.command("list")
    .option("--limit <count>", "page size (1-100)", integer)
    .option("--cursor <cursor>", "continue from nextCursor")
    .action(async (options: { limit?: number; cursor?: string }) => {
      const page = await client().listAssetEntities({ ...options, kind: "character" });
      outputValue(page, json(), io);
    });
  characters.command("get").argument("<id>").description("show a character and reference images")
    .action(async (id: string) => {
      outputValue(await client().getAssetEntity(id), json(), io);
    });
  assets
    .command("list")
    .option("--kind <kind>", "image, video, or audio", oneOf(ASSET_KINDS))
    .option("--source <source>", "upload or task_output", oneOf(ASSET_SOURCES))
    .option("--search <text>", "case-insensitive part of the name, model or tags")
    .option("--model <model>", "only assets made by this model")
    .option("--favorite", "only favorites")
    .option("--no-favorite", "only assets that are not favorites")
    .option("--sort <order>", "recent (default), oldest, name, or size", oneOf(ASSET_SORTS))
    .description("list saved assets")
    .action(
      async (options: {
        kind?: AssetKind;
        source?: AssetSource;
        search?: string;
        model?: string;
        favorite?: boolean;
        sort?: AssetSort;
      }) => {
        const filters: ListAssetsOptions = {
          ...(options.kind === undefined ? {} : { kind: options.kind }),
          ...(options.source === undefined ? {} : { source: options.source }),
          ...(options.search === undefined ? {} : { q: options.search }),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.favorite === undefined ? {} : { favorite: options.favorite }),
          ...(options.sort === undefined ? {} : { sort: options.sort }),
        };
        const page = await client().assets.list(filters);
        if (json()) outputValue(page, true, io);
        else for (const line of describeAssetList(page)) io.stdout(`${line}\n`);
      },
    );
  assets
    .command("get")
    .argument("<asset>", "asset id (ast_...) or its sparkray://a/ reference")
    .description("get one asset")
    .action(async (assetId: string) => {
      outputValue(await client().assets.get(assetId), json(), io);
    });
  assets
    .command("save")
    .option("--task <task-id>", "save an output of one of your tasks")
    .option("--key <key>", "which output, with --task; needed when the task has several")
    .option("--file <path>", "upload a local file and save it")
    .option("--file-id <id>", "save a committed upload (fil_...)")
    .option("--name <name>", "asset name; --file defaults to the file name")
    .option("--content-type <type>", "MIME type, with --file", uploadContentType)
    .option("--idempotency-key <key>", "stable key to replay this save; generated when omitted")
    .description("save a file to your asset library and print its sparkray://a/ reference")
    .action(async (options: SaveAssetCommandOptions) => {
      const source = saveSource(options);
      const sdk = client();
      const name = options.name === undefined ? {} : { name: options.name };
      let saved;
      if (source === "file") {
        saved = await sdk.assets.uploadFile(options.file!, {
          ...name,
          ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
        });
      } else {
        const input: CreateAssetInput =
          source === "task"
            ? {
                source: "task_output",
                taskId: options.task!,
                ...(options.key === undefined ? {} : { key: options.key }),
                ...name,
              }
            : { source: "upload", fileId: options.fileId!, ...name };
        saved = await sdk.assets.create(input, {
          ...(options.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: options.idempotencyKey }),
        });
      }
      if (json()) outputValue(saved, true, io);
      else for (const line of describeSavedAsset(saved)) io.stdout(`${line}\n`);
    });
  assets
    .command("rename")
    .argument("<asset>", "asset id (ast_...) or its sparkray://a/ reference")
    .argument("<name>", "new name")
    .description("rename an asset; its sparkray://a/ reference stays the same")
    .action(async (assetId: string, name: string) => {
      outputValue(await client().assets.update(assetId, { name }), json(), io);
    });
  for (const [command, favorite] of [
    ["favorite", true],
    ["unfavorite", false],
  ] as const) {
    assets
      .command(command)
      .argument("<asset>", "asset id (ast_...) or its sparkray://a/ reference")
      .description(favorite ? "mark an asset as a favorite" : "remove an asset's favorite mark")
      .action(async (assetId: string) => {
        const updated = await client().assets.update(assetId, { favorite });
        if (json()) outputValue(updated, true, io);
        else for (const line of describeFavoriteChange(updated)) io.stdout(`${line}\n`);
      });
  }
  assets
    .command("delete")
    .argument("<asset>", "asset id (ast_...) or its sparkray://a/ reference")
    .option("--yes", "confirm without a prompt")
    .description("permanently delete an asset; its sparkray://a/ reference stops working")
    .action(async (assetId: string, options: { yes?: boolean }) => {
      await requireConfirmation(
        `Permanently delete asset ${assetId}? Its sparkray://a/ reference stops working in new requests, and this cannot be undone.`,
        Boolean(options.yes),
        io,
      );
      outputValue(await client().assets.delete(assetId), json(), io);
    });

  return program;
}

/** The rows that need attention, then what to do about them. */
function describeBatchFailure(error: CliBatchError, env: NodeJS.ProcessEnv): string[] {
  const lines = error.rows
    .filter((row) => row.error !== undefined)
    .map((row) => {
      const { error: message, requestId } = describeError(row.error);
      const facts = [row.status.replace("_", " "), row.taskId && `task ${row.taskId}`].filter(Boolean);
      return `Row ${row.row} (${facts.join(", ")}): ${message}${requestId ? ` (request ${requestId})` : ""}`;
    });
  lines.push(`State saved to ${error.stateFile}`);
  const stopped = error.rows.find((row) => row.error !== undefined && row.status !== "failed");
  const other = stopped?.error;
  if (stopped?.status === "refused" && other instanceof SparkRayPriceChangedError) {
    lines.push("Next: the price went up and nothing was created for this row. The next run asks for its price again.");
  } else if (other instanceof SparkRayApiError) {
    const next = describeNextStep(other, env);
    if (next) lines.push(next);
  }
  if (other !== undefined) {
    lines.push(
      "Run the same command again to continue. Rows that were already accepted are picked up, not paid for again." +
        (error.rows.some((row) => row.status === "refused") ? " A refused row can be edited first." : ""),
    );
  }
  if (error.rows.some((row) => row.status === "failed")) {
    lines.push(
      "To run the failed rows again as new paid tasks, add --retry-failed, or edit those rows and run the command again. Other rows are left as they are.",
    );
  }
  return lines;
}

/** The command already reported the failure without exposing sensitive details. */
class CliReportedFailure extends Error {
  constructor(readonly exitCode: number) {
    super("command failed");
    this.name = "CliReportedFailure";
  }
}

export async function runCli(
  argv = process.argv,
  dependencies: CliDependencies = {},
): Promise<number> {
  const io = dependencies.io ?? defaultCliIo();
  const program = createCli({ ...dependencies, io });
  let activeCommand: Command | undefined;
  program.hook("preAction", (_root, actionCommand) => {
    activeCommand = actionCommand;
  });
  try {
    await program.parseAsync(argv);
    return EXIT.OK;
  } catch (error) {
    if (error instanceof CliReportedFailure) return error.exitCode;
    if (error instanceof CommanderError) {
      // commander has already written the usage error to stderr through configureOutput.
      if (error.exitCode === 0) return EXIT.OK;
      if (isJson(program)) io.stderr(`${JSON.stringify(describeError(error))}\n`);
      return EXIT.USAGE;
    }
    const details = describeError(error);
    if (isJson(program)) {
      io.stderr(`${JSON.stringify(details)}\n`);
      return details.exitCode;
    }
    io.stderr(
      error instanceof CliBatchError
        ? `Error: ${error.message}\n`
        : `Error: ${details.error}${details.requestId ? ` (request ${details.requestId})` : ""}\n`,
    );
    if (error instanceof SubmissionError) {
      io.stderr(`Idempotency-Key: ${error.idempotencyKey}\n`);
      if (details.recover) io.stderr(`Check task: ${details.recover}\n`);
      return details.exitCode;
    }
    if (error instanceof TaskAcceptedButWaitFailedError) {
      io.stderr(
        `Task ${error.taskId} exists and may still be running; only the local wait stopped. Do not run the create again.\n` +
          `Resume: sparkray wait ${error.taskId}\n` +
          (error.idempotencyKey
            ? `To replay the same create without a second task, reuse --idempotency-key ${error.idempotencyKey}.\n`
            : ""),
      );
    }
    if (error instanceof CliBatchError) {
      for (const line of describeBatchFailure(error, io.env)) io.stderr(`${line}\n`);
      return details.exitCode;
    }
    const cause = error instanceof TaskAcceptedButWaitFailedError ? error.cause : error;
    if (cause === error && details.idempotencyKey !== undefined) {
      io.stderr(
        details.taskId === undefined
          ? `Idempotency-Key: ${details.idempotencyKey}\n` +
              (details.outcomeUnknown === false
                ? ""
                : `To send the same request again without paying twice, reuse --idempotency-key ${details.idempotencyKey}.\n`)
          : `Task ${details.taskId} exists and may still be running. Do not run the create again.\n` +
              `Resume: sparkray wait ${details.taskId}\n`,
      );
    }
    if (cause instanceof SparkRayTaskFailedError) {
      for (const line of describeTask(cause.task)) io.stderr(`${line}\n`);
    }
    const next = describeNextStep(cause, io.env, {
      assets: activeCommand?.parent?.name() === "assets",
      rewrite: activeCommand?.name() === "enhance",
    });
    if (next) io.stderr(`${next}\n`);
    return details.exitCode;
  }
}

export { EXIT };
