import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  batchIdentity,
  batchRowKey,
  evaluateQuote,
  quoteBatch,
  parseUsdNanos,
  formatUsdNanos,
  SparkRayApiError,
  SparkRayPriceChangedError,
  SparkRayTaskFailedError,
  type SparkRayClient,
  type QuoteTaskInput,
} from "@sparkray/sdk";
import { CliUsageError } from "./exit-codes.js";
import { loadLocal, lockLocal, saveLocal } from "./local.js";
import { recoveryOf } from "./recovery.js";

// CSV with RFC-style double-quote escaping, including embedded newlines in quoted JSON.
function csv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    closed = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === "," || c === "\r" || c === "\n") {
      row.push(field);
      field = "";
      closed = false;
      if (c !== ",") {
        if (row.length > 1 || row[0]) rows.push(row);
        row = [];
        if (c === "\r" && text[i + 1] === "\n") i++;
      }
    } else if (closed || (c === '"' && field)) throw new CliUsageError("Invalid CSV quoting.");
    else if (c === '"') quoted = true;
    else field += c;
  }
  if (quoted) throw new CliUsageError("Unclosed CSV field.");
  return rows;
}

export async function manifest(path: string): Promise<QuoteTaskInput[]> {
  const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
  const values: unknown[] = [];
  try {
    if (/\.csv$/i.test(path)) {
      const [head, ...records] = csv(text);
      if (head?.join(",") !== "model,input") throw new CliUsageError("Expected CSV header model,input.");
      for (const fields of records) {
        if (fields.length !== 2) throw new Error();
        values.push({ model: fields[0], input: JSON.parse(fields[1]!) });
      }
    } else {
      for (const line of text.split(/\r?\n/)) if (line.trim()) values.push(JSON.parse(line));
    }
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    throw new CliUsageError(`Invalid manifest data row ${values.length + 1}. Check the JSON input.`);
  }
  if (!values.length) throw new CliUsageError("The manifest is empty.");
  return values.map((value, i) => {
    const { model, input } = (value ?? {}) as QuoteTaskInput;
    if (
      typeof model !== "string" ||
      !model.trim() ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    )
      throw new CliUsageError(`Row ${i + 1} needs a model ID and an input object.`);
    return { model: model.trim(), input };
  });
}

interface BatchItem {
  amountUsd: string;
  worstCaseUsd: string;
  /** Identifies the row that the price, key and task belong to. Absent in files from 0.2.1. */
  fingerprint?: string;
  /** The key of the row's first attempt. It is stored so that editing other rows cannot change it. */
  key?: string;
  /** How many times the row has been redone after a failure. */
  attempt?: number;
  /** A create was sent with this key and amount, and nothing proves that it was refused. */
  sent?: boolean;
  taskId?: string;
  /** How the task ended, once known. */
  state?: string;
  downloads?: string[];
  directory?: string;
}

interface BatchState {
  /** The manifest the batch started from. It does not follow later edits. */
  identity: string;
  items: BatchItem[];
}

export type BatchRowStatus =
  | "succeeded"
  | "failed"
  | "accepted"
  | "unknown"
  | "refused"
  | "not_started";

export interface BatchRowReport {
  /** Position in the manifest, from 1. */
  row: number;
  status: BatchRowStatus;
  idempotencyKey: string;
  taskId?: string;
  state?: string;
  cost?: string;
  settled?: boolean;
  downloads?: string[];
  error?: unknown;
}

