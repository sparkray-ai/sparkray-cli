import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { batchIdentity, batchRowKey, createApiError, SparkRayClient } from "@sparkray/sdk";

import type { CliIo } from "../src/cli/io.js";
import { runCli } from "../src/cli/program.js";

const MODEL = "example/model/edit";
/** Every request goes to a fake fetch. The address is local as well, in case one ever does not. */
const LOCAL = "http://127.0.0.1:9";

interface StoredTask {
  id: string;
  prompt: string;
  state: string;
  body: string;
  key: string;
  priceUsd: number;
}

interface SavedItem {
  amountUsd: string;
  key?: string;
  sent?: boolean;
  attempt?: number;
  taskId?: string;
  state?: string;
}

/**
 * A stand-in for the API with the rules that decide who pays: one task per idempotency key, a replay
 * returns that task, another body (including expectedCost) under the same key is a conflict, and
 * only success is charged.
 */
class Api {
  readonly tasks: StoredTask[] = [];
  readonly creates: Array<{ key: string; expectedCost: string; prompt: string }> = [];
  requests = 0;
  price = "0.20";
  /** How a prompt's task ends. Default: succeeded. */
  readonly outcomes = new Map<string, string>();
  /** Answers a create instead of the normal rules; `store` also keeps the task, as a lost reply does. */
  readonly faults = new Map<string, { reply: () => Response; store?: boolean }>();

  get chargedUsd(): string {
    const paid = this.tasks.filter((task) => task.state === "succeeded");
    return paid.reduce((sum, task) => sum + task.priceUsd, 0).toFixed(2);
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    this.requests += 1;
    const url = String(input);
    if (url.endsWith("/api/v1/jobs/quote"))
      return Response.json({ code: 200, data: { amountUsd: this.price, currency: "USD" } });
    if (init.method === "POST") return this.create(init);
    const task = this.tasks.find((candidate) => url.endsWith(`/${candidate.id}`));
    if (!task) return Response.json({ error: { message: "task not found" } }, { status: 404 });
    if (task.state === "queued") task.state = this.outcomes.get(task.prompt) ?? "succeeded";
    return Response.json({
      taskId: task.id,
      model: MODEL,
      state: task.state,
      settled: true,
      cost: task.state === "succeeded" ? String(task.priceUsd) : "0",
    });
  };

  private create(init: RequestInit): Response {
    const key = new Headers(init.headers).get("idempotency-key")!;
    const body = init.body as string;
    const { input, expectedCost } = JSON.parse(body) as {
      input: { prompt: string };
      expectedCost: string;
    };
    this.creates.push({ key, expectedCost, prompt: input.prompt });
    let task = this.tasks.find((candidate) => candidate.key === key);
    if (task && task.body !== body) {
      const message = "use a new idempotency key for a different request";
      return Response.json({ error: { message } }, { status: 409 });
    }
    if (!task) {
      const fault = this.faults.get(input.prompt);
      if (fault && !fault.store) return fault.reply();
      if (Number(expectedCost) < Number(this.price))
        return Response.json({ error: { message: "review the updated price" } }, { status: 409 });
      const id = `sr_${this.tasks.length + 1}`;
      task = { id, prompt: input.prompt, state: "queued", body, key, priceUsd: Number(this.price) };
      this.tasks.push(task);
      if (fault) return fault.reply();
    }
    return Response.json({ taskId: task.id, state: task.state }, { status: 202 });
  }
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cli-batch-"));
  t.after(() => rm(dir, { recursive: true }));
  const api = new Api();
  const manifestPath = join(dir, "rows.jsonl");
  const statePath = join(dir, "state.json");
  const rowsOf = (prompts: string[]) =>
    prompts.map((prompt) => ({ model: MODEL, input: { prompt } }));
  return {
    api,
    rowsOf,
    statePath,
    write: (...prompts: string[]) =>
      writeFile(
        manifestPath,
        rowsOf(prompts)
          .map((row) => JSON.stringify(row))
          .join("\n"),
      ),
    saved: async () =>
      (JSON.parse(await readFile(statePath, "utf8")) as { identity: string; items: SavedItem[] })
        .items,
    /** Runs the batch and reports what this run added. */
    async run(...flags: string[]) {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = {
        env: { SPARKRAY_API_KEY: "sk-sr-test_0000", SPARKRAY_CONFIG_DIR: dir },
        stdinIsTTY: false,
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
        readStdin: async () => "",
        confirm: async () => false,
      };
      const before = {
        tasks: api.tasks.length,
        creates: api.creates.length,
        requests: api.requests,
      };
      const json = !flags.includes("--human");
      const given = flags.filter((flag) => flag !== "--human");
      const has = (name: string) => given.includes(name);
      const code = await runCli(
        [
          "node",
          "sparkray",
          ...(json ? ["--json"] : []),
          ...["batch", "run", manifestPath],
          ...(has("--max-total-cost") ? [] : ["--max-total-cost", "5"]),
          ...(has("--state-file") ? [] : ["--state-file", statePath]),
          ...(has("--concurrency") ? [] : ["--concurrency", "2"]),
          ...given,
        ],
        {
          io,
          fetch: api.fetch,
          createClient: (options) =>
            new SparkRayClient({
              ...options,
              apiBaseUrl: LOCAL,
              fetch: api.fetch,
              maxRetries: 0,
              sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
            }),
        },
      );
      return {
        code,
        out: out.join(""),
        err: err.join(""),
        newTasks: api.tasks.length - before.tasks,
        creates: api.creates.slice(before.creates),
        requests: api.requests - before.requests,
      };
    },
  };
}

