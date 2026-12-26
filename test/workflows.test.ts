import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SparkRayClient } from "@sparkray/sdk";
import { runCli } from "../src/cli/program.js";
import type { CliIo } from "../src/cli/io.js";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cli-workflow-"));
  t.after(() => rm(dir, { recursive: true }));
  const out: string[] = [];
  const io: CliIo = {
    env: { SPARKRAY_CONFIG_DIR: dir },
    stdinIsTTY: false,
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
    readStdin: async () => "secret-value\n",
    confirm: async () => false,
  };
  return { dir, out, io };
}

void test("auth verifies stdin, writes a private file, redacts failures and preserves settings", async (t) => {
  const { dir, out, io } = await fixture(t);
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ other: 1 }), { mode: 0o644 });
  let valid = true;
  const routes: string[] = [];
  const run = (...args: string[]) =>
    runCli(["node", "sr", "auth", ...args], {
      io,
      fetch: async (url, init) => {
        routes.push(String(url));
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer secret-value");
        return valid
          ? Response.json({ code: 200, data: { available: "2" } })
          : Response.json({ code: 401, msg: "secret-value" }, { status: 401 });
      },
    });
  assert.equal(await run("login", "--api-key-stdin"), 0);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await run("status"), 0);
  assert.ok(routes.every((url) => url.endsWith("/api/v1/balance")));
  valid = false;
  assert.equal(await run("login", "--api-key-stdin"), 3);
  assert.equal(await run("logout"), 0);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { other: 1 });
  assert.equal(await run("status"), 3);
  assert.ok(!out.join("").includes("secret-value"));
});

void test("CSV quotes, JSONL resume, aggregate cap and single run downloads", async (t) => {
  const { dir, out, io } = await fixture(t);
  const client = new SparkRayClient({ apiKey: "test" });
  const keys: string[] = [];
  let quotes = 0,
    fail = true;
  client.quoteTask = async (row) => {
    quotes++;
    assert.equal(row.input?.prompt, "a,b");
    return { amountUsd: "0.10", maxAmountUsd: "0.20" };
  };
  client.createTask = async (row, opts) => {
    assert.ok(quotes >= 2);
    assert.equal(row.expectedCost, "0.10");
    keys.push(opts!.idempotencyKey!);
    return {
      taskId: "id" + keys.length,
      state: "queued",
      idempotencyKey: keys.at(-1)!,
      pendingVerification: false,
    };
  };
  client.waitForTask = async (taskId) => {
    if (fail) throw new Error("interrupted");
    return { taskId, model: "a", state: "succeeded", output: { assets: [{ key: "a.png" }] } };
  };
  client.createDownloadUrl = async () => ({ key: "a.png", url: "https://files.test/a", expiresAt: "" });
  const run = (...args: string[]) =>
    runCli(["node", "sr", "--json", ...args], {
      io,
      createClient: () => client,
      fetch: async () => new Response("image"),
    });
  const csv = join(dir, "a.csv"),
    file = join(dir, "a.jsonl"),
    state = join(dir, "state.json");
  await writeFile(csv, 'model,input\r\na,"{""prompt"":""a,b""}"\r\n');
  assert.equal(await run("batch", "quote", csv), 0);
  assert.equal(JSON.parse(out.pop()!).totalUsd, "0.100000000");
  const row = JSON.stringify({ model: "a", input: { prompt: "a,b" } });
  await writeFile(file, row + "\n" + row);
  const command = [
    "batch",
    "run",
    file,
    "--state-file",
    state,
    "--concurrency",
    "1",
    "--download",
    dir,
    "--max-total-cost",
  ];
  assert.equal(await run(...command, "0.39"), 5);
  assert.equal(keys.length, 0);
  assert.equal(await run(...command, "0.4"), 1);
  assert.equal(keys.length, 1);
  fail = false;
  assert.equal(await run(...command, "0.4"), 0);
  assert.equal(await run(...command, "0.4"), 0);
  assert.equal(quotes, 6); // CSV, both initial attempts and only one unaccepted row on resume.
  assert.equal(new Set(keys).size, 2);
  assert.equal(keys.length, 2);
  assert.equal(await readFile(join(dir, "id1-1-a.png"), "utf8"), "image");
  assert.ok(!(await readFile(state, "utf8")).includes("a,b"));
  await writeFile(file, row);
  assert.equal(await run(...command, "0.4"), 2);
  const args = ["run", "a", "--max-cost", "1", "--input", '{"prompt":"a,b"}', "--download", dir];
  assert.equal(await run(...args, "--no-wait"), 2);
  assert.equal(await run(...args), 0);
  assert.equal(await readFile(join(dir, "id3-1-a.png"), "utf8"), "image");
});

void test("compare supports file input and numeric sorting with unsupported rows last", async (t) => {
  const { dir, out, io } = await fixture(t);
  const client = new SparkRayClient({ apiKey: "test" });
  const file = join(dir, "input.json");
  await writeFile(file, '{"seed":4}');
  client.quoteTask = async ({ model, input }) => {
    assert.deepEqual(input, { seed: 4 });
    return { amountUsd: model, unit: "per_image" };
  };
  for (const flags of [["--json"], []]) {
    const code = await runCli(
      ["node", "sr", ...flags, "compare", "10", "bad", "2", "--input", "@" + file],
      { io, createClient: () => client },
    );
    assert.equal(code, 0);
    if (flags.length)
      assert.deepEqual(
        JSON.parse(out.join("")).map((r: { model: string }) => r.model),
        ["2", "10", "bad"],
      );
    else assert.match(out.join(""), /Model +USD +Unit/);
    out.length = 0;
  }
});

