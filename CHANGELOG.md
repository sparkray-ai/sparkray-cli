# Changelog

## 0.2.1 — 2026-12-26

### Changed

- Replaced the fixed-chunk `Promise.allSettled` barrier in `executeBatch` with a sliding concurrency worker pool, keeping deterministic manifest result ordering, concurrency caps, and failure/resume semantics while allowing fast rows to complete without waiting behind slow ones.

## 0.2.0 — 2026-12-21

Requires `@sparkray/sdk` 0.2.0.

### Added

- `files import`, `assets usage`, `assets characters list|get` and paid `prompt enhance` with a live USD budget check.
- Mandatory spend guard on every paid command (`run`, `retry`, `chat`): quote first, refuse an
  unusable quote (missing, empty, zero, negative or malformed amount), a failed quote or "pricing
  unavailable", refuse a worst case above `--max-cost`, and send the quoted amount as `expectedCost`.
  Without a terminal a paid command needs `--max-cost`; `--yes` alone never approves an unknown price.
- Distinct, documented exit codes (usage, auth / permission, balance / cap, spend refused, price
  changed, not found, rate limit, wait timeout, task failed, network, invalid webhook).
- `doctor`: free, read-only connectivity, key and read-permission check.
- Top-level `quote`, `run`, `get`, `wait`, `list` (`--all`, cursor pagination, state / model / date
  filters), `retry`, `purge`, `upload`, `download` (writes the file; signed URL only with `--print-url`),
  `chat` (streaming, interrupted-stream handling, never retried).
- `--input` accepts inline JSON, `@file` or `-` for stdin.
- `webhook verify` checks `v1=` HMAC-SHA256 over `"<timestamp>.<raw body>"`, accepts the previous
  signature during a rotation, and reads the body from a file or stdin.
- Task IDs and idempotency keys are printed to stderr as soon as a task exists, with the resume command.
- `--json` errors carry `exitCode`, the request ID, and task details for wait timeouts and failed tasks.

### Changed

- Built on `@sparkray/sdk` 0.2.0: unified `/v1/tasks` endpoints, typed errors, the SDK's spend guard,
  retries and idempotency.
- Quote output shows the real fields: amount, unit, quantity, worst case.
- A task's unsettled `cost` is shown as reserved, a settled one as charged.
- Upload content types are any MIME type; the CLI infers common ones from the file extension.
- `assets list` filters follow the contract (`--kind`, `--source`, `--search`, `--model`, `--favorite`, `--sort`); the list is not paginated.

### Removed

- `tasks create|quote|get|wait|list|retry|purge` (replaced by the top-level commands above).
- `files upload` / `files download-url` (replaced by `upload` / `download`).
- Top-level `characters list|get`, `assets save --url`, `assets save --index`,
  `assets list --folder|--character|--cursor|--limit|--all`.
- `--retention`: not part of the API.
- Old quote fields in prompts and output (quote ID, quote-level estimated cost, maximum charge, quote expiry).
- `webhooks verify --payload-version` and Base64 signatures (`webhooks` remains as an alias of `webhook`).

### Fixed

- `purge` again confirms in human-readable output that the inputs and outputs were deleted and the billing records are kept, as 0.1.0 did.

## 0.1.0 - 2026-12-09

- Initial public release of `@sparkray/cli` (`sparkray` binary).
- Browse models, quote USD costs, create/wait/purge tasks, upload local inputs, manage saved assets, and inspect balance & service status from the terminal.