/** The server accepts the create, but its answer never arrives. */
const lost = {
  store: true,
  reply: () => {
    throw new TypeError("fetch failed");
  },
};
/** A 400 as the server writes it. */
const tooLong = {
  reply: () =>
    Response.json(
      {
        error: {
          message: "prompt is too long",
          type: "invalid_request_error",
          code: "invalid_request",
          param: null,
        },
      },
      { status: 400 },
    ),
};

const SIX = ["r1", "r2", "r3", "r4", "r5", "r6"];

void test("six rows, one fails: resuming, a new state file and editing that row never pay twice", async (t) => {
  const { api, run, write, rowsOf, saved, statePath } = await setup(t);
  await write(...SIX);
  api.outcomes.set("r2", "failed");

  const first = await run();
  assert.equal(first.code, 10);
  assert.equal(first.newTasks, 6, "the rows after the failure still run");
  assert.equal(api.chargedUsd, "1.00");
  const keys = (await saved()).map((item) => item.key);
  const identity = batchIdentity(rowsOf(SIX));
  assert.deepEqual(
    keys,
    SIX.map((_, index) => batchRowKey(identity, index)),
    "first keys are the ones 0.2.1 used",
  );

  api.outcomes.clear();
  const resumed = await run();
  assert.equal(resumed.code, 10);
  assert.deepEqual(resumed.creates, []);
  assert.equal(api.chargedUsd, "1.00");

  const elsewhere = await run("--state-file", `${statePath}.second`);
  assert.equal(elsewhere.code, 10);
  assert.equal(elsewhere.newTasks, 0, "the same manifest finds its tasks without the state file");
  assert.equal(api.chargedUsd, "1.00");

  await write("r1", "r2 fixed", "r3", "r4", "r5", "r6");
  const edited = await run();
  assert.equal(edited.code, 0, edited.err);
  assert.equal(edited.newTasks, 1);
  assert.deepEqual(
    edited.creates.map((create) => create.prompt),
    ["r2 fixed"],
  );
  assert.equal(api.chargedUsd, "1.20");
  const after = (await saved()).map((item) => item.key);
  assert.deepEqual(after.toSpliced(1, 1), keys.toSpliced(1, 1), "no other row changes its key");

  const again = await run();
  assert.equal(again.code, 0);
  assert.deepEqual(again.creates, []);
  assert.equal(api.chargedUsd, "1.20");
});

