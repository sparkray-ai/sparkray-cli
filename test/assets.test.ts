import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SparkRayClient } from "@sparkray/sdk";

import { runCli, type CliDependencies } from "../src/cli/index.js";
import { formatBytes, type CliIo } from "../src/cli/io.js";

const API = "http://127.0.0.1:4021/api/v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

interface Harness {
  calls: Call[];
  stdout: string[];
  stderr: string[];
  run: (...args: string[]) => Promise<number>;
}

function harness(
  responses: Array<Response | ((call: Call) => Response)>,
  ioOverrides: Partial<CliIo> = {},
): Harness {
  const calls: Call[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const fetchImplementation: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body;
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    };
    calls.push(call);
    const next = responses.shift();
    assert.ok(next, `unexpected request to ${url}`);
    return Promise.resolve(typeof next === "function" ? next(call) : next);
  };
  const io: CliIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    stdinIsTTY: false,
    readStdin: () => Promise.resolve(""),
    confirm: () => Promise.resolve(false),
    env: {},
    ...ioOverrides,
  };
  const dependencies: CliDependencies = {
    io,
    createClient: (options) =>
      new SparkRayClient({
        ...options,
        apiKey: "sk_cli_assets",
        apiBaseUrl: API,
        serviceBaseUrl: "http://127.0.0.1:4021",
        fetch: fetchImplementation,
        maxRetries: 0,
      }),
  };
  return {
    calls,
    stdout,
    stderr,
    run: (...args) => runCli(["node", "sparkray", ...args], dependencies),
  };
}

function envelope(data: unknown): Response {
  return Response.json({
    code: 200,
    msg: "success",
    data,
    request_id: "req_cli_asset",
  });
}

function failure(status: number, reason?: string): Response {
  return Response.json(
    {
      code: status,
      msg: "refused by the asset library",
      request_id: "req_cli_fail",
      ...(reason === undefined ? {} : { data: { reason } }),
    },
    { status },
  );
}

function asset(id: string, name = "Hero portrait", bytes = 1843201, favorite = false) {
  return {
    favorite,
    model: "bytedance/seedream-5.0-pro/text-to-image",
    modelName: "Seedream 5.0 Pro",
    id,
    uri: `sparkray://a/${id}`,
    name,
    kind: "image",
    contentType: "image/png",
    bytes,
    source: "task_output",
    sourceId: "job_1",
    createdAt: "2026-10-11T08:20:11Z",
    updatedAt: "2026-10-11T08:20:11Z",
    previewUrl: "https://preview.example/private",
  };
}

function page(items: unknown[]) {
  return {
    items,
    usage: { count: items.length, bytes: 0 },
    limits: {
      maxCount: 1000,
      maxBytes: 1073741824,
      maxFileBytes: 104857600,
      nameMaxChars: 120,
    },
    nextCursor: null,
  };
}

void test("assets list sends the contract filters and prints the raw page with --json", async () => {
  const h = harness([envelope(page([asset("ast_1")]))]);
  const code = await h.run(
    "--json",
    "assets",
    "list",
    "--kind",
    "image",
    "--source",
    "task_output",
    "--search",
    "hero",
    "--model",
    "m/x",
    "--favorite",
    "--sort",
    "name",
  );
  assert.equal(code, 0);
  const url = new URL(h.calls[0]!.url);
  assert.equal(url.pathname, "/api/v1/assets");
  assert.equal(url.searchParams.get("kind"), "image");
  assert.equal(url.searchParams.get("source"), "task_output");
  assert.equal(url.searchParams.get("q"), "hero");
  assert.equal(url.searchParams.get("model"), "m/x");
  assert.equal(url.searchParams.get("favorite"), "true");
  assert.equal(url.searchParams.get("sort"), "name");
  assert.equal(url.searchParams.has("cursor"), false);
  assert.equal(url.searchParams.has("collectionId"), false);
  assert.equal((JSON.parse(h.stdout.join("")) as { items: unknown[] }).items.length, 1);
});