/** A batch with at least one row that did not succeed. `cause` is the first such row's error. */
export class CliBatchError extends Error {
  override name = "CliBatchError";
  constructor(
    override readonly cause: unknown,
    readonly rows: BatchRowReport[],
    readonly stateFile: string,
    readonly worstCaseUsd: string,
  ) {
    const part = (status: BatchRowStatus, label: string) => {
      const found = rows.filter((row) => row.status === status).map(({ row }) => row);
      if (!found.length) return [];
      const shown = found.slice(0, 10).join(", ") + (found.length > 10 ? ", …" : "");
      return [`${found.length} ${label} (row${found.length > 1 ? "s" : ""} ${shown})`];
    };
    const succeeded = rows.filter((row) => row.status === "succeeded").length;
    super(
      [
        `${succeeded} of ${rows.length} rows succeeded`,
        ...part("failed", "failed"),
        ...part("accepted", "accepted but not finished"),
        ...part("unknown", "sent without a clear answer"),
        ...part("refused", "refused"),
        ...part("not_started", "not started"),
      ].join("; "),
    );
  }
}

const UNSUCCESSFUL: readonly (string | undefined)[] = ["failed", "expired", "canceled"];

const fingerprintOf = (row: QuoteTaskInput) => batchIdentity([row]);

function keyOf({ key, attempt }: BatchItem): string {
  return attempt ? `${key}-r${attempt}` : key!;
}

/** Back to a row with nothing submitted. Its price is filled in from a new quote. */
function unsubmitted(fingerprint: string, key: string, attempt = 0): BatchItem {
  return { amountUsd: "", worstCaseUsd: "", fingerprint, key, ...(attempt ? { attempt } : {}) };
}

function checkItem(item: BatchItem): void {
  const worst = parseUsdNanos(item?.worstCaseUsd);
  const amount = parseUsdNanos(item?.amountUsd);
  const text = (value: unknown) =>
    value === undefined || (typeof value === "string" && value.trim() !== "");
  if (
    !worst ||
    !amount ||
    amount <= 0n ||
    worst < amount ||
    !text(item.taskId) ||
    !text(item.fingerprint) ||
    !text(item.key) ||
    (item.fingerprint === undefined) !== (item.key === undefined) ||
    (item.attempt !== undefined && (!Number.isInteger(item.attempt) || item.attempt < 1))
  )
    throw new CliUsageError("Invalid batch state. Restore the original state file.");
}

/**
 * Match a saved batch to the manifest row by row. A row that may already have been paid for keeps
 * its key and task, and cannot be changed here: a changed row is a new paid task.
 */
function resume(previous: BatchState, rows: QuoteTaskInput[], identity: string): BatchState {
  if (!Array.isArray(previous.items))
    throw new CliUsageError("Invalid batch state. Restore the original state file.");
  previous.items.forEach(checkItem);
  if (previous.items.length !== rows.length)
    throw new CliUsageError(
      `This state file belongs to a different manifest: it has ${previous.items.length} rows and the manifest has ${rows.length}. ` +
        "Put added rows in a separate manifest. Nothing was created.",
    );
  const unmarked = previous.items.some((item) => item.fingerprint === undefined);
  if (unmarked && previous.identity !== identity)
    throw new CliUsageError(
      "This state file belongs to a different manifest. It comes from an older version that did not record each row, " +
        "so there is no telling which rows changed. Restore the original manifest and run it once; after that, " +
        "failed rows can be edited. Nothing was created.",
    );

  const blocked: string[] = [];
  const items = previous.items.map((item, index): BatchItem => {
    const fingerprint = fingerprintOf(rows[index]!);
    if (item.fingerprint === undefined) {
      // The old file does not say whether a row without a task was ever sent, so assume it was.
      const key = batchRowKey(identity, index);
      return { ...item, fingerprint, key, ...(item.taskId ? {} : { sent: true }) };
    }
    if (item.fingerprint === fingerprint) return item;
    if (item.taskId && !UNSUCCESSFUL.includes(item.state))
      blocked.push(
        `Row ${index + 1} ${item.state === "succeeded" ? "succeeded" : "was accepted"} as task ${item.taskId}.`,
      );
    else if (!item.taskId && item.sent)
      blocked.push(`Row ${index + 1} was sent and may have been accepted.`);
    return unsubmitted(fingerprint, batchRowKey(identity, index));
  });
  if (blocked.length)
    throw new CliUsageError(
      `The manifest changed rows that were already submitted. ${blocked.join(" ")} ` +
        "Running a changed row would create another paid task. Restore these rows, " +
        "or put the changed versions in a separate manifest. Nothing was created.",
    );
  return { identity: previous.identity, items };
}