void test("--retry-failed redoes only the failed rows, under new keys, after a new price check", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1", "r2", "r3");
  api.outcomes.set("r2", "expired").set("r3", "canceled");
  assert.equal((await run()).code, 10);
  const [, second, third] = await saved();
  api.outcomes.clear();
  api.price = "0.30";

  const refused = await run("--retry-failed", "--max-total-cost", "0.79");
  assert.equal(refused.code, 5, "0.20 + 2 x 0.30 is above the limit");
  assert.deepEqual(refused.creates, []);

  const retried = await run("--retry-failed", "--max-total-cost", "0.80");
  assert.equal(retried.code, 0, retried.err);
  assert.deepEqual(retried.creates.map(({ key, expectedCost }) => [key, expectedCost]).sort(), [
    [`${second!.key}-r1`, "0.30"],
    [`${third!.key}-r1`, "0.30"],
  ]);
  assert.equal(api.chargedUsd, "0.80");

  const done = await run("--retry-failed");
  assert.equal(done.code, 0);
  assert.deepEqual(done.creates, [], "nothing is left to redo");
});

void test("a retry that fails again moves to the next key", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1");
  api.outcomes.set("r1", "failed");
  await run();
  await run("--retry-failed");
  const twice = await run("--retry-failed");
  assert.equal(twice.code, 10);
  assert.equal(twice.newTasks, 1, "one new task per run, not a loop");
  const [item] = await saved();
  assert.equal(item!.attempt, 2);
  assert.ok(twice.creates[0]!.key.endsWith("-0-r2"));
});

void test("a create whose answer was lost is sent again with its first key and price", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1", "r2");
  api.outcomes.set("r1", "failed");
  api.faults.set("r2", {
    store: true,
    reply: () => {
      throw new TypeError("fetch failed");
    },
  });
  const first = await run("--concurrency", "1");
  assert.equal(first.code, 10);
  const { rows } = JSON.parse(first.err) as { rows: Array<{ status: string }> };
  assert.deepEqual(
    rows.map((row) => row.status),
    ["failed", "unknown"],
  );
  const doubtful = (await saved())[1]!;
  assert.equal(doubtful.sent, true);
  assert.equal(doubtful.taskId, undefined);

  // The price moves and the other row is edited. Neither may reach the row that is in doubt.
  await write("r1 fixed", "r2");
  api.price = "0.25";
  api.faults.clear();
  const second = await run();
  assert.equal(second.code, 0, second.err);
  const resent = second.creates.find((create) => create.prompt === "r2")!;
  assert.equal(resent.key, doubtful.key);
  assert.equal(resent.expectedCost, "0.20");
  assert.equal(api.tasks.filter((task) => task.prompt === "r2").length, 1);
  assert.equal(api.chargedUsd, "0.45");
  assert.equal((await saved())[1]!.sent, undefined);
});

void test("a doubtful row can be recovered even when its quote no longer works", async (t) => {
  const { api, run, write } = await setup(t);
  await write("r1");
  api.faults.set("r1", {
    store: true,
    reply: () => new Response("<html></html>", { status: 502 }),
  });
  assert.equal((await run()).code, 1);
  api.faults.clear();
  api.price = "not a price";
  const second = await run();
  assert.equal(second.code, 0, second.err);
  assert.equal(api.tasks.length, 1);
});

void test("changing a row that was submitted is stopped before any request, and names the row", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1", "r2", "r3", "r4");
  api.outcomes.set("r2", "failed").set("r3", "running");
  api.faults.set("r4", {
    store: true,
    reply: () => {
      throw new TypeError("fetch failed");
    },
  });
  // Row 3 stays accepted: the lost create stops the batch, and its wait ends with a 401.
  const poll = api.fetch;
  let polls = 0;
  Object.assign(api, {
    fetch: (async (input, init) =>
      String(input).endsWith("/sr_3") && ++polls > 1
        ? Response.json({ error: { message: "invalid API key" } }, { status: 401 })
        : poll(input, init)) satisfies typeof fetch,
  });
  await run("--concurrency", "4");
  const states = (await saved()).map((item) => item.state ?? (item.taskId ? "accepted" : "sent"));
  assert.deepEqual(states, ["succeeded", "failed", "accepted", "sent"]);

  await write("r1 new", "r2 new", "r3 new", "r4 new");
  const blocked = await run();
  assert.equal(blocked.code, 2);
  assert.equal(blocked.requests, 0);
  const { error } = JSON.parse(blocked.err) as { error: string };
  assert.match(error, /Row 1 succeeded as task sr_1\./);
  assert.match(error, /Row 3 was accepted as task sr_3\./);
  assert.match(error, /Row 4 was sent and may have been accepted\./);
  assert.doesNotMatch(error, /Row 2/);
  assert.match(error, /Nothing was created/);

  await write("r1", "r2", "r3", "r4", "r5");
  const longer = await run();
  assert.equal(longer.code, 2);
  assert.equal(longer.requests, 0);
});

