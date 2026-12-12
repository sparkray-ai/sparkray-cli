import { CommanderError } from "commander";

import {
  SparkRayApiError,
  SparkRayAuthenticationError,
  SparkRayBudgetExceededError,
  SparkRayConcurrencyLimitError,
  SparkRayGoneError,
  SparkRayNotFoundError,
  SparkRayPaymentRequiredError,
  SparkRayPermissionError,
  SparkRayPriceChangedError,
  SparkRayPricingUnavailableError,
  SparkRayQuoteUnusableError,
  SparkRayRateLimitError,
  SparkRaySpendDeclinedError,
  SparkRayStreamInterruptedError,
  SparkRayTaskFailedError,
  SparkRayTransportError,
  SparkRayWaitTimeoutError,
  SparkRayWebhookVerificationError,
} from "@sparkray/sdk";

/**
 * Process exit codes. They are part of the CLI's public interface (documented in the README), so
 * scripts can branch on them; never renumber an existing one.
 */
export const EXIT = {
  OK: 0,
  /** Any error without a more specific code below (other 4xx, 5xx, idempotency conflict …). */
  ERROR: 1,
  /** Bad flags or arguments, unreadable input; nothing was sent. */
  USAGE: 2,
  /** 401 / 403, or no API key in the environment. */
  AUTH: 3,
  /** 402: insufficient balance or a spend cap reached. */
  PAYMENT: 4,
  /** The spend guard refused: no usable quote, worst case above --max-cost, declined, or no way to confirm. Nothing was created. */
  SPEND_REFUSED: 5,
  /** 409: the price went up after the quote. Nothing was created; the CLI never resubmits. */
  PRICE_CHANGED: 6,
  /** 404 / 410. */
  NOT_FOUND: 7,
  /** 429: account rate limit, or too many active tasks. */
  RATE_LIMITED: 8,
  /** The local wait ended; the task still exists and keeps running. Resume with `sparkray wait`. */
  WAIT_TIMEOUT: 9,
  /** The task finished as failed, expired or canceled. */
  TASK_FAILED: 10,
  /** Network failure, local timeout, or a stream that ended before it finished. */
  NETWORK: 11,
  /** `webhook verify`: the signature, timestamp or payload did not check out. */
  WEBHOOK_INVALID: 12,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** Errors the CLI raises itself before any request is sent (bad flags, unreadable input). */
export class CliUsageError extends Error {
  override name = "CliUsageError";
}

/** The CLI's own spend refusal (no way to confirm, user declined at the prompt). */
export class CliSpendRefusedError extends Error {
  override name = "CliSpendRefusedError";
}

export function isMissingApiKeyError(error: unknown): error is TypeError {
  return error instanceof TypeError && error.message.startsWith("SPARKRAY_API_KEY is required");
}

export function exitCodeFor(error: unknown): ExitCode {
  if (error instanceof CommanderError) return error.exitCode === 0 ? EXIT.OK : EXIT.USAGE;
  if (isMissingApiKeyError(error)) return EXIT.AUTH;
  if (error instanceof CliUsageError) return EXIT.USAGE;
  if (
    error instanceof CliSpendRefusedError ||
    error instanceof SparkRayQuoteUnusableError ||
    error instanceof SparkRayBudgetExceededError ||
    error instanceof SparkRaySpendDeclinedError ||
    error instanceof SparkRayPricingUnavailableError
  ) {
    return EXIT.SPEND_REFUSED;
  }
  if (error instanceof SparkRayPriceChangedError) return EXIT.PRICE_CHANGED;
  if (error instanceof SparkRayWaitTimeoutError) return EXIT.WAIT_TIMEOUT;
  if (error instanceof SparkRayTaskFailedError) return EXIT.TASK_FAILED;
  if (error instanceof SparkRayWebhookVerificationError) return EXIT.WEBHOOK_INVALID;
  if (error instanceof SparkRayTransportError || error instanceof SparkRayStreamInterruptedError) {
    return EXIT.NETWORK;
  }
  if (error instanceof SparkRayAuthenticationError || error instanceof SparkRayPermissionError) {
    return EXIT.AUTH;
  }
  if (error instanceof SparkRayPaymentRequiredError) return EXIT.PAYMENT;
  if (error instanceof SparkRayNotFoundError || error instanceof SparkRayGoneError) {
    return EXIT.NOT_FOUND;
  }
  if (error instanceof SparkRayRateLimitError || error instanceof SparkRayConcurrencyLimitError) {
    return EXIT.RATE_LIMITED;
  }
  if (error instanceof SparkRayApiError) return EXIT.ERROR;
  // Argument validation inside the SDK rejects with a TypeError before any request is sent.
  if (error instanceof TypeError || error instanceof RangeError) return EXIT.USAGE;
  return EXIT.ERROR;
}
