import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SparkRayClient } from "@sparkray/sdk";

import { runCli } from "../src/cli/index.js";
import type { CliIo } from "../src/cli/io.js";

/** A request the stub server received. */
interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown> | undefined;
}

type Handler = (seen: Seen, res: ServerResponse) => void;

const KEY = "sk-sr-test_0000";

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function envelope(res: ServerResponse, data: unknown, status = 200) {
  send(
    res,
    status,
    { code: 200, msg: "success", data, request_id: "req_stub" },
    {
      "x-sparkray-request-id": "req_stub",
    },
  );
}

function jobError(res: ServerResponse, status: number, code: number, msg: string) {
  send(res, status, { code, msg, request_id: "req_err" }, { "x-sparkray-request-id": "req_err" });
}

function unifiedError(
  res: ServerResponse,
  status: number,
  type: string,
  code: string,
  message: string,
) {
  send(
    res,
    status,
    { error: { message, type, code, param: null } },
    {
      "x-sparkray-request-id": "req_err",
    },
  );
}

function quoteBody(fields: Record<string, unknown>) {
  return {
    serverTime: "2026-12-12T00:00:00Z",
    model: "acme/image",
    currency: "USD",
    unit: "image",
    quantity: "1",
    priceType: "estimate",
    ...fields,
  };
}

function taskRecord(taskId: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    taskId,
    model: "acme/image",
    state,
    cost: "0.050000000",
    settled: state !== "queued" && state !== "running",
    createdAt: "2026-12-12T00:00:00Z",
    deadlineAt: "2026-12-12T00:20:00Z",
    contentState: "present",
    ...extra,
  };
}

/**
 * A local HTTP server answering like the API, plus the CLI wired to it. `routes` is keyed by
 * "METHOD /path"; an unknown route fails the test.
 */
async function stub(routes: Record<string, Handler>) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://stub");
      const entry: Seen = {
        method: req.method ?? "GET",
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined,
      };
      seen.push(entry);
      const handler = routes[`${entry.method} ${entry.path}`];
      if (!handler) {
        send(res, 599, { error: `no stub for ${entry.method} ${entry.path}` });
        return;
      }
      handler(entry, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function cli(args: string[], io: Partial<CliIo> = {}) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const prompts: string[] = [];
    const code = await runCli(["node", "sparkray", ...args], {
      io: {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
        stdinIsTTY: false,
        readStdin: () => Promise.resolve(""),
        confirm: (message) => {
          prompts.push(message);
          return Promise.resolve(false);
        },
        env: { SPARKRAY_API_KEY: KEY },
        ...io,
      },
      createClient: (options) =>
        new SparkRayClient({
          ...options,
          apiKey: KEY,
          apiBaseUrl: base,
          serviceBaseUrl: base,
          maxRetries: 0,
        }),
      fetch: (input, init) => fetch(input, init),
    });
    return { code, out: stdout.join(""), err: stderr.join(""), prompts };
  }

  const count = (method: string, path: string) =>
    seen.filter((entry) => entry.method === method && entry.path === path).length;
  return { seen, cli, count, base, close: () => new Promise((r) => server.close(r)) };
}

const QUOTE = "POST /api/v1/jobs/quote";
const CREATE = "POST /v1/tasks";
const INPUT = ["--input", '{"prompt":"a lighthouse"}'];

function usableQuote(fields: Record<string, unknown> = {}): Handler {
  return (_seen, res) =>
    envelope(res, quoteBody({ amountUsd: "0.050000000", amount: "0.050000000", ...fields }));
}

function accept(taskId = "sr_1"): Handler {
  return (_seen, res) =>
    send(
      res,
      202,
      {
        taskId,
        id: taskId,
        model: "acme/image",
        state: "queued",
        estimatedCost: "0.050000000",
        createdAt: "2026-12-12T00:00:00Z",
      },
      { "x-sparkray-task-id": taskId },
    );
}