void test("a row that was clearly refused can be fixed in place", async (t) => {
  const { api, run, write } = await setup(t);
  await write("r1", "r2");
  api.faults.set("r2", tooLong);
  await run("--concurrency", "1");
  await write("r1", "r2 short");
  const second = await run();
  assert.equal(second.code, 0, second.err);
  assert.equal(second.newTasks, 1);
  assert.equal(api.chargedUsd, "0.40");
});

void test("a doubtful row whose input is then refused can be edited, and the batch finishes", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1", "r2");
  api.faults.set("r1", { ...lost, store: false });
  await run("--concurrency", "1");
  assert.equal((await saved())[0]!.sent, true);

  // The server looks for the key before it checks the input, so this one says that there is no task.
  api.faults.set("r1", tooLong);
  const refused = await run("--concurrency", "1");
  assert.equal(refused.code, 1);
  const { rows } = JSON.parse(refused.err) as { rows: Array<{ status: string }> };
  assert.equal(rows[0]!.status, "refused");
  assert.equal((await saved())[0]!.sent, undefined);

  await write("r1 short", "r2");
  const last = await run();
  assert.equal(last.code, 0, last.err);
  assert.deepEqual(api.tasks.map((task) => task.prompt).sort(), ["r1 short", "r2"]);
  assert.equal(api.chargedUsd, "0.40");
});

void test("a state file from 0.2.1 resumes with the same keys and never repeats a paid row", async (t) => {
  const { api, run, write, rowsOf, saved, statePath } = await setup(t);
  await write("r1", "r2", "r3");
  api.outcomes.set("r2", "failed");
  await run();
  api.outcomes.clear();
  // What 0.2.1 would have left: row 3's answer was lost and no row is described.
  const old = (await saved()).map(({ amountUsd, taskId }, index) => ({
    amountUsd,
    worstCaseUsd: amountUsd,
    ...(index === 2 ? {} : { taskId }),
  }));
  const identity = batchIdentity(rowsOf(["r1", "r2", "r3"]));
  const restore = () => writeFile(statePath, JSON.stringify({ identity, items: old }));

  await restore();
  await write("r1", "r2 fixed", "r3");
  const unclear = await run();
  assert.equal(unclear.code, 2, "without a record of each row there is no telling what changed");
  assert.equal(unclear.requests, 0);

  await write("r1", "r2", "r3");
  const resumed = await run();
  assert.equal(resumed.code, 10);
  assert.equal(resumed.newTasks, 0);
  assert.deepEqual(
    resumed.creates.map((create) => create.key),
    [batchRowKey(identity, 2)],
  );

  await write("r1", "r2 fixed", "r3");
  const fixed = await run();
  assert.equal(fixed.code, 0, fixed.err);
  assert.equal(fixed.newTasks, 1);
  assert.equal(api.chargedUsd, "0.60");

  // --retry-failed works on an old file as well: the failed task is found by reading it.
  await restore();
  await write("r1", "r2", "r3");
  const retried = await run("--retry-failed");
  assert.equal(retried.code, 0, retried.err);
  assert.equal(retried.newTasks, 1);
  assert.ok(api.tasks.at(-1)!.key === `${batchRowKey(identity, 1)}-r1`);
});

