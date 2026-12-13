import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCli, type CliDependencies } from "../src/cli/index.js";
import type { CliIo } from "../src/cli/io.js";
import { SparkRayClient } from "@sparkray/sdk";

interface CapturedIo {
  io: CliIo;
  stdout: string[];
  stderr: string[];
}

function captureIo(overrides: Partial<CliIo> = {}): CapturedIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      stdinIsTTY: false,
      readStdin: () => Promise.resolve(""),
      confirm: () => Promise.resolve(false),
      env: {},
      ...overrides,
    },
  };
}

function dependencies(io: CliIo, fetchImplementation: typeof fetch): CliDependencies {
  return {
    io,
    createClient: (options) =>
      new SparkRayClient({
        ...options,
        apiKey: "sk_cli_secret",
        apiBaseUrl: "http://127.0.0.1:4020/api/v1",
        serviceBaseUrl: "http://127.0.0.1:4020",
        fetch: fetchImplementation,
        maxRetries: 0,
      }),
  };
}

void test("help exposes environment-based authentication without an API-key flag", async () => {
  const captured = captureIo();
  const code = await runCli(["node", "sparkray", "--help"], {
    io: captured.io,
  });

  assert.equal(code, 0);
  const help = captured.stdout.join("");
  assert.match(help, /Official CLI/);
  assert.equal(help.includes("--api-key"), false);
});

void test("usage sends only the current key's date query and keeps USD precision", async () => {
  const captured = captureIo();
  const urls: string[] = [];
  const code = await runCli(
    ["node", "sparkray", "--json", "usage", "--from", "2026-09-01", "--to", "2026-09-02"],
    dependencies(captured.io, (input) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(
        Response.json({
          code: 200,
          msg: "success",
          request_id: "req_usage",
          data: {
            currency: "USD",
            totalSpend: "0.000000001",
            totalCalls: 1,
            days: [],
            models: [],
          },
        }),
      );
    }),
  );
  assert.equal(code, 0);
  assert.deepEqual(urls, ["http://127.0.0.1:4020/api/v1/usage?from=2026-09-01&to=2026-09-02"]);
  const result = JSON.parse(captured.stdout.join("")) as { totalSpend: string };
  assert.equal(result.totalSpend, "0.000000001");
});

void test("documentation search uses verified first-party URLs without API access", async () => {
  const captured = captureIo();
  const code = await runCli(["node", "sparkray", "--json", "docs", "search", "webhook"], {
    io: captured.io,
    createClient: () => {
      throw new Error("docs search must not create an API client");
    },
  });

  assert.equal(code, 0);
  const result = JSON.parse(captured.stdout.join("")) as Array<{
    slug: string;
    url: string;
  }>;
  assert.equal(result[0]?.slug, "webhooks");
  assert.equal(result[0]?.url, "https://sparkray.ai/docs/webhooks");
});

void test("on the public surface, status reads an absent /readyz as usable and prints one sentence", async () => {
  const captured = captureIo();
  const responses: Record<string, Response> = {
    "/healthz": new Response('{"status":"ok"}', { status: 200 }),
    "/readyz": new Response("404 page not found", { status: 404 }),
  };
  const mockFetch: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    const path = new URL(url).pathname;
    return Promise.resolve(responses[path]!.clone());
  };

  const code = await runCli(
    ["node", "sparkray", "--service-base-url", "http://127.0.0.1:4020", "status"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 0);
  const output = captured.stdout.join("");
  assert.match(output, /^SparkRay is reachable — 127\.0\.0\.1:4020 answered in \d+ ms\.\n$/);
  // This was the most prominent line in the four lines of raw JSON, and the one that turned people
  // away.
  assert.equal(output.includes("operational"), false);
});