interface BatchRunOptions {
  maxTotalCost: string;
  concurrency: number;
  stateFile?: string;
  download?: string;
  retryFailed?: boolean;
}

export async function executeBatch(
  client: SparkRayClient,
  path: string,
  options: BatchRunOptions,
  transport: typeof fetch,
) {
  const rows = await manifest(path);
  if (!options.maxTotalCost) throw new CliUsageError("A total USD cap is required.");
  const statePath = options.stateFile ?? path + ".sparkray-state.json";
  // Two runs that save over each other lose track of what was paid for.
  const unlock = lockLocal(statePath);
  try {
    return await executeLocked(client, rows, statePath, options, transport);
  } finally {
    unlock();
  }
}

async function executeLocked(
  client: SparkRayClient,
  rows: QuoteTaskInput[],
  statePath: string,
  options: BatchRunOptions,
  transport: typeof fetch,
) {
  const identity = batchIdentity(rows);
  const previous = loadLocal(statePath) as unknown as BatchState | undefined;
  const state: BatchState = previous
    ? resume(previous, rows, identity)
    : {
        identity,
        items: rows.map((row, index) =>
          unsubmitted(fingerprintOf(row), batchRowKey(identity, index)),
        ),
      };
  const { items } = state;

  if (options.retryFailed) {
    // A state file may hold a task whose end was never seen. Reading it is free.
    const unseen = items.filter((item) => item.taskId && !item.state);
    for (let i = 0; i < unseen.length; i += options.concurrency)
      await Promise.all(
        unseen.slice(i, i + options.concurrency).map(async (item) => {
          const task = await client.getTask(item.taskId!);
          if (UNSUCCESSFUL.includes(task.state)) item.state = task.state;
        }),
      );
    for (const [index, item] of items.entries())
      if (item.taskId && UNSUCCESSFUL.includes(item.state))
        items[index] = unsubmitted(item.fingerprint!, item.key!, (item.attempt ?? 0) + 1);
  }

  // Only rows without a task can create one. Always include accepted reservations in the cap,
  // even if their model is no longer quotable or a temporary upload has since expired.
  const quoteRows = async (indexes: number[]) => {
    if (!indexes.length) return [];
    const plan = await quoteBatch(
      client,
      indexes.map((index) => rows[index]!),
      { concurrency: options.concurrency },
    );
    return indexes.map((index, i) => ({ item: items[index]!, quote: plan.items[i]! }));
  };
  const open = [...items.keys()].filter((index) => !items[index]!.taskId);
  // Nothing was ever sent for these, so they simply take today's price. The cap below still applies.
  for (const { item, quote } of await quoteRows(open.filter((i) => !items[i]!.sent))) {
    item.amountUsd = quote.amountUsd;
    item.worstCaseUsd = quote.worstCaseUsd;
  }
  // A row that may already be accepted is sent again at its original price, whatever it costs now.
  // The quote only keeps the cap honest, so failing to get one must not block the recovery.
  for (const { item, quote } of await quoteRows(open.filter((i) => items[i]!.sent)).catch(() => []))
    if (parseUsdNanos(quote.worstCaseUsd)! > parseUsdNanos(item.worstCaseUsd)!)
      item.worstCaseUsd = quote.worstCaseUsd;

  const total = items.reduce((sum, item) => sum + parseUsdNanos(item.worstCaseUsd)!, 0n);
  const worstCaseUsd = formatUsdNanos(total);
  evaluateQuote({ amountUsd: worstCaseUsd }, { maxCostUsd: options.maxTotalCost });
  const save = () => saveLocal(statePath, state);
  save();

  async function submit(index: number): Promise<string> {
    const item = items[index]!;
    /** An earlier run sent this row and never learned what became of it. */
    const doubtful = item.sent === true;
    // Saved first: if this process dies before the answer, the next run knows a task may exist.
    item.sent = true;
    save();
    try {
      const created = await client.createTask(
        { ...rows[index]!, expectedCost: item.amountUsd },
        { idempotencyKey: keyOf(item) },
      );
      item.taskId = created.taskId;
    } catch (error) {
      const { taskId, outcomeUnknown } = recoveryOf(error);
      if (taskId) item.taskId = taskId;
      // A refusal settles this request, not an earlier one: a 401 or 429 comes before the server looks
      // for the key. It checks the price and the input after that, so if it refuses either, nothing
      // under this key was or will be charged. A proxy's 400 proves nothing and may be JSON as well, so
      // only the exact pair that the server sends with every 400 on this route counts.
      const checked =
        error instanceof SparkRayPriceChangedError ||
        (error instanceof SparkRayApiError &&
          error.status === 400 &&
          error.dialect === "unified" &&
          error.type === "invalid_request_error" &&
          error.code === "invalid_request");
      const absent = checked ? outcomeUnknown !== true : outcomeUnknown === false && !doubtful;
      if (taskId || absent) delete item.sent;
      save();
      throw error;
    }
    delete item.sent;
    save();
    return item.taskId;
  }

  async function execute(index: number) {
    const item = items[index]!;
    const taskId = item.taskId ?? (await submit(index));
    const end = (ended: string) => {
      if (item.state === ended) return;
      item.state = ended;
      save();
    };
    const task = await client.waitForTask(taskId, { throwOnFailure: true }).catch((error) => {
      if (error instanceof SparkRayTaskFailedError) end(error.state);
      throw error;
    });
    end(task.state);
    if (options.download && item.directory !== resolve(options.download)) {
      item.downloads = await client.downloadOutputs(task, options.download, transport);
      item.directory = resolve(options.download);
      save();
    }
    return {
      taskId,
      state: task.state,
      cost: task.cost,
      settled: task.settled,
      downloads: item.downloads,
    };
  }
  const tasks = new Array<Awaited<ReturnType<typeof execute>>>(rows.length);
  const errors = new Map<number, unknown>();
  const limit = Math.max(1, Math.min(options.concurrency, rows.length));
  let next = 0;
  let stopped = false;

  async function worker() {
    while (!stopped && next < rows.length) {
      const index = next++;
      try {
        tasks[index] = await execute(index);
      } catch (reason) {
        errors.set(index, reason);
        // A task that failed says nothing about the other rows. Anything else may affect them all.
        if (!(reason instanceof SparkRayTaskFailedError)) stopped = true;
      }
    }
  }

  await Promise.allSettled(Array.from({ length: limit }, worker));
  if (!errors.size) return { stateFile: statePath, worstCaseUsd, tasks };
  const report = items.map((item, index): BatchRowReport => {
    const error = errors.get(index);
    const task = error instanceof SparkRayTaskFailedError ? error.task : tasks[index];
    const status: BatchRowStatus = item.taskId
      ? UNSUCCESSFUL.includes(item.state)
        ? "failed"
        : item.state === "succeeded"
          ? "succeeded"
          : "accepted"
      : item.sent
        ? "unknown"
        : error
          ? "refused"
          : "not_started";
    return {
      row: index + 1,
      status,
      idempotencyKey: keyOf(item),
      ...(item.taskId ? { taskId: item.taskId } : {}),
      ...(item.state ? { state: item.state } : {}),
      ...(task?.cost === undefined ? {} : { cost: task.cost }),
      ...(task?.settled === undefined ? {} : { settled: task.settled }),
      ...(item.downloads ? { downloads: item.downloads } : {}),
      ...(error === undefined ? {} : { error }),
    };
  });
  const first = errors.get(Math.min(...errors.keys()));
  throw new CliBatchError(first, report, statePath, worstCaseUsd);
}