void test("quote is free: one quote call, prints amount, unit, quantity and worst case", async () => {
  const s = await stub({ [QUOTE]: usableQuote({ maxAmountUsd: "0.080000000" }) });
  try {
    const r = await s.cli(["quote", "acme/image", ...INPUT]);
    assert.equal(r.code, 0);
    assert.deepEqual(
      s.seen.map((e) => `${e.method} ${e.path}`),
      [QUOTE],
    );
    assert.deepEqual(s.seen[0]!.body, { model: "acme/image", input: { prompt: "a lighthouse" } });
    assert.match(r.out, /Quoted: USD 0\.050000000 for 1 image/);
    assert.match(r.out, /Worst case: USD 0\.080000000/);
    assert.doesNotMatch(r.out, /quoteId|maxCharge|expiresAt/);

    const j = await s.cli(["--json", "quote", "acme/image", ...INPUT]);
    const parsed = JSON.parse(j.out) as { check: Record<string, string> };
    assert.deepEqual(parsed.check, { amountUsd: "0.050000000", worstCaseUsd: "0.080000000" });
  } finally {
    await s.close();
  }
});

void test("non-TTY run without --max-cost refuses before any request, --yes or not", async () => {
  const s = await stub({});
  try {
    for (const extra of [[], ["--yes"]]) {
      const r = await s.cli(["run", "acme/image", ...INPUT, ...extra]);
      assert.equal(r.code, 5);
      assert.match(r.err, /--max-cost/);
      assert.match(r.err, /Nothing was created/);
    }
    assert.equal(s.seen.length, 0);
  } finally {
    await s.close();
  }
});

void test("input read from stdin counts as non-interactive even on a TTY", async () => {
  const s = await stub({});
  try {
    const r = await s.cli(["run", "acme/image", "--input", "-"], {
      stdinIsTTY: true,
      readStdin: () => Promise.resolve('{"prompt":"x"}'),
      confirm: () => Promise.resolve(true),
    });
    assert.equal(r.code, 5);
    assert.equal(s.seen.length, 0);
  } finally {
    await s.close();
  }
});

void test("TTY: the user sees the price and a 'no' creates nothing", async () => {
  const s = await stub({ [QUOTE]: usableQuote(), [CREATE]: accept() });
  try {
    const r = await s.cli(["run", "acme/image", ...INPUT], { stdinIsTTY: true });
    assert.equal(r.code, 5);
    assert.equal(r.prompts.length, 1);
    assert.match(r.prompts[0]!, /USD 0\.050000000/);
    assert.match(r.err, /Quoted: USD 0\.050000000/);
    assert.equal(s.count("POST", "/v1/tasks"), 0);
  } finally {
    await s.close();
  }
});

void test("TTY: a 'yes' creates once with expectedCost = the quoted amount and an Idempotency-Key", async () => {
  const s = await stub({ [QUOTE]: usableQuote(), [CREATE]: accept("sr_yes") });
  try {
    const r = await s.cli(["--json", "run", "acme/image", ...INPUT, "--no-wait"], {
      stdinIsTTY: true,
      confirm: () => Promise.resolve(true),
    });
    assert.equal(r.code, 0, r.err);
    assert.equal(s.count("POST", "/v1/tasks"), 1);
    const create = s.seen.find((e) => e.path === "/v1/tasks")!;
    assert.deepEqual(create.body, {
      model: "acme/image",
      input: { prompt: "a lighthouse" },
      expectedCost: "0.050000000",
    });
    assert.match(String(create.headers["idempotency-key"]), /^[0-9a-f-]{36}$/);
    assert.equal(create.headers.authorization, `Bearer ${KEY}`);
    // The task ID reaches stderr as soon as it exists, with the resume command.
    assert.match(r.err, /Task: sr_yes/);
    assert.match(r.err, /Resume: sparkray wait sr_yes/);
    const out = JSON.parse(r.out) as { accepted: { taskId: string } };
    assert.equal(out.accepted.taskId, "sr_yes");
    assert.equal(r.out.includes(KEY), false);
    assert.equal(r.err.includes(KEY), false);
  } finally {
    await s.close();
  }
});

