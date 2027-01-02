import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { EXIT, runCli } from "../src/cli/program.js";
import type { CliIo } from "../src/cli/io.js";

const apiKey = "sk-sr-fixture_private";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const model = "example/voice/speech-to-text";
const receipt = { id: "del_new", eventType: "task.failed", status: "queued" };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "sr-submission-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "recording.mp3");
  await writeFile(file, "ID3\x00sample");
  const audio = ["audio", "transcribe", file, "--model", model];
  const replay = ["webhooks", "replay", "del_1"];
  const env: NodeJS.ProcessEnv = { SPARKRAY_CONFIG_DIR: dir, SPARKRAY_API_KEY: apiKey };
  async function run(args: string[], response?: Response) {
    const calls: Request[] = [];
    let stdout = "",
      stderr = "";
    const io: CliIo = {
      env,
      stdout: (line) => {
        stdout += line;
      },
      stderr: (line) => {
        stderr += line;
      },
      stdinIsTTY: false,
      confirm: async () => false,
      readStdin: async () => "",
    };
    const exit = await runCli(["node", "sparkray", ...args], {
      io,
      fetch: async (url, init) => {
        calls.push(new Request(url, init));
        if (!response) throw new Error("network failure " + apiKey);
        return response;
      },
    });
    assert.ok(!(stdout + stderr).includes(apiKey));
    for (const request of calls) {
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("Authorization"), "Bearer " + apiKey);
      assert.equal(request.redirect, "error");
    }
    return { stdout, stderr, exit, calls };
  }
  return { dir, file, audio, replay, env, run };
}

void test("transcribe sends a single multipart recording with model, language, prompt and key", async (t) => {
  const { audio, run } = await fixture(t);
  const result = await run(
    [
      ...audio,
      "--language",
      "en",
      "--prompt",
      "SparkRay",
      "--idempotency-key",
      "recording-1",
      "--json",
    ],
    Response.json({ text: "Hello." }),
  );
  assert.equal(result.exit, EXIT.OK);
  assert.equal(result.calls.length, 1);
  const req = result.calls[0]!;
  assert.equal(req.url, "https://api.sparkray.ai/v1/audio/transcriptions");
  assert.equal(req.headers.get("Idempotency-Key"), "recording-1");
  assert.match(req.headers.get("content-type")!, /^multipart\/form-data; boundary=/);
  const form = await req.formData();
  const file = form.get("file") as File;
  assert.equal(file.name, "recording.mp3");
  assert.equal(await file.text(), "ID3\x00sample");
  form.delete("file");
  assert.deepEqual(Object.fromEntries(form), {
    model,
    language: "en",
    prompt: "SparkRay",
    response_format: "json",
  });
  assert.deepEqual(JSON.parse(result.stdout), { text: "Hello.", idempotencyKey: "recording-1" });
  assert.equal(result.stderr, "");
});

void test("text output preserves the transcript in a private file and reports a reusable key", async (t) => {
  const { audio, dir, run } = await fixture(t);
  const out = join(dir, "transcript.txt");
  const text = "Line 1\n第二行";
  const result = await run([...audio, "--format", "text", "--out", out], new Response(text));
  assert.equal(result.exit, EXIT.OK);
  const req = result.calls[0]!;
  const key = req.headers.get("Idempotency-Key")!;
  assert.match(key, uuid);
  assert.equal(result.stdout, text + "\n");
  assert.equal(result.stderr, `Idempotency-Key: ${key}\n`);
  assert.equal(await readFile(out, "utf8"), text);
  if (process.platform !== "win32") assert.equal((await stat(out)).mode & 0o777, 0o600);
  const form = await req.formData();
  assert.equal(form.get("response_format"), "text");
  assert.ok(!form.has("language") && !form.has("prompt"));
});

void test("25 MiB is accepted and --json works with a plain text API response", async (t) => {
  const { audio, file, run } = await fixture(t);
  await truncate(file, 25 * 1024 * 1024);
  const result = await run([...audio, "--format", "text", "--json"], new Response("hello"));
  assert.equal(result.exit, EXIT.OK);
  assert.equal(JSON.parse(result.stdout).text, "hello");
  assert.equal(result.calls.length, 1);
});