void test("a refused create stops new rows; the JSON error lists every row", async (t) => {
  const { api, run, write } = await setup(t);
  await write("r1", "r2", "r3");
  const message = "Your balance is too low for this request.";
  api.faults.set("r2", {
    reply: () =>
      Response.json({ error: { message, code: "insufficient_balance" } }, { status: 402 }),
  });
  const result = await run("--concurrency", "1");
  assert.equal(result.code, 4);
  assert.equal(result.out, "");
  const report = JSON.parse(result.err) as Record<string, unknown> & {
    rows: Array<Record<string, unknown> & { error?: Record<string, unknown> }>;
  };
  assert.equal(report.status, 402);
  assert.match(
    String(report.summary),
    /^1 of 3 rows succeeded; .*\(row 2\); 1 not started \(row 3\)$/,
  );
  assert.deepEqual(
    report.rows.map(({ row, status, taskId, cost }) => [row, status, taskId, cost]),
    [
      [1, "succeeded", "sr_1", "0.2"],
      [2, report.rows[1]!.status, undefined, undefined],
      [3, "not_started", undefined, undefined],
    ],
  );
  assert.ok(["refused", "unknown"].includes(String(report.rows[1]!.status)));
  assert.equal(report.rows[1]!.error!.status, 402);
  assert.ok(report.rows.every((row) => typeof row.idempotencyKey === "string"));
});

void test("people see finished rows on stdout, the failed row and what to do next on stderr", async (t) => {
  const { api, run, write } = await setup(t);
  await write("r1", "r2", "r3");
  api.outcomes.set("r2", "failed");
  const result = await run("--human");
  assert.equal(result.code, 10);
  assert.equal(result.out, "sr_1  succeeded  \nsr_3  succeeded  \n");
  assert.match(result.err, /^Error: 2 of 3 rows succeeded; 1 failed \(row 2\)\n/);
  assert.match(result.err, /Row 2 \(failed, task sr_2\): task sr_2 ended failed/);
  assert.match(result.err, /add --retry-failed/);
  assert.doesNotMatch(result.err, /sparkray retry/, "that would pay outside the batch");
});

/** Runs one command whose create fails with the given error. */
async function runWithError(error: unknown, ...flags: string[]) {
  const err: string[] = [];
  const client = new SparkRayClient({ apiKey: "sk-sr-test_0000", apiBaseUrl: LOCAL });
  client.createGuardedTask = async () => {
    throw error;
  };
  const code = await runCli(
    ["node", "sparkray", ...flags, "run", MODEL, "--input", "{}", "--max-cost", "1"],
    {
      io: {
        env: {},
        stdinIsTTY: false,
        stdout: () => undefined,
        stderr: (text) => err.push(text),
        readStdin: async () => "",
        confirm: async () => false,
      },
      createClient: () => client,
    },
  );
  return { code, err: err.join("") };
}

void test("a failed create shows the key and the task the SDK reports", async () => {
  const lost = Object.assign(createApiError("internal error", { status: 500 }), {
    idempotencyKey: "key-1",
    outcomeUnknown: true,
  });
  const json = JSON.parse((await runWithError(lost, "--json")).err) as Record<string, unknown>;
  assert.equal(json.idempotencyKey, "key-1");
  assert.equal(json.outcomeUnknown, true);
  assert.equal(json.taskId, undefined);
  const human = await runWithError(lost);
  assert.match(human.err, /Idempotency-Key: key-1\n/);
  assert.match(human.err, /reuse --idempotency-key key-1/);

  const accepted = Object.assign(createApiError("unreadable reply", { status: 202 }), {
    idempotencyKey: "key-2",
    taskId: "sr_9",
  });
  const found = JSON.parse((await runWithError(accepted, "--json")).err) as Record<string, unknown>;
  assert.equal(found.taskId, "sr_9");
  assert.equal(found.recover, "sparkray wait sr_9");
  assert.match((await runWithError(accepted)).err, /Task sr_9 exists.*Do not run the create again/);

  const plain = await runWithError(createApiError("internal error", { status: 500 }));
  assert.doesNotMatch(plain.err, /Idempotency-Key|undefined/, "older SDK errors carry neither");
});

void test("a 403 about the account does not send people to the key's permissions", async () => {
  for (const [code, message, advice] of [
    [
      40310,
      "Please verify your email address before continuing.",
      /verify your account's email address/,
    ],
    [40303, "This model isn't available on this account.", /this account cannot use this model/],
    [
      "forbidden",
      "This model isn't available on this account.",
      /this account cannot use this model/,
    ],
  ] as const) {
    const error = createApiError(message, {
      status: 403,
      code,
      capability: "run_models",
      dialect: typeof code === "number" ? "job" : "unified",
    });
    const { code: exit, err } = await runWithError(error);
    assert.equal(exit, 3);
    assert.ok(err.startsWith(`Error: ${message}`), err);
    assert.match(err, advice);
    assert.doesNotMatch(err, /permission/);
  }
  const missing = createApiError("operation not available to this API key", {
    status: 403,
    code: "forbidden",
    capability: "run_models",
    dialect: "unified",
  });
  assert.match((await runWithError(missing)).err, /give this key the permission named above/);
});