void test("a 403 is reported as a refused origin rather than an outage, and does not point at the status page", async () => {
  // A colleague reviewing this hit a 403 on their own machine: a direct connection failed and only
  // the system proxy worked - meaning what was refused was the request's origin, not the service.
  // This message used to say "SparkRay is not healthy" and link to the status page, so people went
  // and looked at a status page that was entirely green, and got stuck with nowhere left to look.
  //
  // That is a signal pointing the wrong way - more expensive than no signal at all, because it
  // consumes the time budget for investigating.
  for (const status of [403, 451]) {
    const captured = captureIo();
    const responses: Record<string, Response> = {
      "/healthz": new Response("blocked", { status }),
      "/readyz": new Response("blocked", { status }),
    };
    const mockFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const path = new URL(url).pathname;
      return Promise.resolve(responses[path]!.clone());
    };

    // Note that the status command always returns 0, whether or not the service is usable, so the
    // exit code is not asserted here - that is a separate design question and out of scope.
    await runCli(
      ["node", "sparkray", "--service-base-url", "http://127.0.0.1:4020", "status"],
      dependencies(captured.io, mockFetch),
    );

    const output = captured.stdout.join("") + captured.stderr.join("");
    assert.match(
      output,
      /refused this request/,
      `HTTP ${status} did not say the origin was refused`,
    );
    assert.match(output, /proxy|region/, `HTTP ${status} did not say what to check`);
    assert.equal(
      output.includes("status.sparkray.ai"),
      false,
      `HTTP ${status} pointed at the status page, where everything is green`,
    );
    assert.equal(
      output.includes("not healthy"),
      false,
      `HTTP ${status} was described as an outage when the real cause is the request origin`,
    );
  }
});

void test("status --json preserves the probe structure unchanged", async () => {
  const captured = captureIo();
  const responses: Record<string, Response> = {
    "/healthz": new Response('{"status":"ok"}', { status: 200 }),
    "/readyz": new Response("404 page not found", { status: 404 }),
  };
  const mockFetch: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    return Promise.resolve(responses[new URL(url).pathname]!.clone());
  };

  const code = await runCli(
    ["node", "sparkray", "--json", "status"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 0);
  const status = JSON.parse(captured.stdout.join("")) as {
    operational: boolean;
    readiness: { path: string; status: number };
    health: { path: string };
    checkedAt: string;
  };
  assert.equal(status.operational, true);
  assert.equal(status.health.path, "/healthz");
  assert.equal(status.readiness.path, "/readyz");
  assert.equal(status.readiness.status, 404);
  assert.equal(typeof status.checkedAt, "string");
});