void test("assets list prints one line per asset, led by its reference", async () => {
  const h = harness([envelope(page([asset("ast_1"), asset("ast_2", "Logo", 900, true)]))]);
  assert.equal(await h.run("assets", "list"), 0);
  const out = h.stdout.join("");
  assert.match(out, /^sparkray:\/\/a\/ast_1 {2}image {2}1\.8 MB {2}Hero portrait$/m);
  assert.match(out, /^sparkray:\/\/a\/ast_2 {2}image {2}900 bytes {2}Logo {2}\(favorite\)$/m);
});

void test("assets list rejects a removed source or an unknown sort before any request", async () => {
  for (const args of [
    ["--source", "url"],
    ["--sort", "random"],
    ["--kind", "text"],
  ]) {
    const h = harness([]);
    assert.equal(await h.run("assets", "list", ...args), 2);
    assert.equal(h.calls.length, 0);
  }
});

void test("removed asset commands and flags are gone", async () => {
  for (const args of [
    ["characters", "list"],
    ["assets", "list", "--folder", "col_1"],
    ["assets", "save", "--url", "https://example.com/a.png"],
  ]) {
    const h = harness([]);
    assert.equal(await h.run(...args), 2, args.join(" "));
    assert.equal(h.calls.length, 0);
  }
});