void test("oversize, empty, non-file and missing inputs fail before HTTP", async (t) => {
  const { audio, dir, file, run } = await fixture(t);
  await truncate(file, 25 * 1024 * 1024 + 1);
  const result = await run(audio);
  assert.equal(result.exit, EXIT.USAGE);
  assert.match(result.stderr, /25 MiB/);
  assert.equal(result.calls.length, 0);
  await truncate(file, 0);
  for (const path of [file, dir, join(dir, "missing.mp3")]) {
    const invalid = await run(["audio", "transcribe", path, "--model", model]);
    assert.equal(invalid.exit, EXIT.USAGE);
    assert.match(invalid.stderr, /recording/i);
    assert.equal(invalid.calls.length, 0);
  }
});

void test("invalid format, missing model and unsafe output paths never submit paid work", async (t) => {
  const { audio, file, run } = await fixture(t);
  for (const args of [
    audio.slice(0, 3),
    [...audio, "--format", "srt"],
    [...audio, "--out", file],
    [...audio, "--out", join(file, "x")],
  ]) {
    const result = await run(args);
    assert.equal(result.exit, EXIT.USAGE);
    assert.equal(result.calls.length, 0);
  }
  assert.equal(await readFile(file, "utf8"), "ID3\x00sample");
});

void test("transcription_pending returns the original key and task without retrying", async (t) => {
  const { audio, run } = await fixture(t);
  for (const flags of [[], ["--json"]]) {
    const result = await run(
      [...audio, ...flags, "--max-retries", "5"],
      Response.json(
        { error: { code: "transcription_pending", message: apiKey } },
        { status: 504, headers: { "X-SparkRay-Task-Id": "sr_pending" } },
      ),
    );
    assert.equal(result.calls.length, 1);
    assert.equal(result.exit, EXIT.ERROR);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /still processing/);
    assert.match(result.stderr, /sparkray wait sr_pending/);
    assert.doesNotMatch(result.stderr, /retry with backoff/i);
    const key = result.calls[0]!.headers.get("Idempotency-Key");
    assert.ok(result.stderr.includes(key!));
    if (flags.length) {
      const error = JSON.parse(result.stderr);
      assert.equal(error.status, 504);
      assert.equal(error.code, "transcription_pending");
      assert.equal(error.idempotencyKey, key);
    }
  }
});

void test("a pending text request without a task ID keeps the request ID and writes no file", async (t) => {
  const { audio, dir, run } = await fixture(t);
  const out = join(dir, "pending.txt");
  const result = await run(
    [...audio, "--format", "text", "--out", out, "--json"],
    Response.json(
      { error: { code: "transcription_pending" } },
      { status: 504, headers: { "X-SparkRay-Request-Id": "req_pending" } },
    ),
  );
  assert.equal(result.exit, EXIT.ERROR);
  assert.equal(result.calls.length, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.requestId, "req_pending");
  assert.equal(error.taskId, undefined);
  assert.match(error.error, /sparkray list/);
  await assert.rejects(stat(out), { code: "ENOENT" });
});

void test("replay encodes one delivery segment and returns only the new receipt and supplied key", async (t) => {
  const { run } = await fixture(t);
  const result = await run(
    ["webhooks", "replay", "old/a b?#", "--idempotency-key", "once", "--json"],
    Response.json({ code: 200, data: { ...receipt, other: apiKey } }),
  );
  assert.equal(result.exit, EXIT.OK);
  assert.equal(result.calls.length, 1);
  const req = result.calls[0]!;
  assert.equal(
    req.url,
    "https://api.sparkray.ai/api/v1/webhooks/deliveries/old%2Fa%20b%3F%23/replay",
  );
  assert.equal(req.headers.get("Idempotency-Key"), "once");
  assert.deepEqual(JSON.parse(result.stdout), { ...receipt, idempotencyKey: "once" });
});