for (const [status, code, message] of [
  [429, "rate_limit_exceeded", "too many requests"],
  [401, "invalid_api_key", "invalid API key"],
] as const)
  void test(`a ${status} on the second try does not settle a create whose first answer was lost`, async (t) => {
    const { api, run, write, saved } = await setup(t);
    await write("r1", "r2");
    api.faults.set("r1", lost);
    await run("--concurrency", "1");
    assert.equal(api.tasks.length, 1, "the server did accept it");

    // The refusal comes before the server looks at the key, so it says nothing about that task.
    const accept = api.fetch;
    const refuse: typeof fetch = async (input, init) =>
      init?.method === "POST" && String(input).endsWith("/v1/tasks")
        ? Response.json({ error: { code, message } }, { status })
        : accept(input, init);
    Object.assign(api, { fetch: refuse });
    const second = await run("--concurrency", "1");
    assert.equal(second.code, status === 401 ? 3 : 8, second.err);
    const { rows } = JSON.parse(second.err) as { rows: Array<{ status: string }> };
    assert.equal(rows[0]!.status, "unknown");
    assert.equal((await saved())[0]!.sent, true);

    Object.assign(api, { fetch: accept });
    api.faults.clear();
    await write("r1 changed", "r2");
    const third = await run();
    assert.equal(third.code, 2);
    assert.equal(third.requests, 0);
    assert.match(third.err, /Row 1 was sent and may have been accepted/);

    await write("r1", "r2");
    assert.equal((await run()).code, 0);
    assert.deepEqual(
      api.tasks.map((task) => task.prompt),
      ["r1", "r2"],
    );
    assert.equal(api.chargedUsd, "0.40");
  });

for (const body of [
  "<h1>Bad Request</h1>",
  { code: 400, message: "Bad Request" },
  { code: 400, msg: "Bad Request" },
  { error: { message: "Bad Request" } },
  { error: { code: 400, message: "Bad Request" } },
  { error: { code: "BadRequest", message: "Bad Request" } },
  { error: { type: "invalid_request_error", code: 400, message: "Bad Request" } },
  { error: { type: "invalid_request_error", code: "400", message: "Bad Request" } },
  { error: { type: "invalid_request_error", message: "Bad Request" } },
  { error: { type: "BadRequest", code: "InvalidParameter", message: "Bad Request" } },
])
  void test(`a proxy's own 400 does not settle a create whose answer was lost: ${JSON.stringify(body)}`, async (t) => {
    const { api, run, write, saved } = await setup(t);
    await write("r1");
    api.faults.set("r1", lost);
    await run();
    assert.equal(api.tasks.length, 1, "the server did accept it");

    const server = api.fetch;
    const proxy: typeof fetch = async (input, init) =>
      init?.method === "POST" && String(input).endsWith("/v1/tasks")
        ? new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 400 })
        : server(input, init);
    Object.assign(api, { fetch: proxy });
    assert.equal((await run()).code, 1);
    assert.equal((await saved())[0]!.sent, true);

    Object.assign(api, { fetch: server });
    await write("r1 changed");
    const edited = await run();
    assert.equal(edited.code, 2);
    assert.equal(edited.requests, 0);
    await write("r1");
    assert.equal((await run()).code, 0);
    assert.equal(api.tasks.length, 1);
    assert.equal(api.chargedUsd, "0.20");
  });

void test("a refused price proves that a doubtful row has no task, so it is quoted again", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1");
  api.faults.set("r1", { ...lost, store: false });
  await run();
  assert.equal((await saved())[0]!.sent, true);
  api.faults.clear();
  api.price = "0.25";
  const second = await run();
  assert.equal(second.code, 6);
  assert.equal(
    second.creates[0]!.expectedCost,
    "0.20",
    "the first price, until the server refuses it",
  );
  assert.equal((await saved())[0]!.sent, undefined);
  const third = await run();
  assert.equal(third.code, 0, third.err);
  assert.equal(third.creates[0]!.expectedCost, "0.25");
  assert.equal(api.tasks.length, 1);
});