void test("auth checks the documented fallback only for a missing balance route", async (t) => {
  const { io } = await fixture(t);
  const routes: string[] = [];
  const code = await runCli(["node", "sr", "auth", "login", "--api-key-stdin"], {
    io,
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      routes.push(path);
      if (path === "/api/v1/balance") return new Response("", { status: 404 });
      return Response.json({ code: 200, data: { available: "0" } });
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(routes, ["/api/v1/balance", "/api/v1/chat/credit"]);
});

void test("lost create response reuses the same row key and exact amount", async (t) => {
  const { dir, io } = await fixture(t);
  const path = join(dir, "jobs.jsonl");
  await writeFile(path, '{"model":"m","input":{}}');
  const client = new SparkRayClient({ apiKey: "test" });
  const attempts: string[] = [];
  client.quoteTask = async () => ({ amountUsd: "0.020" });
  client.createTask = async (row, options) => {
    assert.equal(row.expectedCost, "0.020");
    attempts.push(options!.idempotencyKey!);
    if (attempts.length === 1) throw new Error("lost response");
    return { taskId: "id", state: "queued", pendingVerification: false, idempotencyKey: attempts[0]! };
  };
  client.waitForTask = async (taskId) => ({ taskId, model: "m", state: "succeeded" });
  const run = () =>
    runCli(["node", "sr", "batch", "run", path, "--max-total-cost", "1"], {
      io,
      createClient: () => client,
    });
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  assert.equal(attempts.length, 2);
  assert.equal(new Set(attempts).size, 1);
});

void test("batch run uses a sliding concurrency pool: fast rows complete without waiting for a slow row and order is preserved", async (t) => {
  const { dir, out, io } = await fixture(t);
  const file = join(dir, "sliding.jsonl");
  const state = join(dir, "sliding-state.json");
  await writeFile(
    file,
    [0, 1, 2, 3].map((idx) => JSON.stringify({ model: "m", input: { idx } })).join("\n") + "\n",
  );

  const client = new SparkRayClient({ apiKey: "test" });
  let active = 0;
  let peak = 0;
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const started: number[] = [];
  const finished: number[] = [];

  client.quoteTask = async () => ({ amountUsd: "0.05" });
  client.createTask = async (row, opts) => {
    const idx = Number(row.input?.idx);
    started.push(idx);
    active += 1;
    peak = Math.max(peak, active);
    return {
      taskId: `task_${idx}`,
      state: "queued",
      pendingVerification: false,
      idempotencyKey: opts!.idempotencyKey!,
    };
  };
  client.waitForTask = async (taskId) => {
    const idx = Number(taskId.split("_")[1]);
    if (idx === 0) {
      await slowGate;
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    finished.push(idx);
    active -= 1;
    // Once all 3 fast rows (1, 2, 3) finish while row 0 is still gated, release row 0!
    // Under old chunk-barrier batching, rows 2 & 3 could NEVER start before row 0 finished (deadlock).
    if (finished.length === 3) {
      releaseSlow();
    }
    return { taskId, model: "m", state: "succeeded", cost: "0.05", settled: true };
  };

  const code = await runCli(
    [
      "node",
      "sr",
      "--json",
      "batch",
      "run",
      file,
      "--state-file",
      state,
      "--concurrency",
      "2",
      "--max-total-cost",
      "1.00",
    ],
    { io, createClient: () => client },
  );

  assert.equal(code, 0, out.join(""));
  assert.equal(peak, 2, "concurrency cap must be enforced");
  assert.deepEqual(finished, [1, 2, 3, 0], "fast items must finish without waiting for slow item 0");
  const parsed = JSON.parse(out.join("")) as { tasks: Array<{ taskId: string }> };
  assert.deepEqual(
    parsed.tasks.map((task) => task.taskId),
    ["task_0", "task_1", "task_2", "task_3"],
    "result ordering must strictly match manifest order",
  );
});

void test("batch sliding pool stops starting new rows on failure while letting in-flight accepted rows persist state", async (t) => {
  const { dir, io } = await fixture(t);
  const file = join(dir, "fail-sliding.jsonl");
  const state = join(dir, "fail-sliding-state.json");
  await writeFile(
    file,
    [0, 1, 2, 3].map((idx) => JSON.stringify({ model: "m", input: { idx } })).join("\n") + "\n",
  );

  const client = new SparkRayClient({ apiKey: "test" });
  const created: number[] = [];
  client.quoteTask = async () => ({ amountUsd: "0.05" });
  client.createTask = async (row, opts) => {
    const idx = Number(row.input?.idx);
    created.push(idx);
    return {
      taskId: `task_${idx}`,
      state: "queued",
      pendingVerification: false,
      idempotencyKey: opts!.idempotencyKey!,
    };
  };
  client.waitForTask = async (taskId) => {
    const idx = Number(taskId.split("_")[1]);
    if (idx === 1) {
      throw new Error("row 1 failed");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { taskId, model: "m", state: "succeeded", cost: "0.05", settled: true };
  };

  const code = await runCli(
    [
      "node",
      "sr",
      "batch",
      "run",
      file,
      "--state-file",
      state,
      "--concurrency",
      "2",
      "--max-total-cost",
      "1.00",
    ],
    { io, createClient: () => client },
  );

  assert.equal(code, 1);
  // Only rows 0 and 1 were started; rows 2 and 3 must never be created after row 1 fails.
  assert.deepEqual(created.sort(), [0, 1]);
  const saved = JSON.parse(await readFile(state, "utf8")) as { items: Array<{ taskId?: string }> };
  assert.equal(saved.items[0]?.taskId, "task_0");
  assert.equal(saved.items[1]?.taskId, "task_1");
  assert.equal(saved.items[2]?.taskId, undefined);
  assert.equal(saved.items[3]?.taskId, undefined);
});
