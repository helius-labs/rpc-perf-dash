/**
 * Decides when to rebuild the daily (1d) aggregates.
 *
 * A daily build re-reads every raw sample of the days it covers. Doing that
 * for yesterday and today every 5 minutes was the largest load on the database,
 * for numbers only the >7d views read. So:
 *
 *   - today is rebuilt once REFRESH_MS has passed since the last build
 *   - yesterday is rebuilt once more after midnight UTC (SETTLE_MS later, so
 *     late samples are in), then left alone
 *   - the first build after a start always covers yesterday too, so a restart
 *     or leader handoff can't leave a day unfinished
 *
 * State is in memory and only advances when a build succeeds, so a failed one
 * is retried on the next tick. Use one instance per build job.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const REFRESH_MS = 30 * 60 * 1000;
/** Late samples land within ~2 min of a day closing; 10 min is ample. */
export const SETTLE_MS = 10 * 60 * 1000;

/** Postgres interval back from the start of today: today only, or yesterday too. */
export type DailyLookback = "0 days" | "1 day";

export class DailyRebuildSchedule {
  private lastBuildMs: number | null = null;
  /** UTC day number whose previous day has had its final build. */
  private finalizedOn: number | null = null;

  /** The lookback to build now, or null to skip this tick. */
  due(nowMs: number): DailyLookback | null {
    if (this.lastBuildMs === null) return "1 day";
    if (this.settled(nowMs) && this.finalizedOn !== utcDay(nowMs)) return "1 day";
    return nowMs - this.lastBuildMs >= REFRESH_MS ? "0 days" : null;
  }

  /** Run `build` if it's due. Rethrows its error, leaving the state unchanged. */
  async run(
    build: (lookback: DailyLookback) => Promise<void>,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const lookback = this.due(nowMs);
    if (lookback === null) return;
    await build(lookback);
    this.lastBuildMs = nowMs;
    if (lookback === "1 day" && this.settled(nowMs)) this.finalizedOn = utcDay(nowMs);
  }

  private settled(nowMs: number): boolean {
    return nowMs % DAY_MS >= SETTLE_MS;
  }
}

function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
}