void test("rows that were never sent take the new price, within the total limit", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1", "r2", "r3");
  api.faults.set("r1", lost);
  await run("--concurrency", "1");
  api.faults.clear();
  api.price = "0.30";
  const over = await run("--max-total-cost", "0.79");
  assert.equal(over.code, 5, "0.30 at worst for the row in doubt, and 2 x 0.30");
  assert.deepEqual(over.creates, []);
  const second = await run("--max-total-cost", "0.90");
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(second.creates.map((create) => [create.prompt, create.expectedCost]).sort(), [
    ["r1", "0.20"],
    ["r2", "0.30"],
    ["r3", "0.30"],
  ]);
  assert.equal(api.chargedUsd, "0.80");

  api.price = "0.10";
  await write("r1", "r2", "r3");
  assert.deepEqual((await run()).creates, []);
  assert.deepEqual(
    (await saved()).map((item) => item.amountUsd),
    ["0.20", "0.30", "0.30"],
  );
});

void test("a row without a task in an old state file counts as sent", async (t) => {
  const { api, run, write, rowsOf, saved, statePath } = await setup(t);
  await write("r1");
  const identity = batchIdentity(rowsOf(["r1"]));
  const items = [{ amountUsd: "0.20", worstCaseUsd: "0.20" }];
  const old = JSON.stringify({ identity, items });
  await writeFile(statePath, old);
  // The price has dropped. The old run may have sent the old one, so that is what is sent again.
  api.price = "0.10";
  const same = await run();
  assert.equal(same.code, 0, same.err);
  assert.deepEqual(
    same.creates.map(({ key, expectedCost }) => [key, expectedCost]),
    [[batchRowKey(identity, 0), "0.20"]],
  );

  await writeFile(statePath, old);
  const accept = api.fetch;
  Object.assign(api, {
    fetch: (async (input, init) =>
      init?.method === "POST" && String(input).endsWith("/v1/tasks")
        ? Response.json({ error: { message: "invalid API key" } }, { status: 401 })
        : accept(input, init)) satisfies typeof fetch,
  });
  assert.equal((await run()).code, 3);
  assert.equal((await saved())[0]!.sent, true);

  Object.assign(api, { fetch: accept });
  await write("r1 changed");
  const changed = await run();
  assert.equal(changed.code, 2);
  assert.match(changed.err, /Row 1 was sent and may have been accepted/);
});

void test("a task ID on a failed create is saved, and the next run waits for that task", async (t) => {
  const { api, run, write, saved } = await setup(t);
  await write("r1");
  const create = SparkRayClient.prototype.createTask;
  t.after(() => {
    SparkRayClient.prototype.createTask = create;
  });
  SparkRayClient.prototype.createTask = async function (...args) {
    const { taskId } = await create.apply(this, args);
    throw Object.assign(new Error("the answer could not be read"), { taskId });
  };
  assert.equal((await run()).code, 1);
  const [item] = await saved();
  assert.equal(item!.taskId, "sr_1");
  assert.equal(item!.sent, undefined);
  SparkRayClient.prototype.createTask = create;
  const second = await run();
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(second.creates, []);
  assert.equal(api.chargedUsd, "0.20");
});

const localModule = new URL("../src/cli/local.js", import.meta.url).href;

