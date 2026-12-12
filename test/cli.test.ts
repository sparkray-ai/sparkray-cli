import assert from "node:assert/strict";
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

// -- Reference documents and 403 business codes, 2026-10-05 -------------------------------------

/** A fake upload backend: sign the ticket, accept the PUT, commit - recording what was declared. */
