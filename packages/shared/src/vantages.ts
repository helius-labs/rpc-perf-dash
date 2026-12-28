/**
 * Vantages that must not receive work, even while their worker still
 * heartbeats. The generator fans challenges out to whatever has heartbeated
 * recently, so a box we can no longer log in to (to fix its keys, redeploy or
 * stop it) keeps getting work until it is listed here.
 *
 * This only stops dispatch and hides the vantage's heartbeats on the dashboard.
 * It does NOT revoke the box's credentials — do that separately (wipe the box
 * or rotate the worker secrets).
 */
export interface VantageKey {
  worker_provider: string;
  region: string;
}

export const BLOCKED_VANTAGES: readonly VantageKey[] = [
  // Unreachable since 2026-11: runs an old build whose Chainstack key returns
  // 401 on every request, which counted against Chainstack's reliability.
  { worker_provider: "teraswitch", region: "tokyo" },
];

export function isBlockedVantage(workerProvider: string, region: string): boolean {
  return BLOCKED_VANTAGES.some(
    (v) => v.worker_provider === workerProvider && v.region === region,
  );
}