void test("TTY with --max-cost and --yes proceeds without a prompt; without --yes it still asks", async () => {
  const s = await stub({ [QUOTE]: usableQuote(), [CREATE]: accept() });
  try {
    const yes = await s.cli(
      ["run", "acme/image", ...INPUT, "--max-cost", "0.10", "--yes", "--no-wait"],
      {
        stdinIsTTY: true,
      },
    );
    assert.equal(yes.code, 0, yes.err);
    assert.equal(yes.prompts.length, 0);
    const ask = await s.cli(["run", "acme/image", ...INPUT, "--max-cost", "0.10", "--no-wait"], {
      stdinIsTTY: true,
    });
    assert.equal(ask.code, 5);
    assert.equal(ask.prompts.length, 1);
    assert.equal(s.count("POST", "/v1/tasks"), 1);
  } finally {
    await s.close();
  }
});

void test("non-TTY with --max-cost at or above the worst case proceeds", async () => {
  const s = await stub({
    [QUOTE]: usableQuote({ maxAmountUsd: "0.080000000" }),
    [CREATE]: accept(),
  });
  try {
    const r = await s.cli(["run", "acme/image", ...INPUT, "--max-cost", "0.08", "--no-wait"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(s.count("POST", "/v1/tasks"), 1);
    assert.equal(s.seen.find((e) => e.path === "/v1/tasks")!.body!.expectedCost, "0.050000000");
  } finally {
    await s.close();
  }
});

void test("a worst case above --max-cost refuses with nothing created", async () => {
  const s = await stub({
    [QUOTE]: usableQuote({ maxAmountUsd: "0.200000000" }),
    [CREATE]: accept(),
  });
  try {
    const r = await s.cli(["--json", "run", "acme/image", ...INPUT, "--max-cost", "0.10", "--yes"]);
    assert.equal(r.code, 5);
    const details = JSON.parse(r.err) as Record<string, unknown>;
    assert.equal(details.type, "SparkRayBudgetExceededError");
    assert.equal(details.worstCaseUsd, "0.200000000");
    assert.equal(s.count("POST", "/v1/tasks"), 0);
  } finally {
    await s.close();
  }
});

void test("an unusable quote (missing, zero, negative, malformed) never creates a task", async () => {
  for (const fields of [
    { amountUsd: undefined, amount: undefined },
    { amountUsd: "", amount: "" },
    { amountUsd: "0", amount: "0" },
    { amountUsd: "0.000000000", amount: "0.000000000" },
    { amountUsd: "-1", amount: "-1" },
    { amountUsd: "abc", amount: "abc" },
    { amountUsd: "1e-3", amount: "1e-3" },
  ]) {
    const s = await stub({ [QUOTE]: usableQuote(fields), [CREATE]: accept() });
    try {
      const r = await s.cli(["--json", "run", "acme/image", ...INPUT, "--max-cost", "5", "--yes"]);
      assert.equal(r.code, 5, JSON.stringify(fields));
      assert.equal((JSON.parse(r.err) as { type: string }).type, "SparkRayQuoteUnusableError");
      assert.equal(s.count("POST", "/v1/tasks"), 0);
    } finally {
      await s.close();
    }
  }
});

void test("quote itself exits 5 on an unusable quote", async () => {
  const s = await stub({ [QUOTE]: usableQuote({ amountUsd: "0", amount: "0" }) });
  try {
    assert.equal((await s.cli(["quote", "acme/image", ...INPUT])).code, 5);
  } finally {
    await s.close();
  }
});

void test("pricing unavailable (503 on quote) blocks the spend", async () => {
  const s = await stub({
    [QUOTE]: (_seen, res) =>
      jobError(res, 503, 503, "pricing is temporarily unavailable; please retry shortly"),
    [CREATE]: accept(),
  });
  try {
    const r = await s.cli(["run", "acme/image", ...INPUT, "--max-cost", "1", "--yes"]);
    assert.equal(r.code, 5);
    assert.match(r.err, /request req_err/);
    assert.match(r.err, /nothing was created/);
    assert.equal(s.count("POST", "/v1/tasks"), 0);
  } finally {
    await s.close();
  }
});

void test("a 409 price change exits 6 and is never resubmitted", async () => {
  const s = await stub({
    [QUOTE]: usableQuote(),
    [CREATE]: (_seen, res) =>
      unifiedError(res, 409, "api_error", "task_creation_failed", "review the updated price"),
  });
  try {
    const r = await s.cli(["run", "acme/image", ...INPUT, "--max-cost", "1", "--yes"]);
    assert.equal(r.code, 6);
    assert.equal(s.count("POST", "/v1/tasks"), 1);
    assert.equal(s.count("POST", "/api/v1/jobs/quote"), 1);
    assert.match(r.err, /never resubmits/);
  } finally {
    await s.close();
  }
});

void test("the same --idempotency-key twice creates one task", async () => {
  const byKey = new Map<string, string>();
  const s = await stub({
    [QUOTE]: usableQuote(),
    [CREATE]: (seen, res) => {
      const key = String(seen.headers["idempotency-key"]);
      if (!byKey.has(key)) byKey.set(key, `sr_${byKey.size + 1}`);
      accept(byKey.get(key))(seen, res);
    },
  });
  try {
    const args = [
      "--json",
      "run",
      "acme/image",
      ...INPUT,
      "--max-cost",
      "1",
      "--no-wait",
      "--idempotency-key",
      "idem-1",
    ];
    const first = await s.cli(args);
    const second = await s.cli(args);
    assert.equal(first.code, 0);
    assert.equal(second.code, 0);
    const ids = [first, second].map(
      (r) => (JSON.parse(r.out) as { accepted: { taskId: string } }).accepted.taskId,
    );
    assert.deepEqual(ids, ["sr_1", "sr_1"]);
    assert.equal(byKey.size, 1);
    assert.match(first.err, /Idempotency-Key: idem-1/);
  } finally {
    await s.close();
  }
});

void test("run waits and prints the finished task; the charge is labeled settled", async () => {
  const s = await stub({
    [QUOTE]: usableQuote(),
    [CREATE]: accept("sr_ok"),
    "GET /v1/tasks/sr_ok": (_seen, res) =>
      send(
        res,
        200,
        taskRecord("sr_ok", "succeeded", {
          output: { images: [{ key: "out/0.png", url: "https://signed.example/x" }] },
        }),
      ),
  });
  try {
    const r = await s.cli([
      "run",
      "acme/image",
      ...INPUT,
      "--max-cost",
      "1",
      "--poll-interval-ms",
      "100",
    ]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /State: succeeded/);
    assert.match(r.out, /Cost: charged USD 0\.050000000/);
    assert.match(r.out, /Output: out\/0\.png/);
    assert.doesNotMatch(r.out, /signed\.example/);
  } finally {
    await s.close();
  }
});

void test("a wait timeout exits 9 with the task ID and the resume command, never a re-run", async () => {
  const s = await stub({
    [QUOTE]: usableQuote(),
    [CREATE]: accept("sr_slow"),
    "GET /v1/tasks/sr_slow": (_seen, res) => send(res, 200, taskRecord("sr_slow", "running")),
  });
  try {
    const r = await s.cli([
      "run",
      "acme/image",
      ...INPUT,
      "--max-cost",
      "1",
      "--poll-interval-ms",
      "100",
      "--wait-timeout-ms",
      "150",
    ]);
    assert.equal(r.code, 9, r.err);
    assert.match(r.err, /Task: sr_slow/);
    assert.match(r.err, /Resume: sparkray wait sr_slow/);
    assert.match(r.err, /Do not run the create again/);
    assert.equal(s.count("POST", "/v1/tasks"), 1);

    const j = await s.cli([
      "--json",
      "wait",
      "sr_slow",
      "--poll-interval-ms",
      "100",
      "--wait-timeout-ms",
      "150",
    ]);
    assert.equal(j.code, 9);
    const details = JSON.parse(j.err) as Record<string, unknown>;
    assert.equal(details.taskId, "sr_slow");
    assert.equal(details.recover, "sparkray wait sr_slow");
  } finally {
    await s.close();
  }
});

void test("a failed task exits 10 and shows errorCode, settled and cost", async () => {
  const s = await stub({
    "GET /v1/tasks/sr_bad": (_seen, res) =>
      send(
        res,
        200,
        taskRecord("sr_bad", "failed", {
          errorCode: "submission_rejected",
          errorMessage: "rejected",
          cost: "0",
        }),
      ),
  });
  try {
    const r = await s.cli(["--json", "wait", "sr_bad"]);
    assert.equal(r.code, 10);
    const details = JSON.parse(r.err) as Record<string, unknown>;
    assert.equal(details.errorCode, "submission_rejected");
    assert.equal(details.settled, true);
    assert.equal(details.cost, "0");
  } finally {
    await s.close();
  }
});

void test("review_pending is shown as 'being verified', not a failure", async () => {
  const s = await stub({
    "GET /v1/tasks/sr_rev": (_seen, res) =>
      send(res, 200, taskRecord("sr_rev", "queued", { errorCode: "review_pending" })),
  });
  try {
    const r = await s.cli(["get", "sr_rev"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /Being verified: the task exists/);
    assert.match(r.out, /Cost: reserved USD 0\.050000000 \(not settled\)/);
  } finally {
    await s.close();
  }
});

void test("retry is guarded like run and sends expectedCost", async () => {
  const s = await stub({
    "GET /v1/tasks/sr_old": (_seen, res) =>
      send(res, 200, taskRecord("sr_old", "failed", { input: { prompt: "a lighthouse" } })),
    [QUOTE]: usableQuote(),
    "POST /api/v1/jobs/retry": (_seen, res) =>
      envelope(res, {
        taskId: "sr_new",
        sourceTaskId: "sr_old",
        state: "queued",
        estimatedCost: "0.050000000",
      }),
  });
  try {
    const refused = await s.cli(["retry", "sr_old", "--yes"]);
    assert.equal(refused.code, 5);
    assert.equal(s.seen.length, 0);

    const r = await s.cli(["retry", "sr_old", "--max-cost", "1", "--no-wait"]);
    assert.equal(r.code, 0, r.err);
    const retry = s.seen.find((e) => e.path === "/api/v1/jobs/retry")!;
    assert.deepEqual(retry.body, { taskId: "sr_old", expectedCost: "0.050000000" });
    assert.ok(retry.headers["idempotency-key"]);
    assert.deepEqual(s.seen.find((e) => e.path === "/api/v1/jobs/quote")!.body, {
      model: "acme/image",
      input: { prompt: "a lighthouse" },
    });
  } finally {
    await s.close();
  }
});

void test("retry of a task whose input is gone refuses instead of guessing a price", async () => {
  const s = await stub({
    "GET /v1/tasks/sr_gone": (_seen, res) => send(res, 200, taskRecord("sr_gone", "failed")),
  });
  try {
    const r = await s.cli(["retry", "sr_gone", "--max-cost", "1"]);
    assert.equal(r.code, 5);
    assert.equal(s.count("POST", "/api/v1/jobs/retry"), 0);
  } finally {
    await s.close();
  }
});

void test("chat streams the reply; an interrupted stream exits 11 with the partial text", async () => {
  const sse =
    (finish: boolean): Handler =>
    (_seen, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-sparkray-task-id": "sr_chat" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`);
      if (finish) res.write("data: [DONE]\n\n");
      res.end();
    };
  const ok = await stub({ [QUOTE]: usableQuote(), "POST /api/v1/jobs/stream": sse(true) });
  try {
    const r = await ok.cli(["chat", "acme/text", "-m", "hi", "--max-cost", "1"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "Hello\n");
    assert.match(r.err, /Task: sr_chat/);
  } finally {
    await ok.close();
  }
  const cut = await stub({ [QUOTE]: usableQuote(), "POST /api/v1/jobs/stream": sse(false) });
  try {
    const r = await cut.cli(["--json", "chat", "acme/text", "-m", "hi", "--max-cost", "1"]);
    assert.equal(r.code, 11);
    const details = JSON.parse(r.err.split("\n").filter(Boolean).pop()!) as Record<string, unknown>;
    assert.equal(details.partialText, "Hello");
    assert.equal(details.taskId, "sr_chat");
    assert.equal(cut.count("POST", "/api/v1/jobs/stream"), 1);
  } finally {
    await cut.close();
  }
});

void test("chat without a terminal needs --max-cost; a JSON error before the stream is typed", async () => {
  const s = await stub({
    [QUOTE]: usableQuote(),
    "POST /api/v1/jobs/stream": (_seen, res) => jobError(res, 402, 40201, "insufficient balance"),
  });
  try {
    assert.equal((await s.cli(["chat", "acme/text", "-m", "hi"])).code, 5);
    assert.equal(s.seen.length, 0);
    const r = await s.cli(["chat", "acme/text", "-m", "hi", "--max-cost", "1"]);
    assert.equal(r.code, 4);
    assert.match(r.err, /top up/);
  } finally {
    await s.close();
  }
});

void test("API errors map to distinct exit codes and show the request ID", async () => {
  const cases: [Handler, number][] = [
    [
      (_s, res) => unifiedError(res, 401, "authentication_error", "invalid_api_key", "invalid key"),
      3,
    ],
    [(_s, res) => unifiedError(res, 403, "permission_error", "forbidden", "forbidden"), 3],
    [(_s, res) => unifiedError(res, 404, "invalid_request_error", "not_found", "not found"), 7],
    [
      (_s, res) => unifiedError(res, 429, "rate_limit_error", "rate_limit_exceeded", "slow down"),
      8,
    ],
    [(_s, res) => unifiedError(res, 500, "api_error", "internal", "boom"), 1],
  ];
  for (const [handler, expected] of cases) {
    const s = await stub({ "GET /v1/tasks/sr_x": handler });
    try {
      const r = await s.cli(["get", "sr_x"]);
      assert.equal(r.code, expected, r.err);
      assert.match(r.err, /request req_err/);
    } finally {
      await s.close();
    }
  }
});

void test("insufficient balance on create exits 4", async () => {
  const s = await stub({
    [QUOTE]: usableQuote(),
    [CREATE]: (_seen, res) =>
      unifiedError(res, 402, "api_error", "task_creation_failed", "insufficient balance"),
  });
  try {
    assert.equal((await s.cli(["run", "acme/image", ...INPUT, "--max-cost", "1"])).code, 4);
  } finally {
    await s.close();
  }
});

void test("usage errors exit 2 before any request", async () => {
  const s = await stub({});
  try {
    for (const args of [
      ["run", "acme/image"],
      ["run", "acme/image", "--input", "not json", "--max-cost", "1"],
      ["run", "acme/image", ...INPUT, "--max-cost", "abc"],
      ["run", "acme/image", ...INPUT, "--max-cost", "0"],
      ["run", "acme/image", ...INPUT, "--max-cost", "1", "--poll-interval-ms", "5"],
      ["nosuchcommand"],
      ["tasks", "create"],
    ]) {
      assert.equal((await s.cli(args)).code, 2, args.join(" "));
    }
    assert.equal(s.seen.length, 0);
  } finally {
    await s.close();
  }
});

void test("a missing API key exits 3 with no request", async () => {
  const s = await stub({});
  try {
    const r = await runCli(["node", "sparkray", "balance"], {
      io: {
        stdout: () => undefined,
        stderr: () => undefined,
        stdinIsTTY: false,
        readStdin: () => Promise.resolve(""),
        confirm: () => Promise.resolve(false),
        env: {},
      },
      createClient: (options) =>
        new SparkRayClient({ ...options, apiKey: "", apiBaseUrl: s.base, maxRetries: 0 }),
    });
    assert.equal(r, 3);
    assert.equal(s.seen.length, 0);
  } finally {
    await s.close();
  }
});

void test("doctor only reads and reports a missing permission without failing", async () => {
  const s = await stub({
    "GET /v1/models": (_seen, res) =>
      send(res, 200, { object: "list", data: [{ id: "acme/image", object: "model" }] }),
    "GET /api/v1/chat/credit": (_seen, res) =>
      envelope(res, { balance: "1.0", available: "1.0", held: "0", currency: "USD" }),
    "GET /api/v1/usage": (_seen, res) => jobError(res, 403, 403, "forbidden"),
    "GET /v1/tasks": (_seen, res) =>
      send(res, 200, { object: "list", data: [], has_more: false, next_cursor: "" }),
  });
  try {
    const r = await s.cli(["doctor"]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /ok\s+connectivity/);
    assert.match(r.out, /FAIL\s+permission read_usage: this key lacks it/);
    assert.ok(s.seen.every((e) => e.method === "GET"));
  } finally {
    await s.close();
  }
});

void test("doctor exits 3 when the key is refused", async () => {
  const s = await stub({
    "GET /v1/models": (_seen, res) =>
      unifiedError(res, 401, "authentication_error", "invalid_api_key", "bad key"),
  });
  try {
    const r = await s.cli(["--json", "doctor"]);
    assert.equal(r.code, 3);
    assert.equal((JSON.parse(r.out) as { ok: boolean }).ok, false);
  } finally {
    await s.close();
  }
});

void test("list follows cursors with --all and prints the next cursor otherwise", async () => {
  const s = await stub({
    "GET /v1/tasks": (seen, res) => {
      const isSecond = seen.query.get("cursor") === "c2";
      send(res, 200, {
        object: "list",
        data: [taskRecord(isSecond ? "sr_2" : "sr_1", "succeeded")],
        has_more: !isSecond,
        next_cursor: isSecond ? "" : "c2",
      });
    },
  });
  try {
    const one = await s.cli(["list", "--limit", "1"]);
    assert.equal(one.code, 0);
    assert.match(one.out, /sr_1 {2}succeeded/);
    assert.match(one.out, /More: sparkray list --cursor c2/);
    const all = await s.cli(["--json", "list", "--all"]);
    assert.equal(all.code, 0);
    assert.deepEqual(
      (JSON.parse(all.out) as { items: { taskId: string }[] }).items.map((t) => t.taskId),
      ["sr_1", "sr_2"],
    );
  } finally {
    await s.close();
  }
});

void test("purge needs a confirmation, says it is not cancel, and calls DELETE content", async () => {
  const s = await stub({
    "DELETE /v1/tasks/sr_1/content": (_seen, res) =>
      send(res, 200, {
        taskId: "sr_1",
        contentState: "purged",
        contentRemovedBy: "user",
        purgedAt: "2026-12-12T00:00:00Z",
        billingRetained: true,
        mediaDeletionPending: false,
      }),
  });
  try {
    const refused = await s.cli(["purge", "sr_1"]);
    assert.equal(refused.code, 2);
    const declined = await s.cli(["purge", "sr_1"], { stdinIsTTY: true });
    assert.equal(declined.code, 5);
    assert.match(declined.prompts[0]!, /cannot be undone/);
    assert.match(declined.prompts[0]!, /does not cancel/);
    assert.equal(s.seen.length, 0);
    const ok = await s.cli(["--json", "purge", "sr_1", "--yes"]);
    assert.equal(ok.code, 0);
    assert.equal(s.count("DELETE", "/v1/tasks/sr_1/content"), 1);
  } finally {
    await s.close();
  }
});

void test("balance and usage read the documented routes", async () => {
  const s = await stub({
    "GET /api/v1/chat/credit": (_seen, res) =>
      envelope(res, {
        balance: "12.500000000",
        available: "12.500000000",
        held: "0.050000000",
        currency: "USD",
      }),
    "GET /api/v1/usage": (_seen, res) =>
      envelope(res, {
        from: "2026-12-01",
        to: "2026-12-12",
        timeZone: "UTC",
        totalCalls: 1,
        totalSpend: "0.05",
      }),
  });
  try {
    const b = await s.cli(["balance"]);
    assert.equal(b.out, "Available: USD 12.500000000\nHeld: USD 0.050000000\n");
    const u = await s.cli(["--json", "usage", "--from", "2026-12-01", "--to", "2026-12-12"]);
    assert.equal(u.code, 0);
    assert.equal((JSON.parse(u.out) as { totalSpend: string }).totalSpend, "0.05");
  } finally {
    await s.close();
  }
});

void test("download writes the file and never prints the signed URL unless asked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sparkray-cli-dl-"));
  const s = await stub({
    "POST /api/v1/common/download-url": (_seen, res) =>
      envelope(res, {
        key: "out/0.png",
        url: `${s.base}/signed/out-0.png?sig=secret`,
        expiresAt: "2026-12-12T01:00:00Z",
      }),
    "GET /signed/out-0.png": (_seen, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from([137, 80, 78, 71]));
    },
  });
  try {
    const path = join(dir, "x.png");
    const r = await s.cli(["download", "sr_1", "--key", "out/0.png", "-o", path]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([...(await readFile(path))], [137, 80, 78, 71]);
    assert.doesNotMatch(r.out + r.err, /sig=secret/);
    assert.deepEqual(s.seen[0]!.body, { taskId: "sr_1", key: "out/0.png" });
    const p = await s.cli(["download", "sr_1", "--print-url"]);
    assert.match(p.out, /sig=secret/);
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

void test("webhook verify checks v1= HMAC over '<ts>.<raw body>', from a file or stdin", async () => {
  const secret = "whsec_test_0000";
  const body = JSON.stringify({ event: "webhook.test", test: true, version: 1 });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;
  const WRONG = `v1=${"0".repeat(64)}`;
  const dir = await mkdtemp(join(tmpdir(), "sparkray-cli-wh-"));
  const s = await stub({});
  try {
    const file = join(dir, "body.json");
    await writeFile(file, body);
    const env = { SPARKRAY_WEBHOOK_SECRET: secret };
    const ok = await s.cli(
      ["webhook", "verify", "--body-file", file, "--timestamp", ts, "--signature", sig],
      { env },
    );
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /Valid: webhook\.test/);

    const stdin = await s.cli(["webhook", "verify", "--timestamp", ts, "--signature", sig], {
      env,
      readStdin: () => Promise.resolve(body),
    });
    assert.equal(stdin.code, 0, stdin.err);

    const rotated = await s.cli(
      [
        "webhook",
        "verify",
        "--body-file",
        file,
        "--timestamp",
        ts,
        "--signature",
        WRONG,
        "--previous-signature",
        sig,
      ],
      { env },
    );
    assert.equal(rotated.code, 0, rotated.err);

    const bad = await s.cli(
      [
        "--json",
        "webhook",
        "verify",
        "--body-file",
        file,
        "--timestamp",
        ts,
        "--signature",
        WRONG,
      ],
      { env },
    );
    assert.equal(bad.code, 12);
    assert.equal((JSON.parse(bad.err) as { reason: string }).reason, "invalid_signature");

    const stale = String(Number(ts) - 3600);
    const staleSig = `v1=${createHmac("sha256", secret).update(`${stale}.${body}`).digest("hex")}`;
    const old = await s.cli(
      ["webhook", "verify", "--body-file", file, "--timestamp", stale, "--signature", staleSig],
      { env },
    );
    assert.equal(old.code, 12);

    assert.equal(s.seen.length, 0);
    assert.doesNotMatch(ok.out + ok.err + bad.err, new RegExp(secret));
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

void test("models list and get are free reads", async () => {
  const s = await stub({
    "GET /api/v1/models": (_seen, res) => envelope(res, { items: [{ id: "acme/image" }] }),
    "GET /api/v1/models/acme/image": (_seen, res) => envelope(res, { id: "acme/image" }),
  });
  try {
    assert.equal((await s.cli(["--json", "models", "list"])).code, 0);
    assert.equal((await s.cli(["--json", "models", "get", "acme/image"])).code, 0);
    assert.ok(s.seen.every((e) => e.method === "GET"));
  } finally {
    await s.close();
  }
});
