/**
 * What an SDK error says about a paid task. Read defensively: SDK releases up to 0.2.1 set none of
 * these on a failed create.
 */
export interface RecoveryDetails {
  /** The task exists. */
  taskId?: string;
  /** The key the create was sent with. */
  idempotencyKey?: string;
  /** `true`: the task may exist. `false`: nothing was created. Absent: not known either way. */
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
