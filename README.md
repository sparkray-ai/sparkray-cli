# @sparkray/cli

The official command-line client for [SparkRay](https://sparkray.ai). `sparkray` lets you check
your connection and key, browse models, get a free price quote, run image / video / audio models,
wait for results and download them, from a terminal or a CI job.

`run`, `retry` and `chat` quote before spending. [Audio transcription](#transcribe-a-recording)
is a direct paid request with no client-side quote or price cap. See [Spend safety](#spend-safety).

Built on [`@sparkray/sdk`](https://github.com/sparkray-ai/sparkray-sdk). Node.js 22.13 or later.

## Install

The package is not on the npm registry yet. Install it from source:

```sh
git clone https://github.com/sparkray-ai/sparkray-sdk.git
git clone https://github.com/sparkray-ai/sparkray-cli.git
(cd sparkray-sdk && npm install && npm run build && npm pack)
cd sparkray-cli
npm install --no-save ../sparkray-sdk/sparkray-sdk-0.2.0.tgz
npm install
npm run build
npm link            # puts `sparkray` on your PATH; or run `node dist/src/cli/index.js`
```

After the first registry release this will be `npm install -g @sparkray/cli`.

## Set your key

Create a key at [sparkray.ai/console/keys](https://sparkray.ai/console/keys) and export it:

```sh
export SPARKRAY_API_KEY="sk-sr-..."        # PowerShell: $env:SPARKRAY_API_KEY = "sk-sr-..."
```

When the variable is not set, `sparkray` reads `apiKey` from `~/.sparkray/config.json` (or
`$SPARKRAY_CONFIG_DIR/config.json`). The key is never accepted as a flag and never printed.

## Quickstart (about a minute, nothing paid until step 4)

```sh
# 1. Free, read-only: connectivity, key, and which read permissions the key has.
sparkray doctor

# 2. Free: what can I call, and what input does a model take?
sparkray models list
sparkray models get <model-id>

# 3. Free: the price for this exact input. Creates and reserves nothing.
sparkray quote <model-id> --input '{"prompt":"a lighthouse at dusk"}'

# 4. Paid: quotes again, shows the price, asks "Continue? [y/N]", then creates and waits.
sparkray run <model-id> --input '{"prompt":"a lighthouse at dusk"}'
```

`run` prints the task ID to stderr as soon as the task exists, then waits and prints the result:

```text
Task: sr_...
Idempotency-Key: 0b6c...
Resume: sparkray wait sr_...
Task: sr_...
State: succeeded
Cost: charged USD 0.050000000
Output: out/0.png
Download: sparkray download sr_... --key <key>
```

```sh
sparkray download sr_... --key out/0.png -o lighthouse.png
```

Input can be inline JSON, a file (`--input @input.json`), or stdin (`--input -`).

## Commands

| Command | Cost | What it does |
| --- | --- | --- |
| `status` | free, no key | Is the API reachable? |
| `doctor` | free | Connectivity, key, and `read_balance` / `read_usage` / `read_tasks` permissions. Never spends. |
| `models list` / `models get <model>` | free | Catalog with prices / one model's input schema and pricing detail. |
| `quote <model> --input …` | free | Quoted USD amount, unit, quantity and worst case. Reserves nothing. |
| `run <model> --input …` | **paid** | Quote → check → confirm → create → wait. `--no-wait` returns after create. `--webhook-url` for a public HTTPS callback. |
| `get <task-id>` | free | One task created with this key. |
| `wait <task-id>` | free | Poll until the task finishes. Never creates or cancels anything. |
| `list` | free | Your tasks, newest first. `--limit`, `--cursor`, `--all`, `--state`, `--model`, `--from`, `--to`. |
| `retry <task-id>` | **paid** | A NEW task from a failed task's retained request, guarded like `run`. |
| `purge <task-id>` | free | Permanently deletes a finished task's inputs and outputs; billing records stay. **Not cancel**: there is no way to stop a running task. |
| `balance` | free | Available and held USD. |
| `usage` | free | USD usage. `--from` / `--to` are UTC dates, both inclusive; default last 30 days. |
| `files import <url>` | free | Import a direct file URL and print its temporary URI. |
| `assets usage` | free | Storage usage and quota. |
| `assets characters list` / `assets characters get <id>` | free | Browse Cast references with `--limit` and `--cursor`, then inspect an ID. |
| `prompt enhance <prompt>` | paid | Optional `--task-type`, `--approach` and `--look`. Confirm the live maximum interactively or pass `--max-cost <usd>` for scripts. |
| `upload <path>` | free | Uploads a file and prints its `sparkray://f/…` URI for model input (temporary, up to 24 h). |
| `download <task-id>` | free | Saves an output to a file. The short-lived signed URL is printed only with `--print-url`. |
| `chat <model> -m "…"` | **paid** | Quote, confirm, then stream a text model's reply. Never retried. |
| `audio transcribe <file> --model <id>` | **paid** | Send a local recording for transcription immediately. |
| `webhooks replay <delivery-id>` | free | Send the event again and print the new delivery receipt. |
| `webhook verify` | local | Checks a delivery's signature. |
| `assets list\|get\|save\|rename\|favorite\|unfavorite\|delete` | free | Your long-lived asset library (`sparkray://a/…`). |
| `docs search [words]` | local | Searches the bundled documentation index. |

Global flags: `--json`, `--api-base-url`, `--timeout-ms`, `--max-retries` (0–5). `sparkray <command> --help`
shows every option.

## Transcribe a recording

Choose a callable model ending in `/speech-to-text` from `sparkray models list`. The key needs
`run_models`. **This command spends immediately.** The multipart endpoint accepts no
`expectedCost`, so check the price and set a spending limit on the API key before use.

```sh
sparkray audio transcribe interview.mp3 --model "$MODEL" --language en \
  --prompt "SparkRay interview" --format text --out interview.txt
```

The local recording must be readable, nonempty and at most 25 MiB (26,214,400 bytes).
`--format json` (default) or `--format text` selects the API response. Both print the transcript
to stdout and the idempotency key to stderr. `--json` prints one object with `text` and
`idempotencyKey` instead. `--out` also saves the transcript as plain UTF-8 in a new file.

A 504 `transcription_pending` means processing continues. Check `sparkray list` or run
`sparkray wait <task-id>` if the error includes an ID. Do not start another paid request.

## Replay a webhook

Use a key with `manage_webhooks` and the original delivery ID from `X-SparkRay-Delivery`.
Replay sends the event to its destination again and can trigger actions there.

```sh
sparkray webhooks replay "$DELIVERY_ID" --idempotency-key "$REPLAY_KEY" --json
```

The result contains the new delivery's `id`, `status`, `eventType` and `idempotencyKey`.
A queued delivery still awaits a response. Check the delivery ID and workspace for a 404
or the destination and delivery state for a 409.

Both commands send one POST, even with `--max-retries`. Each generates a UUIDv4 unless you
supply `--idempotency-key`. For scripts, save a fresh non-secret key before calling. If the
connection drops, check the outcome first and reuse that same key only for an identical request.

## Spend safety

The following rules apply to `run`, `retry` and `chat`:

| Terminal | `--max-cost` | `--yes` | What happens |
| --- | --- | --- | --- |
| interactive | not set | any | Quote, show the price, ask. `--yes` does not skip the question when there is no limit. |
| interactive | set | not set | Quote; refuse if the worst case is above the limit; otherwise ask. |
| interactive | set | set | Quote; refuse if the worst case is above the limit; otherwise go ahead. |
| none (CI, pipe, `--input -`) | not set | any | Refuse before sending anything. `--yes` alone never approves an unknown price. |
| none | set | any | Quote; refuse if the worst case is above the limit; otherwise go ahead. |

In every row:

- A quote with no amount, an empty, zero, negative or malformed amount, a failed quote call or
  "pricing is temporarily unavailable" (503) refuses the spend. Exit code 5, nothing created.
- The worst case is the larger of the quoted amount and the quote's maximum amount, when the model has one.
- The create sends the quoted amount as `expectedCost`. If the price went up in between, the server
  refuses (409) and the CLI exits 6. It never re-quotes or resubmits at a higher price.
- Every create sends an `Idempotency-Key` (yours via `--idempotency-key`, or a generated one, printed
  to stderr). Running the same request with the same key returns the original task; it is not created
  or charged twice.
- A quote is an estimate, not a locked price, and reserves nothing. While a task runs, its `cost` is
  the amount **reserved**; it becomes the charge once the task is settled.

## Scripts and CI

Keep the free quote, the paid run and resuming a wait as three separate steps. In this workflow, `run`
requires a script to set `--max-cost`.

**1. Quote (free).** Fails with exit 5 when there is no usable price.

```sh
sparkray --json quote "$MODEL" --input @input.json > quote.json
jq -r '.check.amountUsd, .check.worstCaseUsd' quote.json
```

**2. Run (paid, explicit limit).** Refuses if the worst case is above `--max-cost`.

```sh
KEY="build-${CI_PIPELINE_ID}"
sparkray --json run "$MODEL" --input @input.json \
  --max-cost 0.25 --idempotency-key "$KEY" --no-wait > accepted.json
jq -r '.accepted.taskId' accepted.json > task-id.txt
```

Re-running step 2 with the same key after a timeout or a crash returns the same task.

**3. Wait or resume (free).** Safe to run as often as needed; it never creates anything.

```sh
sparkray --json wait "$(cat task-id.txt)" > task.json
```

## Output and exit codes

Results go to stdout; progress, prompts, task IDs and errors go to stderr. With `--json`, stdout is a
single JSON document and errors are one JSON object on stderr, including `exitCode`, `status`,
`code`, `reason` and `requestId` when known. An error about a paid task also has its `taskId` and
`idempotencyKey` when known. With a `taskId`, use `sparkray wait <task-id>`; do not run the create again.

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Other error (server error, conflict, unexpected reply) |
| 2 | Usage error: bad flags or input; nothing was sent |
| 3 | Authentication or permission: no key, invalid key (401), or a refusal (403) |
| 4 | Insufficient balance or spend cap reached (402) |
| 5 | Spend refused: no usable quote, pricing unavailable, worst case above `--max-cost`, declined, or no way to confirm. Nothing was created, unless the error has `outcomeUnknown: true` |
| 6 | Price changed after the quote (409). Nothing was created |
| 7 | Not found (404; a key only sees its own tasks) or gone (410) |
| 8 | Rate limited, or too many active tasks (429) |
| 9 | Wait timeout. The task still exists and is billed normally; resume with `sparkray wait <task-id>` |
| 10 | The task failed, expired or was canceled |
| 11 | Network failure, local timeout, or a stream that stopped before it finished |
| 12 | `webhook verify`: the signature, timestamp or payload is invalid |

## Errors and retries

- When available, API errors include the request ID: `Error: … (request req_…)`. Quote it when you contact support.
- Reads, quotes, purges and creates that carry an idempotency key are retried automatically on
  network errors, 429 and 5xx (2 retries by default, exponential backoff, `Retry-After` honored).
  400, 401, 402, 403, 404 and 409 are never retried.
  `chat` streams, `audio transcribe` and `webhooks replay` are never retried.
- A 403 means the key lacks a permission or is restricted, or that the account has to verify its email
  address or cannot use the model. The error says which. Topping up does not fix it.
- If `prompt enhance` fails, it shows the key it used. With `--idempotency-key` and the same request, a
  finished rewrite is returned without a second charge. A 409 means the first one is still running or
  failed without a charge; after a failure, use a new key.
- A task that is "being verified" exists. Keep its ID and keep polling; do not resubmit.

## Webhooks

`sparkray webhook verify` checks that a delivery came from SparkRay. It reads the raw body from a file
or stdin. The secret comes from an environment variable (`SPARKRAY_WEBHOOK_SECRET` by default, or
`--secret-env NAME`), never from a flag.

```sh
export SPARKRAY_WEBHOOK_SECRET="..."
sparkray webhook verify --body-file body.raw \
  --timestamp "$X_SPARKRAY_TIMESTAMP" --signature "$X_SPARKRAY_SIGNATURE" \
  [--previous-signature "$X_SPARKRAY_PREVIOUS_SIGNATURE"]
```

The signature is `v1=` + hex HMAC-SHA256 over `"<timestamp>.<raw body>"`. Either signature header may
match, and timestamps older than 300 s are rejected (`--tolerance-seconds`). Treat a webhook as a hint:
read the task with `sparkray get` for the authoritative record.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `SPARKRAY_API_KEY is required` (exit 3) | Export the key in this shell; `sparkray doctor` confirms it. |
| `refusing to spend without a terminal` (exit 5) | Add `--max-cost <usd>`. Run `sparkray quote` first to pick a limit. |
| Exit 5 with "no usable price" | The model returned no price for this input. Check the input with `sparkray models get`. |
| Exit 6, "review the updated price" | The price rose after the quote. Quote again and decide. |
| Exit 9, wait timeout | The task is still running. `sparkray wait <task-id>`. Do not run `run` again. |
| 404 on a task you can see in the console | A key only sees the tasks it created itself. |
| Behind a proxy | `HTTPS_PROXY` is honored on Node.js 22.21+ and 24+. |

## Development

```sh
npm run typecheck
npm test            # builds, then runs the offline test suite against local stub servers
```

## More

[Documentation](https://sparkray.ai/docs) · [Security](SECURITY.md) · [License](LICENSE)

## Authentication and local batches

Run `sparkray auth login` for a hidden prompt or pipe a key from a secret manager into
`sparkray auth login --api-key-stdin`. It verifies balance access before replacing the local
configuration with a private file (0600). `sparkray auth status` verifies the active key.
`sparkray auth logout` removes the saved key. An environment key still takes precedence.

Use `sparkray compare <model1> <model2> --input @input.json --json` to compare USD quotes.
Leave off `--json` for a table. No generation is created. For a paid single run add
`--download out` to save available outputs after the task succeeds.

A JSONL manifest has one `{"model":"<model-id>","input":{"prompt":"snow"}}` object per line.
CSV uses the header `model,input` and rows such as `<model-id>,"{""prompt"":""snow""}"`.

```sh
sparkray batch quote shots.jsonl
# Paid. Replace the limit with your approved maximum.
sparkray batch run shots.jsonl --max-total-cost 2 --concurrency 4 --state-file shots.state.json --download out
```

The total includes each row's worst case. Resume with the same manifest and state file
(default `<manifest>.sparkray-state.json`). Keep both private. Accepted IDs are saved before
waiting. The same ordered manifest always derives the same keys, even after a lost response.

A row whose task fails does not stop the others. The command finishes them, lists the rows that did
not succeed and exits 10; with `--json`, the error on stderr has every row under `rows`. Other errors,
such as a low balance or a lost connection, stop new rows from starting. Then run the same command
again. To continue after a failed row, either:

- add `--retry-failed` to run failed, expired and canceled rows again, or
- edit the failed rows in the manifest and run the same command.

Both create new paid tasks for those rows only, at a new quote and within `--max-total-cost`. Rows that
succeeded or are still running keep their tasks. If you edit one of those, or a row whose answer was
lost, the command stops before creating anything and names the row. A row whose answer was lost stays
protected until the server returns its task, or refuses its price or its input (400). A 401 or 429 on a
later try does not change that.

Keep the state file once you have edited a manifest: it is the only record of which rows are paid for.
Without it, an edited manifest is a new batch and every row is paid for again.

Rows that were never sent take the current price on each run, within `--max-total-cost`. A row that was
sent keeps its first price. If the server refuses that price or the input, nothing was charged for the
row: the next run quotes it again, and you can edit it first.

Only one run can use a state file at a time. It holds `<state file>.lock` while it works, and a second
run stops before creating anything. If a run is killed, the next one takes over its lock. When the
command cannot tell whether the other run has ended, for example because it was started on another
machine, it names the lock file for you to delete.