void test("assets save --task sends task_output with the key and an Idempotency-Key", async () => {
  const h = harness([envelope(asset("ast_9"))]);
  assert.equal(
    await h.run("assets", "save", "--task", "sr_1", "--key", "out/0.png", "--name", "Hero"),
    0,
  );
  const call = h.calls[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${API}/assets`);
  assert.deepEqual(call.body, {
    source: "task_output",
    taskId: "sr_1",
    key: "out/0.png",
    name: "Hero",
  });
  assert.match(call.headers.get("idempotency-key") ?? "", UUID);
  assert.match(h.stdout.join(""), /Saved: sparkray:\/\/a\/ast_9/);
});

void test("assets save --file-id sends an upload source", async () => {
  const h = harness([envelope(asset("ast_3"))]);
  assert.equal(await h.run("assets", "save", "--file-id", "fil_1", "--idempotency-key", "k1"), 0);
  assert.deepEqual(h.calls[0]!.body, { source: "upload", fileId: "fil_1" });
  assert.equal(h.calls[0]!.headers.get("idempotency-key"), "k1");
});

void test("assets save needs exactly one source and fails before any request", async () => {
  for (const args of [
    [],
    ["--task", "sr_1", "--file-id", "fil_1"],
    ["--file-id", "fil_1", "--key", "k"],
  ]) {
    const h = harness([]);
    assert.equal(await h.run("assets", "save", ...args), 2);
    assert.equal(h.calls.length, 0);
  }
});

void test("assets save --file uploads the file and saves it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sparkray-cli-asset-"));
  try {
    const file = join(dir, "hero.png");
    await writeFile(file, Buffer.from([1, 2, 3]));
    const h = harness([
      envelope({
        fileId: "fil_7",
        key: "k",
        uploadUrl: "http://127.0.0.1:4021/put",
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        expiresAt: "2026-12-13T00:00:00Z",
        maxBytes: 100,
      }),
      new Response(null, { status: 200 }),
      envelope({
        fileId: "fil_7",
        status: "ready",
        bytes: 3,
        contentType: "image/png",
        uri: "sparkray://f/fil_7",
        expiresAt: "2026-12-13T00:00:00Z",
      }),
      envelope(asset("ast_7", "hero.png", 3)),
    ]);
    assert.equal(await h.run("assets", "save", "--file", file), 0);
    assert.equal(h.calls[1]!.method, "PUT");
    assert.equal(h.calls[1]!.headers.get("authorization"), null);
    assert.deepEqual(h.calls[3]!.body, {
      source: "upload",
      fileId: "fil_7",
      name: "hero.png",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("assets get and rename address the right routes", async () => {
  const h = harness([envelope(asset("ast_1")), envelope(asset("ast_1", "New"))]);
  assert.equal(await h.run("--json", "assets", "get", "sparkray://a/ast_1"), 0);
  assert.equal(await h.run("--json", "assets", "rename", "ast_1", "New"), 0);
  assert.equal(h.calls[0]!.url, `${API}/assets/ast_1`);
  assert.equal(h.calls[1]!.method, "PATCH");
  assert.deepEqual(h.calls[1]!.body, { name: "New" });
});

void test("assets favorite and unfavorite send only the favorite flag", async () => {
  const h = harness([envelope(asset("ast_1", "A", 10, true)), envelope(asset("ast_1"))]);
  assert.equal(await h.run("assets", "favorite", "ast_1"), 0);
  assert.equal(await h.run("assets", "unfavorite", "ast_1"), 0);
  assert.deepEqual(h.calls[0]!.body, { favorite: true });
  assert.deepEqual(h.calls[1]!.body, { favorite: false });
  assert.match(h.stdout.join(""), /Marked as a favorite/);
});

void test("assets delete needs a confirmation and sends nothing without one", async () => {
  const refused = harness([]);
  assert.equal(await refused.run("assets", "delete", "ast_1"), 2);
  assert.equal(refused.calls.length, 0);
  assert.match(refused.stderr.join(""), /needs an interactive confirmation or --yes/);

  const declined = harness([], {
    stdinIsTTY: true,
    confirm: () => Promise.resolve(false),
  });
  assert.equal(await declined.run("assets", "delete", "ast_1"), 5);
  assert.equal(declined.calls.length, 0);

  const confirmed = harness([envelope({ id: "ast_1", deleted: true })]);
  assert.equal(await confirmed.run("--json", "assets", "delete", "ast_1", "--yes"), 0);
  assert.equal(confirmed.calls[0]?.method, "DELETE");
  assert.deepEqual(JSON.parse(confirmed.stdout.join("")), {
    id: "ast_1",
    deleted: true,
  });
});

void test("a refusal's reason reaches --json output; a 404 on an asset gets the asset hint", async () => {
  const full = harness([failure(400, "LIBRARY_FULL")]);
  assert.equal(await full.run("--json", "assets", "save", "--file-id", "fil_1"), 1);
  const details = JSON.parse(full.stderr.join("")) as Record<string, unknown>;
  assert.equal(details.reason, "LIBRARY_FULL");
  assert.equal(details.requestId, "req_cli_fail");

  const missing = harness([failure(404)]);
  assert.equal(await missing.run("assets", "get", "ast_404"), 7);
  assert.match(missing.stderr.join(""), /Next: check the asset id/);
});

void test("bytes print in the binary units the asset API counts in", () => {
  assert.equal(formatBytes(1), "1 byte");
  assert.equal(formatBytes(1023), "1023 bytes");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1843201), "1.8 MB");
  assert.equal(formatBytes(524288000), "500 MB");
});

void test("files import and Library V2 commands return unwrapped JSON", async () => {
  const data = [{ uri: "sparkray://f/fil_1" }, { bytes: 7 }, { items: [] }, { id: "ent_1" }];
  const h = harness(data.map(envelope));
  assert.equal(await h.run("files", "import", "https://example.com/file.mp4", "--json"), 0);
  assert.equal(await h.run("assets", "usage", "--json"), 0);
  assert.equal(await h.run("assets", "characters", "list", "--limit", "3", "--cursor", "a+b", "--json"), 0);
  assert.equal(await h.run("assets", "characters", "get", "ent_1", "--json"), 0);
  assert.deepEqual(h.stdout.map(value => JSON.parse(value)), data);
  assert.deepEqual(h.calls.map(c => c.url), [
    `${API}/files/import`, `${API}/assets/usage`, `${API}/assets/entities?kind=character&cursor=a%2Bb&limit=3`, `${API}/assets/entities/ent_1`,
  ]);
  assert.deepEqual(h.calls[0]?.body, { url: "https://example.com/file.mp4" });
});

void test("prompt enhance only spends with approval and exposes the USD result", async () => {
  const h = harness([envelope({ available: true, maxCostUsd: "0.006" }), envelope({ prompt: "sunset", costUsd: "0.001" })]);
  assert.notEqual(await h.run("prompt", "enhance", "sun", "--json"), 0);
  assert.equal(h.calls.length, 0);
  assert.equal(await h.run("prompt", "enhance", "sun", "--task-type", "text-to-image",
    "--approach", "polish", "--look", "anime", "--max-cost", "0.01", "--json"), 0);
  assert.equal(h.calls[1]?.url, `${API}/prompts/enhance`);
  assert.deepEqual(h.calls[1]?.body, { prompt: "sun", task: "text-to-image", approach: "polish", look: "anime" });
  assert.equal(JSON.parse(h.stdout.at(-1)!).costUsd, "0.001");
});

void test("prompt enhance blocks a reservation above the script budget", async () => {
  const h = harness([envelope({ available: true, maxCostUsd: "0.006" })]);
  assert.notEqual(await h.run("prompt", "enhance", "sun", "--max-cost", "0.005"), 0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.method, "GET");
  assert.equal(h.calls[0]?.headers.has("Authorization"), false);
});

void test("a failed prompt enhance shows the key it was sent with", async () => {
  const offer = () => envelope({ available: true, maxCostUsd: "0.006" });
  const lost = () => {
    throw new TypeError("fetch failed");
  };
  const refused = (status: number, code: number, msg: string, reason: string) =>
    Response.json({ code, msg, data: { reason } }, { status });

  const h = harness([offer(), lost, offer(), lost]);
  assert.notEqual(await h.run("prompt", "enhance", "sun", "--max-cost", "0.01", "--json"), 0);
  const report = JSON.parse(h.stderr.at(-1)!);
  const sent = h.calls[1]!.headers.get("idempotency-key");
  assert.ok(sent);
  assert.equal(report.idempotencyKey, sent);
  assert.equal(report.outcomeUnknown, true);

  h.stderr.length = 0;
  assert.notEqual(await h.run("prompt", "enhance", "sun", "--max-cost", "0.01"), 0);
  const next = h.calls[3]!.headers.get("idempotency-key")!;
  assert.notEqual(next, sent);
  assert.match(h.stderr.join(""), new RegExp(`Idempotency-Key: ${next}\\n.*reuse --idempotency-key ${next}\\.`));

  // Nothing was charged, and this key can only answer 409 from now on.
  const failed = harness([
    offer(),
    refused(503, 50302, "Prompt enhancement failed. You were not charged.", "ENHANCEMENT_FAILED"),
    offer(),
    refused(409, 40900, "request does not match the saved operation", "CONFLICT"),
    offer(),
    refused(409, 40900, "request does not match the saved operation", "CONFLICT"),
  ]);
  const again = ["prompt", "enhance", "sun", "--max-cost", "0.01", "--idempotency-key", "rewrite-1"];
  assert.notEqual(await failed.run(...again), 0);
  assert.match(failed.stderr.join(""), /You were not charged.*Idempotency-Key: rewrite-1\n/s);
  assert.doesNotMatch(failed.stderr.join(""), /reuse --idempotency-key/);
  failed.stderr.length = 0;
  assert.notEqual(await failed.run(...again), 0);
  assert.match(failed.stderr.join(""), /still running, or it failed without a charge/);
  assert.doesNotMatch(failed.stderr.join(""), /sparkray get/);
  // The first rewrite may still finish and be charged, so a 409 settles nothing.
  assert.notEqual(await failed.run(...again, "--json"), 0);
  const conflict = JSON.parse(failed.stderr.at(-1)!);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.outcomeUnknown, true);
  assert.equal(conflict.idempotencyKey, "rewrite-1");
});
