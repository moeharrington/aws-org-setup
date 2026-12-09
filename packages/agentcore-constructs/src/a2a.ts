/** Propagated header carrying an end-to-end correlation ID across supervisor -> specialist Runtime hops. */
export const A2A_CORRELATION_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Correlation-Id';

/** Propagated integer hop counter (`0` at ingress, incremented on each supervisor -> specialist call). */
export const A2A_HOP_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Hop';

/** Standard custom headers allowlisted on Runtimes and HTTP gateways participating in A2A delegation. */
export const A2A_HEADERS = [A2A_CORRELATION_HEADER, A2A_HOP_HEADER] as const;

export const A2A_DEFAULT_MAX_HOPS = 2;
export const A2A_DEFAULT_TIMEOUT_SECONDS = 30;

export interface A2ADelegationBudget {
  /**
   * Maximum delegation depth (`1..5`) before a Runtime refuses further downstream delegation.
   * @default 2
   */
  readonly maxHops?: number;
  /**
   * Per-hop HTTP invocation timeout in seconds (`5..180`) for supervisor -> specialist calls.
   * @default 30
   */
  readonly timeoutSeconds?: number;
}

export function validateDelegationBudget(budget: A2ADelegationBudget = {}): Required<A2ADelegationBudget> {
  const maxHops = budget.maxHops ?? A2A_DEFAULT_MAX_HOPS;
  const timeoutSeconds = budget.timeoutSeconds ?? A2A_DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 5) {
    throw new Error(`A2A maxHops must be an integer between 1 and 5 (got ${maxHops})`);
  }
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 180) {
    throw new Error(`A2A timeoutSeconds must be an integer between 5 and 180 (got ${timeoutSeconds})`);
  }
  return { maxHops, timeoutSeconds };
}