void test("replay prints generated UUIDv4 in human and JSON modes, honoring saved configuration", async (t) => {
  const { run, env, dir, replay } = await fixture(t);
  delete env.SPARKRAY_API_KEY;
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({ apiKey, apiBaseUrl: "https://example.test/proxy/api/v1/" }),
  );
  for (const flags of [[], ["--json"]]) {
    const result = await run([...replay, ...flags], Response.json({ code: 200, data: receipt }));
    assert.equal(result.exit, EXIT.OK);
    const req = result.calls[0]!;
    assert.equal(req.url, "https://example.test/proxy/api/v1/webhooks/deliveries/del_1/replay");
    const key = req.headers.get("Idempotency-Key")!;
    assert.match(key, uuid);
    if (flags.length)
      assert.deepEqual(JSON.parse(result.stdout), { ...receipt, idempotencyKey: key });
    else
      for (const value of [...Object.values(receipt), key])
        assert.ok(result.stdout.includes(value));
  }
});

for (const [status, exit, message] of [
  [404, EXIT.NOT_FOUND, /delivery not found/i],
  [409, EXIT.ERROR, /replay conflict/i],
] as const) {
  void test(`replay HTTP ${status} reports a safe actionable error without resending`, async (t) => {
    const { run, replay } = await fixture(t);
    for (const flags of [[], ["--json"]]) {
      const result = await run(
        [...replay, ...flags],
        Response.json({ code: status, msg: apiKey }, { status }),
      );
      assert.equal(result.exit, exit);
      assert.equal(result.calls.length, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      if (flags.length) assert.equal(JSON.parse(result.stderr).status, status);
    }
  });
}

void test("invalid or secret keys, dot segments, insecure origins and missing credentials fail locally", async (t) => {
  const { run, replay, env } = await fixture(t);
  for (const args of [
    ["webhooks", "replay", ".."],
    [...replay, "--api-base-url", "http://example.test"],
    ...["", "x".repeat(256), apiKey, "abc\nxyz"].map((key) => [
      ...replay,
      "--idempotency-key",
      key,
    ]),
  ]) {
    const result = await run(args);
    assert.equal(result.exit, EXIT.USAGE);
    assert.equal(result.calls.length, 0);
  }
  delete env.SPARKRAY_API_KEY;
  const result = await run(replay);
  assert.equal(result.exit, EXIT.AUTH);
  assert.equal(result.calls.length, 0);
});

void test("unclear responses never leak secrets, report success or trigger another POST", async (t) => {
  const { run, audio, replay } = await fixture(t);
  for (const args of [audio, replay]) {
    for (const response of [
      undefined,
      new Response("invalid"),
      Response.json({ text: apiKey, data: { ...receipt, id: apiKey } }),
    ]) {
      const result = await run([...args, "--json"], response);
      assert.equal(result.exit, response ? EXIT.ERROR : EXIT.NETWORK);
      assert.equal(result.calls.length, 1);
      assert.equal(result.stdout, "");
      assert.equal(
        JSON.parse(result.stderr).idempotencyKey,
        result.calls[0]!.headers.get("Idempotency-Key"),
      );
    }
  }
});

void test("a 403 about the account does not ask for another key permission", async (t) => {
  const { audio, replay, run } = await fixture(t);
  for (const [args, body, advice] of [
    [
      audio,
      { error: { code: "forbidden", message: "This model isn't available on this account." } },
      /This account cannot use this model\./,
    ],
    [replay, { code: 40310, msg: "Please verify your email." }, /Verify your account's email address first\./],
  ] as const) {
    const result = await run([...args], Response.json(body, { status: 403 }));
    assert.equal(result.exit, EXIT.AUTH);
    assert.equal(result.calls.length, 1);
    assert.match(result.stderr, advice);
    assert.doesNotMatch(result.stderr, /permission/);
  }
  const missing = await run(audio, Response.json({ error: { code: "forbidden" } }, { status: 403 }));
  assert.match(missing.stderr, /run_models permission/);
});
