/**
 * Vantages taken out of rotation. The generator fans challenges out to whatever
 * has heartbeated recently, so a vantage listed here stops getting work even
 * while its worker is still running. Its heartbeats are hidden on the dashboard.
 *
 * This only affects dispatch and display. See docs/operations.md § Taking a
 * vantage out of rotation for the full steps.
 */
export interface VantageKey {
  worker_provider: string;
  region: string;
}

export const BLOCKED_VANTAGES: readonly VantageKey[] = [
  { worker_provider: "teraswitch", region: "tokyo" },
];

export function isBlockedVantage(workerProvider: string, region: string): boolean {
  return BLOCKED_VANTAGES.some(
    (v) => v.worker_provider === workerProvider && v.region === region,
  );
}
