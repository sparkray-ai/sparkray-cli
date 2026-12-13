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

/** A usable quote in the job envelope: the real quote fields only (CONTRACT.md §3). */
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

/** A `/v1/*` error body (CONTRACT.md §1a); the request ID travels in the header. */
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
  // The contract's 403 codes are 403, 40301 and 40302 on the job surface (CONTRACT.md §1b) and
  // `permission_error` / `forbidden` on `/v1/*` (§1a); a refusal without either shape came from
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

// -- Reference documents and 403 business codes, 2026-10-05 -------------------------------------

/** A fake upload backend: sign the ticket, accept the PUT, commit - recording what was declared. */