/** Another process running the given code with `lockLocal` and the state path in scope. */
function other(t: TestContext, statePath: string, code: string) {
  const script = `import { lockLocal } from ${JSON.stringify(localModule)};
import { randomUUID } from "node:crypto";
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
const path = process.argv[1];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
${code}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, statePath], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  return child;
}

void test("a state file in use by a live process is left alone, and is free again once that process is killed", async (t) => {
  const { api, run, write, statePath } = await setup(t);
  await write("r1");
  const child = other(t, statePath, "lockLocal(path); console.log('locked'); await pause(60_000);");
  await once(child.stdout, "data");
  const blocked = await run();
  assert.equal(blocked.code, 2);
  assert.equal(blocked.requests, 0);
  const { error } = JSON.parse(blocked.err) as { error: string };
  assert.match(
    error,
    new RegExp(`Another batch is using this state file \\(process ${child.pid} on `),
  );
  assert.match(error, /Nothing was created/);
  assert.ok(error.includes(`delete ${statePath}.lock`));
  assert.equal(existsSync(statePath), false);

  child.kill("SIGKILL");
  await once(child, "exit");
  const resumed = await run();
  assert.equal(resumed.code, 0, resumed.err);
  assert.equal(api.tasks.length, 1);
  assert.deepEqual((await readdir(join(statePath, ".."))).sort(), ["rows.jsonl", "state.json"]);
});

void test("a second batch on the same state file stops before any request", async (t) => {
  const { api, run, write } = await setup(t);
  await write("r1", "r2", "r3");
  const answer = api.fetch;
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let begun = () => {};
  const started = new Promise<void>((resolve) => (begun = resolve));
  Object.assign(api, {
    fetch: (async (input, init) => {
      begun();
      await gate;
      return answer(input, init);
    }) satisfies typeof fetch,
  });
  const first = run();
  await started;
  const second = await run("--retry-failed");
  assert.equal(second.code, 2);
  assert.equal(second.requests, 0);
  release();
  assert.equal((await first).code, 0);
  assert.equal(api.creates.length, 3);
  assert.equal((await run()).code, 0, "the lock is gone");
});

void test("a leftover lock whose process ID now belongs to another program is taken over", async (t) => {
  const { run, write, statePath } = await setup(t);
  await write("r1");
  const lock = {
    token: "old",
    pid: process.ppid,
    host: hostname(),
    mark: "another start",
    since: "2027-01-01",
  };
  // The fields that depend on the system come from a real leftover.
  const dead = other(t, statePath, "lockLocal(path);");
  await once(dead, "exit");
  const real = JSON.parse(await readFile(`${statePath}.lock`, "utf8")) as object;
  const place = (fields: object) =>
    writeFile(`${statePath}.lock`, JSON.stringify({ ...real, ...lock, ...fields }));

  if (process.platform !== "win32") {
    await place({});
    assert.equal((await run()).code, 0);
  }
  await place({ pid: process.pid });
  assert.equal(
    (await run()).code,
    0,
    "this process does not hold it, so an earlier one with its ID did",
  );

  // Whenever the owner might still be running, the lock stays.
  for (const fields of [{ mark: undefined }, { host: "another-machine" }]) {
    await place(fields);
    const blocked = await run();
    assert.equal(blocked.code, 2, JSON.stringify(fields));
    assert.equal(blocked.requests, 0);
  }
  await writeFile(`${statePath}.lock`, "");
  const unreadable = await run();
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.err, /Another batch is using this state file\. Wait/);
});

void test("when several commands find the same leftover lock, they never hold it together", async (t) => {
  const { statePath } = await setup(t);
  const dead = other(t, statePath, "lockLocal(path);");
  dead.stdout.resume();
  await once(dead, "exit");
  const leftover = JSON.parse(await readFile(`${statePath}.lock`, "utf8")) as object;
  const start = Date.now() + 700;
  const code = `
await pause(${start} - Date.now());
for (let i = 0; i < 40; i += 1) {
  let unlock;
  try { unlock = lockLocal(path); } catch (error) {
    if (error.name !== "CliUsageError") throw error;
    await pause(1);
    continue;
  }
  try { closeSync(openSync(path + ".busy", "wx")); } catch { console.log("overlap"); process.exit(1); }
  await pause(2);
  unlinkSync(path + ".busy");
  // End as a killed process would, so that the others find a leftover again.
  const lock = JSON.stringify({ ...${JSON.stringify(leftover)}, token: randomUUID() });
  writeFileSync(path + ".next", lock);
  renameSync(path + ".next", path + ".lock");
  console.log("held");
}`;
  const outputs = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const child = other(t, statePath, code);
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
      const [exit] = (await once(child, "close")) as [number | null];
      assert.equal(exit, 0, text);
      return text;
    }),
  );
  assert.match(outputs.join(""), /held/);
  assert.doesNotMatch(outputs.join(""), /overlap/);
});
