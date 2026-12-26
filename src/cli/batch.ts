import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  batchIdentity,
  batchRowKey,
  evaluateQuote,
  quoteBatch,
  parseUsdNanos,
  formatUsdNanos,
  type SparkRayClient,
  type QuoteTaskInput,
} from "@sparkray/sdk";
import { CliUsageError } from "./exit-codes.js";
import { loadLocal, saveLocal } from "./local.js";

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

interface BatchState {
  identity: string;
  items: {
    amountUsd: string;
    worstCaseUsd: string;
    taskId?: string;
    downloads?: string[];
    directory?: string;
  }[];
}

export async function executeBatch(
  client: SparkRayClient,
  path: string,
  options: {
    maxTotalCost: string;
    concurrency: number;
    stateFile?: string;
    download?: string;
  },
  transport: typeof fetch,
) {
  const rows = await manifest(path);
  if (!options.maxTotalCost) throw new CliUsageError("A total USD cap is required.");
  const statePath = options.stateFile ?? path + ".sparkray-state.json";
  const identity = batchIdentity(rows);
  const previous = loadLocal(statePath) as unknown as BatchState | undefined;
  if (
    previous &&
    (previous.identity !== identity ||
      !Array.isArray(previous.items) ||
      previous.items.length !== rows.length)
  )
    throw new CliUsageError("This state file belongs to a different manifest.");
  // Only unaccepted rows can create new tasks. Always include accepted reservations in the cap,
  // even if their model is no longer quotable or a temporary upload has since expired.
  const pending = rows.flatMap((_, index) => (previous?.items[index]?.taskId ? [] : [index]));
  const plan = pending.length
    ? await quoteBatch(
        client,
        pending.map((index) => rows[index]!),
        { concurrency: options.concurrency },
      )
    : { items: [] };
  const quotes = new Map(pending.map((index, i) => [index, plan.items[i]!]));

  const state: BatchState = previous ?? {
    identity,
    items: plan.items.map(({ amountUsd, worstCaseUsd }) => ({ amountUsd, worstCaseUsd })),
  };
  let total = 0n;
  for (const [index, item] of state.items.entries()) {
    const quote = quotes.get(index);
    const previousWorst = parseUsdNanos(item.worstCaseUsd);
    const previousAmount = parseUsdNanos(item.amountUsd);
    if (
      !previousWorst ||
      !previousAmount ||
      previousAmount <= 0n ||
      previousWorst < previousAmount ||
      (item.taskId !== undefined && (typeof item.taskId !== "string" || !item.taskId.trim()))
    )
      throw new CliUsageError("Invalid batch state. Restore the original state file.");
    if (quote && quote.amountUsd !== item.amountUsd)
      throw new CliUsageError(
        `Row ${index + 1} changed price. Verify the original request before retrying.`,
      );
    if (quote && parseUsdNanos(quote.worstCaseUsd)! > previousWorst)
      item.worstCaseUsd = quote.worstCaseUsd;
    total += parseUsdNanos(item.worstCaseUsd)!;
  }
  const worstCaseUsd = formatUsdNanos(total);
  evaluateQuote({ amountUsd: worstCaseUsd }, { maxCostUsd: options.maxTotalCost });
  saveLocal(statePath, state);
  async function execute(index: number) {
    const item = state.items[index]!;
    if (!item.taskId) {
      const created = await client.createTask(
        { ...rows[index]!, expectedCost: item.amountUsd },
        { idempotencyKey: batchRowKey(identity, index) },
      );
      item.taskId = created.taskId;
      saveLocal(statePath, state);
    }
    const task = await client.waitForTask(item.taskId, { throwOnFailure: true });
    if (options.download && item.directory !== resolve(options.download)) {
      item.downloads = await client.downloadOutputs(task, options.download, transport);
      item.directory = resolve(options.download);
      saveLocal(statePath, state);
    }
    return {
      taskId: item.taskId,
      state: task.state,
      cost: task.cost,
      settled: task.settled,
      downloads: item.downloads,
    };
  }
  const tasks = new Array<Awaited<ReturnType<typeof execute>>>(rows.length);
  const limit = Math.max(1, Math.min(options.concurrency, rows.length));
  let next = 0;
  let stopped = false;
  let firstError: { index: number; reason: unknown } | undefined;

  async function worker() {
    while (!stopped && next < rows.length) {
      const index = next++;
      try {
        tasks[index] = await execute(index);
      } catch (reason) {
        stopped = true;
        if (!firstError || index < firstError.index) {
          firstError = { index, reason };
        }
      }
    }
  }

  await Promise.allSettled(Array.from({ length: limit }, worker));
  if (firstError) throw firstError.reason;
  return { stateFile: statePath, worstCaseUsd, tasks };
}
