import { normalizeMaxCost, type QuoteCheck, type TaskQuote } from "@sparkray/sdk";

import { CliSpendRefusedError, CliUsageError } from "./exit-codes.js";
import type { CliIo } from "./io.js";

/**
 * How a paid command may be approved. The CLI decides; the SDK enforces the price checks.
 *
 * | Terminal | --max-cost | --yes | Result                                                      |
 * | -------- | ---------- | ----- | ----------------------------------------------------------- |
 * | TTY      | no         | any   | quote, show the price, ask (--yes does not skip the prompt) |
 * | TTY      | yes        | no    | quote, refuse if worst case > max, otherwise ask            |
 * | TTY      | yes        | yes   | quote, refuse if worst case > max, otherwise proceed        |
 * | no TTY   | no         | any   | refuse before any request                                    |
 * | no TTY   | yes        | any   | quote, refuse if worst case > max, otherwise proceed        |
 *
 * In every row an unusable quote (missing / zero / malformed amount), a failed quote call or a 503
 * "pricing unavailable" refuses the spend, and the create carries `expectedCost` so a price rise
 * after the quote is refused by the server (409) rather than charged.
 */
export interface SpendPolicy {
  maxCostUsd: string | undefined;
  /** Ask at the terminal before creating anything. */
  prompt: boolean;
}

export interface SpendFlags {
  maxCost?: string | undefined;
  yes?: boolean | undefined;
}

export function parseMaxCost(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return normalizeMaxCost(value);
  } catch {
    throw new CliUsageError(
      `--max-cost must be a positive USD amount such as 0.25 (got "${value}")`,
    );
  }
}

/**
 * Throws before any request when the spend could never be approved: no terminal to ask and no
 * ceiling to check against. `--yes` alone never authorizes an unknown price.
 */
export function resolveSpendPolicy(flags: SpendFlags, interactive: boolean): SpendPolicy {
  const maxCostUsd = parseMaxCost(flags.maxCost);
  if (!interactive && maxCostUsd === undefined) {
    throw new CliSpendRefusedError(
      "refusing to spend without a terminal to confirm: pass --max-cost <usd> to set the most this run may cost. " +
        "--yes alone never approves an unknown price. Nothing was created. Run `sparkray quote` first to see the price.",
    );
  }
  return {
    maxCostUsd,
    prompt: interactive && !(flags.yes === true && maxCostUsd !== undefined),
  };
}

/** One line per fact; the amounts are printed exactly as quoted, never re-rounded. */
export function describeQuote(quote: TaskQuote, check: QuoteCheck | undefined): string[] {
  const lines: string[] = [];
  const amount = check?.amountUsd ?? quote.amountUsd ?? quote.amount;
  const per =
    quote.quantity !== undefined && quote.unit !== undefined
      ? ` for ${quote.quantity} ${quote.unit}`
      : "";
  lines.push(`Quoted: USD ${amount ?? "(none)"}${per} (estimate; nothing is reserved yet)`);
  if (check !== undefined && check.worstCaseUsd !== check.amountUsd) {
    lines.push(`Worst case: USD ${check.worstCaseUsd}`);
  } else if (check === undefined && quote.maxAmountUsd !== undefined) {
    lines.push(`Worst case: USD ${quote.maxAmountUsd}`);
  }
  if (quote.regularAmountUsd !== undefined) {
    lines.push(`Regular price: USD ${quote.regularAmountUsd}`);
  }
  if (check?.maxCostUsd !== undefined) lines.push(`Your --max-cost: USD ${check.maxCostUsd}`);
  return lines;
}

/**
 * The confirmation hook handed to the SDK. Only a literal `true` lets the SDK create the task, and
 * the SDK has already refused an unusable quote or a worst case above the ceiling before calling it.
 */
export function confirmSpend(
  policy: SpendPolicy,
  io: CliIo,
  action: string,
): (details: { quote: TaskQuote; check: QuoteCheck }) => Promise<boolean> {
  return async ({ quote, check }) => {
    for (const line of describeQuote(quote, check)) io.stderr(`${line}\n`);
    if (!policy.prompt) return true;
    const worst =
      check.worstCaseUsd === check.amountUsd ? "" : `, worst case USD ${check.worstCaseUsd}`;
    const approved = await io.confirm(`${action} (quoted USD ${check.amountUsd}${worst})?`);
    if (!approved) io.stderr("Declined. Nothing was created.\n");
    return approved;
  };
}