void test("when genuinely unreachable, status names who failed to answer", async () => {
  const captured = captureIo();
  const mockFetch: typeof fetch = () => Promise.reject(new Error("connect ECONNREFUSED"));

  const code = await runCli(
    ["node", "sparkray", "--service-base-url", "http://127.0.0.1:4020", "status"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 0);
  const output = captured.stdout.join("");
  assert.match(output, /could not be reached/);
  assert.match(output, /127\.0\.0\.1:4020/);
  assert.match(output, /SPARKRAY_SERVICE_BASE_URL/);
});

void test("docs search says so when nothing matches, still exits 0, and still prints an empty array under --json", async () => {
  const noClient: CliDependencies["createClient"] = () => {
    throw new Error("docs search must not create an API client");
  };
  const human = captureIo();
  assert.equal(
    await runCli(["node", "sparkray", "docs", "search", "zzqxvw"], {
      io: human.io,
      createClient: noClient,
    }),
    0,
  );
  assert.match(human.stdout.join(""), /No documentation matched "zzqxvw"/);

  const json = captureIo();
  assert.equal(
    await runCli(["node", "sparkray", "--json", "docs", "search", "zzqxvw"], {
      io: json.io,
      createClient: noClient,
    }),
    0,
  );
  assert.deepEqual(JSON.parse(json.stdout.join("")), []);
});

// -- Restored from the 0.1 suite: help and input handling ----------------------------------------

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/** A usable quote in the job envelope: only the quote fields the API contract defines. */
function quoteResponse(): Response {
  return Response.json({
    code: 200,
    msg: "success",
    request_id: "req_quote",
    data: {
      serverTime: "2026-12-12T00:00:00Z",
      model: "provider/model",
      amountUsd: "0.10",
      amount: "0.10",
      currency: "USD",
      unit: "per_request",
      quantity: "1",
      priceType: "estimate",
    },
  });
}

void test("task-create help does not require a content-mode flag", async () => {
  // `tasks create` became `run`; `quote` takes the same input.
  for (const command of ["run", "quote"]) {
    const captured = captureIo();
    const code = await runCli(["node", "sparkray", command, "--help"], {
      io: captured.io,
    });

    assert.equal(code, 0, command);
    // commander wraps option descriptions to the terminal width, so flatten the whitespace before
    // asserting - otherwise this measures the layout rather than the wording.
    const help = captured.stdout.join("").replace(/\s+/g, " ");
    assert.match(help, /--input/, `${command} help is not the command's help`);
    assert.equal(help.includes("--mature"), false, command);
  }
});

void test("task creation without an input flag fails before the billable confirmation", async () => {
  const prompts: string[] = [];
  const captured = captureIo({
    stdinIsTTY: true,
    confirm: (message) => {
      prompts.push(message);
      return Promise.resolve(true);
    },
  });
  let called = false;
  const mockFetch: typeof fetch = () => {
    called = true;
    return Promise.resolve(
      Response.json({ code: 500, msg: "unexpected", request_id: "req" }, { status: 500 }),
    );
  };

  const code = await runCli(
    ["node", "sparkray", "run", "provider/model", "--max-cost", "1", "--yes"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 2);
  assert.equal(called, false);
  assert.deepEqual(prompts, []);
  const stderr = captured.stderr.join("");
  assert.match(stderr, /model input is required/);
  // Every way to pass the input is named: inline JSON, a file, and stdin.
  assert.match(stderr, /--input '<json object>'/);
  assert.match(stderr, /--input @file\.json/);
  assert.match(stderr, /--input - to read stdin/);
});

void test("--input-file and stdin strip the UTF-8 BOM written by Windows PowerShell", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sparkray-cli-bom-"));
  try {
    const inputPath = join(directory, "input.json");
    await writeFile(inputPath, '\uFEFF{"prompt":"hello"}', "utf8");
    const bodies: string[] = [];
    const mockFetch: typeof fetch = (input, init) => {
      assert.match(urlOf(input), /\/api\/v1\/jobs\/quote$/);
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return Promise.resolve(quoteResponse());
    };

    const stdinBom = () => Promise.resolve('\uFEFF{"prompt":"hello"}');
    const runs: Array<[string[], Partial<CliIo>]> = [
      [["--input-file", inputPath], {}],
      [["--input-file", "-"], { readStdin: stdinBom }],
      [["--input", `@${inputPath}`], {}],
      [["--input", "-"], { readStdin: stdinBom }],
    ];
    for (const [flags, overrides] of runs) {
      const captured = captureIo(overrides);
      const code = await runCli(
        ["node", "sparkray", "--json", "quote", "provider/model", ...flags],
        dependencies(captured.io, mockFetch),
      );
      assert.equal(code, 0, `${flags.join(" ")}: ${captured.stderr.join("")}`);
    }

    assert.equal(bodies.length, runs.length);
    for (const body of bodies) {
      assert.deepEqual((JSON.parse(body) as { input: unknown }).input, { prompt: "hello" });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// -- Restored from the 0.1 suite: errors and next-step advice ------------------------------------

/** A `/v1/*` error body, as the API contract defines it; the request ID travels in the header. */
function unifiedError(
  status: number,
  type: string,
  code: string,
  message: string,
  requestId: string,
): Response {
  return Response.json(
    { error: { message, type, code, param: null } },
    { status, headers: { "X-SparkRay-Request-Id": requestId } },
  );
}

void test("JSON command errors include the request ID and never echo the API key", async () => {
  // Both dialects: `get` reads the unified route, `models get` the job envelope.
  const cases: Array<[string[], Response]> = [
    [
      ["get", "sr_missing"],
      unifiedError(404, "invalid_request_error", "not_found", "not found", "req_missing"),
    ],
    [
      ["models", "get", "provider/missing"],
      Response.json({ code: 404, msg: "not found", request_id: "req_missing" }, { status: 404 }),
    ],
  ];
  for (const [args, response] of cases) {
    const captured = captureIo();
    const code = await runCli(
      ["node", "sparkray", "--json", ...args],
      dependencies(captured.io, () => Promise.resolve(response)),
    );

    assert.equal(code, 7, args.join(" "));
    const result = JSON.parse(captured.stderr.join("")) as Record<string, unknown>;
    assert.equal(result.requestId, "req_missing", args.join(" "));
    assert.equal(result.status, 404, args.join(" "));
    assert.equal(captured.stderr.join("").includes("sk_cli_secret"), false);
    assert.equal(captured.stdout.join("").includes("sk_cli_secret"), false);
  }
});

void test("a 401 adds a next step in the terminal after the server's message", async () => {
  const captured = captureIo({ env: { SPARKRAY_API_KEY: "sk-live-not-ours-0000" } });
  const mockFetch: typeof fetch = () =>
    Promise.resolve(
      Response.json(
        { code: 401, msg: "Credentials are invalid or expired", request_id: "req_401" },
        { status: 401 },
      ),
    );

  const code = await runCli(
    ["node", "sparkray", "models", "list"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 3);
  const stderr = captured.stderr.join("");
  assert.match(stderr, /Error: Credentials are invalid or expired \(request req_401\)/);
  assert.match(stderr, /Next: SPARKRAY_API_KEY starts with "sk-liv", not "sk-sr-"/);
  assert.match(stderr, /console\/keys/);
  // Only the first 6 characters are echoed; the key itself never reaches a terminal or a CI log.
  assert.equal(stderr.includes("sk-live-not-ours-0000"), false);
});

void test("with no key set, a 401 says plainly that the key is not exported", async () => {
  const captured = captureIo();
  const mockFetch: typeof fetch = () =>
    Promise.resolve(
      Response.json(
        { code: 401, msg: "Credentials are invalid or expired", request_id: "req_401" },
        { status: 401 },
      ),
    );

  const code = await runCli(
    ["node", "sparkray", "models", "list"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 3);
  assert.match(captured.stderr.join(""), /Next: SPARKRAY_API_KEY is not set in this shell\./);
});

void test("a 429 lifts Retry-After into the next-step advice", async () => {
  const captured = captureIo();
  const mockFetch: typeof fetch = () =>
    Promise.resolve(
      Response.json(
        { code: 429, msg: "Too many requests", request_id: "req_429" },
        { status: 429, headers: { "Retry-After": "7" } },
      ),
    );

  const code = await runCli(
    ["node", "sparkray", "models", "list"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 8);
  const stderr = captured.stderr.join("");
  assert.match(stderr, /Next: back off and retry in 7s \(Retry-After\)\./);
  assert.match(stderr, /per account/);
});

void test("error output under --json carries no prose advice", async () => {
  const captured = captureIo();
  const mockFetch: typeof fetch = () =>
    Promise.resolve(
      Response.json(
        { code: 401, msg: "Credentials are invalid or expired", request_id: "req_401" },
        { status: 401 },
      ),
    );

  const code = await runCli(
    ["node", "sparkray", "--json", "models", "list"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 3);
  const stderr = captured.stderr.join("");
  assert.equal(stderr.includes("Next:"), false);
  const details = JSON.parse(stderr) as { status: number; requestId: string };
  assert.equal(details.status, 401);
  assert.equal(details.requestId, "req_401");
});

void test("with SPARKRAY_API_KEY unset: no request goes out, the human form gets a Next line, and --json gets a type that states the reason", async () => {
  let called = false;
  const noKey = (io: CliIo): CliDependencies => ({
    io,
    createClient: (options) =>
      new SparkRayClient({
        ...options,
        // An empty string is treated like unset: the SDK trims it and never consults the host
        // environment.
        apiKey: "",
        apiBaseUrl: "http://127.0.0.1:4020/api/v1",
        fetch: () => {
          called = true;
          return Promise.resolve(Response.json({ code: 500, msg: "unexpected" }));
        },
        maxRetries: 0,
      }),
  });

  const human = captureIo();
  assert.equal(await runCli(["node", "sparkray", "models", "list"], noKey(human.io)), 3);
  const stderr = human.stderr.join("");
  assert.match(stderr, /Error: SPARKRAY_API_KEY is required/);
  assert.match(stderr, /Next: SPARKRAY_API_KEY is not set in this shell/);
  assert.match(stderr, /export SPARKRAY_API_KEY=/);
  assert.match(stderr, /console\/keys/);

  const json = captureIo();
  assert.equal(await runCli(["node", "sparkray", "--json", "balance"], noKey(json.io)), 3);
  const details = JSON.parse(json.stderr.join("")) as { type: string; error: string };
  assert.equal(details.type, "MissingApiKeyError");
  assert.match(details.error, /SPARKRAY_API_KEY/);
  assert.equal(json.stderr.join("").includes("Next:"), false);

  assert.equal(called, false);
});

void test("each 403 business code gets its own next step, and none of them is the allowlist one by mistake", async () => {
  // The API contract's 403 codes are 403, 40301 and 40302 on the job surface and
  // `permission_error` / `forbidden` on `/v1/*`; a refusal without either shape came from
  // something in between.
  const forbidden = (body: unknown, contentType = "application/json"): typeof fetch => {
    return () =>
      Promise.resolve(
        new Response(typeof body === "string" ? body : JSON.stringify(body), {
          status: 403,
          headers: { "Content-Type": contentType },
        }),
      );
  };
  // The exit code is 3 for SparkRay's own refusals; a refusal that did not come from SparkRay is an
  // unexpected reply (1), per the README's exit-code table.
  const cases: Array<[string, string[], typeof fetch, RegExp, boolean, number]> = [
    [
      "40301",
      ["models", "list"],
      forbidden({ code: 40301, msg: "Model not allowed", request_id: "req_3" }),
      /Next: this key may not call this model/,
      true,
      3,
    ],
    [
      "40302",
      ["models", "list"],
      forbidden({ code: 40302, msg: "IP not allowed", request_id: "req_4" }),
      /Next: this network address is not on the key's IP allowlist/,
      true,
      3,
    ],
    [
      "403",
      ["models", "list"],
      forbidden({ code: 403, msg: "Forbidden", request_id: "req_5" }),
      /Next: this key is not allowed to do that/,
      true,
      3,
    ],
    [
      "missing capability",
      ["get", "sr_x"],
      forbidden({
        error: { message: "forbidden", type: "permission_error", code: "forbidden", param: null },
      }),
      /Next: give this key the permission named above/,
      false,
      3,
    ],
    [
      "gateway",
      ["models", "list"],
      forbidden("<html><body>Access denied by corporate proxy</body></html>", "text/html"),
      /Next: this refusal did not come from SparkRay/,
      false,
      1,
    ],
  ];
  for (const [label, args, mockFetch, expected, mayNameAllowlist, exitCode] of cases) {
    const captured = captureIo({ env: { SPARKRAY_API_KEY: "sk-sr-test_0000" } });
    const code = await runCli(["node", "sparkray", ...args], dependencies(captured.io, mockFetch));
    assert.equal(code, exitCode, label);
    const stderr = captured.stderr.join("");
    assert.match(stderr, expected, `${label}: ${stderr}`);
    if (!mayNameAllowlist) {
      assert.equal(stderr.includes("allowlist"), false, `${label} pointed at the key allowlists`);
    }
    // A 403 is never a balance problem.
    assert.equal(/top up/i.test(stderr), false, `${label} suggested topping up`);
  }
});

// -- Restored from the 0.1 suite: task commands --------------------------------------------------

/** `POST /v1/tasks` accepted, per the API contract: HTTP 202, bare object, top-level taskId. */
function acceptedResponse(taskId: string): Response {
  return Response.json(
    {
      taskId,
      id: taskId,
      model: "provider/model",
      state: "queued",
      estimatedCost: "0.10",
      createdAt: "2026-12-12T00:00:00Z",
    },
    { status: 202, headers: { "X-SparkRay-Task-Id": taskId } },
  );
}

void test("confirmed task creation sends and returns the stable idempotency key", async () => {
  const captured = captureIo();
  let requestHeaders = new Headers();
  let requestBody = "";
  const mockFetch: typeof fetch = (input, init) => {
    if (urlOf(input).endsWith("/api/v1/jobs/quote")) return Promise.resolve(quoteResponse());
    assert.match(urlOf(input), /\/v1\/tasks$/);
    requestHeaders = new Headers(init?.headers);
    requestBody = typeof init?.body === "string" ? init.body : "";
    return Promise.resolve(acceptedResponse("sr_cli"));
  };

  const code = await runCli(
    [
      "node",
      "sparkray",
      "--json",
      "run",
      "provider/model",
      "--input-json",
      '{"prompt":"hello","futureField":true}',
      "--idempotency-key",
      "idem_cli",
      "--max-cost",
      "1",
      "--yes",
      "--no-wait",
    ],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 0, captured.stderr.join(""));
  assert.equal(requestHeaders.get("authorization"), "Bearer sk_cli_secret");
  assert.equal(requestHeaders.get("idempotency-key"), "idem_cli");
  // The quoted amount goes along as expectedCost; the API contract has no quote ID.
  assert.deepEqual(JSON.parse(requestBody), {
    model: "provider/model",
    input: { prompt: "hello", futureField: true },
    expectedCost: "0.10",
  });
  const result = JSON.parse(captured.stdout.join("")) as {
    accepted: { idempotencyKey: string; taskId: string; state: string; estimatedCost: string };
  };
  assert.equal(result.accepted.idempotencyKey, "idem_cli");
  assert.equal(result.accepted.taskId, "sr_cli");
  assert.equal(result.accepted.state, "queued");
  assert.equal(result.accepted.estimatedCost, "0.10");
  assert.match(captured.stderr.join(""), /Idempotency-Key: idem_cli/);
  assert.equal(captured.stdout.join("").includes("sk_cli_secret"), false);
  assert.equal(captured.stderr.join("").includes("sk_cli_secret"), false);
});

void test("tasks list passes filters and the cursor through, requests one page, and neither confirms spending nor fetches detail", async () => {
  const captured = captureIo({
    confirm: () => {
      throw new Error("a read-only listing must not confirm spending");
    },
  });
  const urls: string[] = [];
  const record = {
    taskId: "sr_1",
    model: "example/model/edit",
    state: "succeeded",
    cost: "0.000000001",
    settled: true,
    createdAt: "2026-09-02T00:00:00Z",
    contentState: "present",
  };
  const code = await runCli(
    [
      "node",
      "sparkray",
      "--json",
      "list",
      "--from",
      "2026-09-01",
      "--to",
      "2026-09-07",
      "--state",
      "succeeded",
      "--model",
      "example/model/edit",
      "--limit",
      "50",
      "--cursor",
      "opaque+/=",
    ],
    dependencies(captured.io, (input, init) => {
      urls.push(urlOf(input));
      assert.equal(init?.method, "GET");
      return Promise.resolve(
        Response.json({ object: "list", data: [record], has_more: true, next_cursor: "next+/=" }),
      );
    }),
  );
  assert.equal(code, 0, captured.stderr.join(""));
  assert.equal(urls.length, 1);
  const url = new URL(urls[0]!);
  assert.equal(url.pathname, "/v1/tasks");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    from: "2026-09-01",
    to: "2026-09-07",
    state: "succeeded",
    model: "example/model/edit",
    limit: "50",
    cursor: "opaque+/=",
  });
  assert.deepEqual(JSON.parse(captured.stdout.join("")), {
    items: [record],
    hasMore: true,
    nextCursor: "next+/=",
  });
});

void test("an unconfirmed purge sends no request at all", async () => {
  const captured = captureIo();
  let called = false;
  const mockFetch: typeof fetch = () => {
    called = true;
    return Promise.resolve(Response.json({}, { status: 200 }));
  };

  // A non-interactive terminal with no --yes: refuse outright.
  const closed = await runCli(
    ["node", "sparkray", "purge", "sr_purge"],
    dependencies(captured.io, mockFetch),
  );
  assert.equal(closed, 2);
  assert.equal(called, false);
  assert.match(
    captured.stderr.join(""),
    /destructive command needs an interactive confirmation or --yes/,
  );

  // An interactive terminal where the user answers no: again, no request goes out.
  const declined = captureIo({ stdinIsTTY: true, confirm: () => Promise.resolve(false) });
  const declinedCode = await runCli(
    ["node", "sparkray", "purge", "sr_purge"],
    dependencies(declined.io, mockFetch),
  );
  assert.equal(declinedCode, 5);
  assert.equal(called, false);
  assert.match(declined.stderr.join(""), /operation canceled; nothing was changed/);
});

/** What purge destroys and what it keeps, in the API contract's words. */
const PURGE_SCOPE = "inputs and outputs";

void test("a confirmed purge states plainly that the billing records are kept", async () => {
  const prompts: string[] = [];
  const captured = captureIo({
    stdinIsTTY: true,
    confirm: (message) => {
      prompts.push(message);
      return Promise.resolve(true);
    },
  });
  const calls: string[] = [];
  const mockFetch: typeof fetch = (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(urlOf(input)).pathname}`);
    return Promise.resolve(
      Response.json({
        taskId: "sr_purge",
        contentState: "purged",
        contentRemovedBy: "user",
        purgedAt: "2026-12-12T10:00:00Z",
        billingRetained: true,
        mediaDeletionPending: false,
      }),
    );
  };

  const code = await runCli(
    ["node", "sparkray", "purge", "sr_purge"],
    dependencies(captured.io, mockFetch),
  );

  assert.equal(code, 0, captured.stderr.join(""));
  assert.deepEqual(calls, ["DELETE /v1/tasks/sr_purge/content"]);
  const prompt = prompts.join(" ");
  assert.match(prompt, /cannot be undone/i);
  // "what is destroyed is content, not the record of spending" has to appear before the user says
  // yes, not as an explanation afterwards.
  assert.match(prompt, /Billing records are kept/);
  assert.ok(prompt.includes(PURGE_SCOPE), prompt);
  const stdout = captured.stdout.join("");
  assert.match(stdout, /contentState: purged/);
  // The confirmation and the follow-up message describe the same thing.
  assert.ok(stdout.includes(`${PURGE_SCOPE} of task sr_purge`), stdout);
  assert.match(stdout, /Billing records are kept/);

  // Under --json stdout stays the server's record, with no prose added.
  const json = captureIo();
  assert.equal(
    await runCli(
      ["node", "sparkray", "--json", "purge", "sr_purge", "--yes"],
      dependencies(json.io, mockFetch),
    ),
    0,
  );
  assert.equal(
    (JSON.parse(json.stdout.join("")) as { billingRetained: boolean }).billingRetained,
    true,
  );
});

void test("the help text and the confirmation for purge name the same deletion scope", async () => {
  const captured = captureIo();
  assert.equal(await runCli(["node", "sparkray", "purge", "--help"], { io: captured.io }), 0);
  // commander wraps to the terminal width, so flatten the whitespace before comparing.
  const help = captured.stdout.join("").replace(/\s+/g, " ");
  assert.ok(help.includes(PURGE_SCOPE), "purge help must name the deletion scope");
  assert.match(help, /billing records stay/);
  assert.match(help, /not cancel/);
});

void test("the removed --retention flag is rejected as an unknown option before any request", async () => {
  // In the API contract the create request has model, input, expectedCost, webhookUrl and
  // idempotencyKey; retention is set by the platform. Anything not listed is not public API.
  const help = captureIo();
  assert.equal(await runCli(["node", "sparkray", "run", "--help"], { io: help.io }), 0);
  assert.equal(help.stdout.join("").includes("--retention"), false);

  let requests = 0;
  const captured = captureIo();
  const code = await runCli(
    [
      "node",
      "sparkray",
      "run",
      "provider/model",
      "--input",
      "{}",
      "--retention",
      "1h",
      "--max-cost",
      "1",
      "--yes",
    ],
    dependencies(captured.io, () => {
      requests += 1;
      return Promise.resolve(quoteResponse());
    }),
  );
  assert.equal(code, 2);
  assert.equal(requests, 0);
  assert.match(captured.stderr.join(""), /unknown option '--retention'/);
});

void test('tasks get says "it expired" and "you deleted it" differently', async () => {
  /* `purgedAt` and `contentRemovedBy` are top-level on TaskRecord while `retention` holds the policy
     alone. Passing them separately is what preserves "the purge time is still reportable when there
     is no retention block". */
  const record = (
    contentState: string,
    top: Record<string, string>,
    retention?: Record<string, string>,
  ) => ({
    taskId: "sr_state",
    model: "provider/model",
    state: "succeeded",
    cost: "0.10",
    settled: true,
    createdAt: "2026-09-13T00:00:00Z",
    contentState,
    ...top,
    ...(retention ? { retention } : {}),
  });

  const purged = captureIo();
  assert.equal(
    await runCli(
      ["node", "sparkray", "get", "sr_state"],
      dependencies(purged.io, () =>
        Promise.resolve(
          Response.json(
            record("purged", { purgedAt: "2026-09-13T10:00:00Z", contentRemovedBy: "user" }),
          ),
        ),
      ),
    ),
    0,
  );
  const purgedOut = purged.stdout.join("");
  assert.match(purgedOut, /Destroyed — you removed the outputs on 2026-09-13T10:00:00Z/);
  assert.equal(purgedOut.includes("Expired"), false);

  const expired = captureIo();
  assert.equal(
    await runCli(
      ["node", "sparkray", "get", "sr_state"],
      dependencies(expired.io, () =>
        Promise.resolve(
          Response.json(
            record("expired", {}, { outputsExpireAt: "2026-09-12T10:00:00Z", source: "platform" }),
          ),
        ),
      ),
    ),
    0,
  );
  const expiredOut = expired.stdout.join("");
  assert.match(expiredOut, /Expired — outputs were removed on 2026-09-12T10:00:00Z/);
  assert.match(expiredOut, /Retention set by: platform/);
  assert.equal(expiredOut.includes("you removed"), false);
});

void test("when --wait fails after acceptance, the taskId and a recovery command are still handed over", async () => {
  const captured = captureIo();
  // Quote, then a successful task creation, then polling that cannot connect. This is the most
  // dangerous stretch: the task is already running on the server and already being billed, while the
  // user holds nothing. Re-running the same command without the key creates a second task and pays
  // a second time.
  const mockFetch: typeof fetch = (input, init) => {
    const url = urlOf(input);
    if (url.endsWith("/api/v1/jobs/quote")) return Promise.resolve(quoteResponse());
    if (url.endsWith("/v1/tasks") && init?.method === "POST") {
      return Promise.resolve(acceptedResponse("sr_accepted_but_lost"));
    }
    return Promise.reject(new TypeError("network request failed"));
  };

  const code = await runCli(
    [
      "node",
      "sparkray",
      "--json",
      "run",
      "provider/model",
      "--input",
      '{"prompt":"hello"}',
      "--idempotency-key",
      "idem_lost",
      "--max-cost",
      "1",
      "--yes",
      "--poll-interval-ms",
      "100",
      "--wait-timeout-ms",
      "50",
    ],
    dependencies(captured.io, mockFetch),
  );

  // Transient poll errors are retried inside the wait; the wait then ends as a timeout, as the
  // API contract's wait rules say, and the task keeps running.
  assert.equal(code, 9, captured.stderr.join(""));
  const stderr = captured.stderr.join("");
  // Written out the moment the task is accepted: a wait can be interrupted by Ctrl-C and never
  // reach any catch block.
  assert.match(stderr, /Task: sr_accepted_but_lost/);
  assert.match(stderr, /Resume: sparkray wait sr_accepted_but_lost/);

  // Under --json the final error object has to carry it too, or a script has no way to recover.
  const lines = stderr.trim().split("\n");
  const failure = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  assert.equal(failure.taskId, "sr_accepted_but_lost");
  assert.equal(failure.idempotencyKey, "idem_lost");
  assert.equal(failure.recover, "sparkray wait sr_accepted_but_lost");
  assert.equal(stderr.includes("sk_cli_secret"), false);
});

void test("in human-readable mode, a wait that fails after acceptance carries the taskId and recovery command on the final error, with Next derived from the underlying error", async () => {
  // Two ways the wait can stop after acceptance: polling keeps answering 503, which is retried
  // inside the wait until it times out (the API contract's wait rules); or polling is refused
  // outright because the key may create tasks but lacks read_tasks, which is never retried.
  const poll: Array<[string, () => Response, number, RegExp]> = [
    [
      "503",
      () =>
        Response.json(
          { error: { message: "unavailable", type: "api_error", code: "unavailable", param: null } },
          { status: 503 },
        ),
      9,
      /Next: the task keeps running and is billed normally\. Resume with `sparkray wait sr_human_wait`/,
    ],
    [
      "403",
      () =>
        unifiedError(403, "permission_error", "forbidden", "forbidden", "req_poll"),
      3,
      /Next: give this key the permission named above/,
    ],
  ];
  for (const [label, pollResponse, exitCode, next] of poll) {
    const captured = captureIo();
    const mockFetch: typeof fetch = (input, init) => {
      const url = urlOf(input);
      if (url.endsWith("/api/v1/jobs/quote")) return Promise.resolve(quoteResponse());
      if (url.endsWith("/v1/tasks") && init?.method === "POST") {
        return Promise.resolve(acceptedResponse("sr_human_wait"));
      }
      return Promise.resolve(pollResponse());
    };

    const code = await runCli(
      [
        "node",
        "sparkray",
        "run",
        "provider/model",
        "--input",
        '{"prompt":"hello"}',
        "--idempotency-key",
        "idem_human",
        "--max-cost",
        "1",
        "--yes",
        "--poll-interval-ms",
        "100",
        "--wait-timeout-ms",
        "300",
      ],
      dependencies(captured.io, mockFetch),
    );

    assert.equal(code, exitCode, `${label}: ${captured.stderr.join("")}`);
    const stderr = captured.stderr.join("");
    const errorAt = stderr.indexOf("Error: ");
    assert.ok(errorAt >= 0, stderr);
    // Beyond the lines written at acceptance, it is repeated after the error: those are the lines
    // people actually read last.
    const tail = stderr.slice(errorAt);
    assert.match(tail, /Task sr_human_wait exists and may still be running/, label);
    assert.match(tail, /Resume: sparkray wait sr_human_wait/, label);
    assert.match(tail, /--idempotency-key idem_human/, label);
    assert.match(tail, next, `${label}: ${tail}`);
    assert.equal(stderr.includes("sk_cli_secret"), false);
  }
});

// -- Reference documents and 403 business codes, 2026-10-05 -------------------------------------

/** A fake upload backend: sign the ticket, accept the PUT, commit - recording what was declared. */
