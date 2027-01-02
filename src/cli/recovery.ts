import { SparkRayApiError, SparkRayError } from "@sparkray/sdk";

/**
 * What an SDK error says about a paid task. Read defensively: SDK releases up to 0.2.1 set none of
 * these on a failed create.
 */
export interface RecoveryDetails {
  /** The task exists. */
  taskId?: string;
  /** The key the create was sent with. */
  idempotencyKey?: string;
  /**
   * `true`: the task may exist. `false`: this call created nothing, whatever earlier calls with the
   * same key did. Absent: not known either way.
   */
  outcomeUnknown?: boolean;
}

export function recoveryOf(error: unknown): RecoveryDetails {
  if (error === null || typeof error !== "object") return {};
  const { taskId, idempotencyKey, outcomeUnknown } = error as Record<string, unknown>;
  return {
    ...(typeof taskId === "string" && taskId ? { taskId } : {}),
    ...(typeof idempotencyKey === "string" && idempotencyKey ? { idempotencyKey } : {}),
    ...(typeof outcomeUnknown === "boolean" ? { outcomeUnknown } : {}),
  };
}

/**
 * Put the key on a failed prompt rewrite. SDK releases up to 0.2.1 do not, and they send one request
 * only, so its answer alone tells whether the rewrite may have been charged.
 */
export function withRewriteKey(error: unknown, idempotencyKey: string): unknown {
  if (!(error instanceof SparkRayError) || recoveryOf(error).idempotencyKey !== undefined)
    return error;
  const refused =
    error instanceof SparkRayApiError &&
    // A 409 means that the first rewrite with this key may still be running, and charged later.
    ((error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409) ||
      error.reason === "ENHANCEMENT_FAILED" ||
      error.reason === "ENHANCEMENT_UNAVAILABLE");
  return Object.assign(error, { idempotencyKey, outcomeUnknown: !refused });
}

/**
 * A 403 about the account, which no change to the key can fix. Recognized here because older SDK
 * releases report both as a missing key permission.
 */
export function accountRefusal(code: unknown, message: unknown): "email" | "model" | undefined {
  if (code === 40310) return "email";
  if (code === 40303) return "model";
  return typeof message === "string" && /this model isn't available on this account/i.test(message)
    ? "model"
    : undefined;
}
