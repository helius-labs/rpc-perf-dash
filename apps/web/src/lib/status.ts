import { sql } from "drizzle-orm";
import { unstable_cache } from "next/cache";
import { WORKER_PROVIDER_LABELS } from "@rpcbench/shared";
import { db } from "@/lib/db";
import { andNotBlocked } from "@/lib/vantageSql";
import { singleFlight } from "@/lib/singleFlight";
import type { TimelineRow } from "@/lib/statusTimeline";

/**
 * Pipeline health for the /status page. The live funnel and cloud matrix are
 * derived on read from the timestamp columns on `challenges`,
 * `challenge_assignments`, `samples`, and the heartbeat tables. The 24h
 * timeline is the exception: it reads hourly counts the generator precomputes
 * (`status_timeline_hourly`, see fetchTimeline).
 *
 * The design treats the system as a FUNNEL — generator dispatches → challenges
 * carry a valid TTL → workers claim → workers write samples. A healthy pipeline
 * is green at every stage; the FIRST red stage is the broken link. This
 * pinpoints the broken link in a way a binary "is data arriving" dot can't —
 * e.g. when the generator and workers are both alive but the claim→sample step
 * silently produces nothing.
 */

export type StageState = "ok" | "warn" | "down" | "unknown";

export interface PipelineStage {
  key: string;
  label: string;
  state: StageState;
  /** Primary metric line (e.g. "~590 / min"). */
  metric: string;
  /** Seconds since this stage last produced (null = never in window). */
  lastSeenAgeS: number | null;
  /** Short explanation shown under the stage. */
  detail: string;
}

export interface CloudRow {
  worker_provider: string;
  label: string;
  state: StageState;
  hbAgeS: number | null;
  nWorkers: number;
  claimed5m: number;
  sampled5m: number;
  sampleAgeS: number | null;
  /** Absolute timestamps so the client can tick the "Ns ago" displays live. */
  lastBeatIso: string | null;
  lastSampleIso: string | null;
}

export interface PipelineStatus {
  overall: StageState;
  stages: PipelineStage[];
  clouds: CloudRow[];
  generatedAtIso: string;
}

interface FunnelRow {
  dispatched_5m: number;
  ttl_avg_s: number | null;
  ttl_min_s: number | null;
  dispatch_age_s: number | null;
  claimed_5m: number;
  claim_age_s: number | null;
  sampled_5m: number;
  sample_age_s: number | null;
  gen_hb_age_s: number | null;
}

/**
 * 24h timeline sparkline (dispatched / claimed / sampled per hour), read from
 * `status_timeline_hourly`: ~24 rows by primary key.
 *
 * The generator keeps that table current on its own 60s interval
 * (apps/generator/src/statusTimeline.ts). Counting here instead meant a 24h
 * range scan of `challenges` and `challenge_assignments` (~210k / ~640k rows,
 * both update-heavy, so the scans hit the heap) on every cache miss, which cold
 * ran past the web read lanes (lib/db.ts). `sampled` is counted from `samples`
 * by the same job, so the series no longer depends on the leaderboard rollup.
 * The open hour is counted up to ~1 min behind now, plus this 60s cache.
 *
 * Each row carries computed_at and whether it is counted to the end of the
 * hour; timelineView (lib/statusTimeline.ts) uses them at render time to draw
 * uncounted or stalled hours as no-data rather than as empty hours. If the
 * window has no rows at all (the table exists but the generator job isn't
 * running yet), this throws so the section shows "temporarily unavailable".
 */
async function fetchTimelineImpl(): Promise<TimelineRow[]> {
  return singleFlight("statusTimeline", fetchTimelineQuery);
}

async function fetchTimelineQuery(): Promise<TimelineRow[]> {
  const rows = (await db().execute(sql`
    WITH b AS (
      SELECT generate_series(
        date_trunc('hour', now()) - interval '23 hours',
        date_trunc('hour', now()),
        interval '1 hour') AS ts
    )
    SELECT to_char(b.ts, 'MM-DD HH24:MI') AS label,
      coalesce(t.dispatched, 0) AS dispatched,
      coalesce(t.claimed, 0)    AS claimed,
      coalesce(t.sampled, 0)    AS sampled,
      (extract(epoch from t.computed_at) * 1000)::float8           AS computed_ms,
      coalesce(t.counted_to >= b.ts + interval '1 hour', false)    AS complete
    FROM b
    LEFT JOIN status_timeline_hourly t ON t.hour_start = b.ts
    ORDER BY b.ts
  `)) as unknown as Array<{
    label: string;
    dispatched: number;
    claimed: number;
    sampled: number;
    computed_ms: number | null;
    complete: boolean;
  }>;
  if (rows.every((r) => r.computed_ms == null)) {
    throw new Error("status_timeline_hourly has no rows for the last 24h; is the generator's status-timeline job running?");
  }
  return rows.map((r) => ({
    label: r.label,
    dispatched: r.dispatched,
    claimed: r.claimed,
    sampled: r.sampled,
    computedMs: r.computed_ms == null ? null : Number(r.computed_ms),
    complete: r.complete,
  }));
}

/**
 * The 24h sparkline. Exported + cached 60s, and rendered behind its own Suspense
 * boundary on /status (see StatusTimelineSection) so it never blocks the live
 * funnel + cloud matrix from painting. History tolerates 60s staleness.
 */
export const fetchTimeline = unstable_cache(fetchTimelineImpl, ["statusTimeline"], { revalidate: 60 });

async function fetchPipelineStatusImpl(): Promise<PipelineStatus> {
  // One round-trip for the funnel: 5-min rates (cheap, indexed recent slice),
  // the TTL invariant, and a 24h-bounded "last seen" per stage so a stalled
  // stage reports exactly how long ago it last produced.
  const funnelRows = (await db().execute(sql`
    SELECT
      (SELECT count(*) FROM challenges WHERE generated_at > now() - interval '5 min')::int          AS dispatched_5m,
      (SELECT round(avg(extract(epoch from expires_at - generated_at))::numeric, 1)
         FROM challenges WHERE generated_at > now() - interval '5 min')                              AS ttl_avg_s,
      (SELECT round(min(extract(epoch from expires_at - generated_at))::numeric, 1)
         FROM challenges WHERE generated_at > now() - interval '5 min')                              AS ttl_min_s,
      -- "last seen" bounded to 15 min: a 24h max()-scan over these high-volume,
      -- time-unindexed tables blew the revalidation budget. A >15-min gap already
      -- means the stage is down, and down-detection uses the 5-min count anyway.
      (SELECT extract(epoch from now() - max(generated_at))::int
         FROM challenges WHERE generated_at > now() - interval '15 min')                             AS dispatch_age_s,
      (SELECT count(*) FROM challenge_assignments WHERE claimed_at > now() - interval '5 min')::int  AS claimed_5m,
      (SELECT extract(epoch from now() - max(claimed_at))::int
         FROM challenge_assignments WHERE claimed_at > now() - interval '15 min')                    AS claim_age_s,
      (SELECT count(*) FROM samples WHERE started_at > now() - interval '5 min')::int                AS sampled_5m,
      (SELECT extract(epoch from now() - max(started_at))::int
         FROM samples WHERE started_at > now() - interval '15 min')                                  AS sample_age_s,
      (SELECT extract(epoch from now() - max(beat_at))::int FROM generator_heartbeat)                AS gen_hb_age_s
  `)) as unknown as FunnelRow[];
  const f = funnelRows[0]!;

  // Per-cloud matrix: is it all clouds at once (shared cause) or one lane?
  const cloudRows = (await db().execute(sql`
    WITH clouds AS (
      SELECT DISTINCT worker_provider FROM worker_heartbeat WHERE beat_at > now() - interval '30 min' ${andNotBlocked()}
    ),
    hb AS (
      SELECT worker_provider,
        extract(epoch from now() - max(beat_at))::int AS hb_age_s,
        max(beat_at)                                  AS last_beat,
        count(DISTINCT worker_id)::int                AS n_workers
      FROM worker_heartbeat WHERE beat_at > now() - interval '30 min' ${andNotBlocked()} GROUP BY 1
    ),
    clm AS (
      SELECT worker_provider, count(*)::int AS claimed_5m
      FROM challenge_assignments WHERE claimed_at > now() - interval '5 min' GROUP BY 1
    ),
    smp AS (
      -- 15-min window: the matrix only needs the 5-min rate + a recent "last
      -- sample" per cloud, and a 24h grouped scan over the time-unindexed
      -- samples table was too slow. Healthy clouds sample every second; a dead
      -- cloud (>15m) shows the ">2h" fallback in the UI.
      SELECT worker_provider,
        count(*) FILTER (WHERE started_at > now() - interval '5 min')::int AS sampled_5m,
        extract(epoch from now() - max(started_at))::int                   AS sample_age_s,
        max(started_at)                                                    AS last_sample
      FROM samples WHERE started_at > now() - interval '15 min' GROUP BY 1
    )
    SELECT c.worker_provider,
      hb.hb_age_s, hb.last_beat, coalesce(hb.n_workers, 0)::int AS n_workers,
      coalesce(clm.claimed_5m, 0)::int            AS claimed_5m,
      coalesce(smp.sampled_5m, 0)::int            AS sampled_5m,
      smp.sample_age_s, smp.last_sample
    FROM clouds c
    LEFT JOIN hb  ON hb.worker_provider  = c.worker_provider
    LEFT JOIN clm ON clm.worker_provider = c.worker_provider
    LEFT JOIN smp ON smp.worker_provider = c.worker_provider
    ORDER BY c.worker_provider
  `)) as unknown as Array<{
    worker_provider: string;
    hb_age_s: number | null;
    last_beat: string | Date | null;
    n_workers: number;
    claimed_5m: number;
    sampled_5m: number;
    sample_age_s: number | null;
    last_sample: string | Date | null;
  }>;

  // The 24h sparkline (fetchTimeline) is NOT fetched here: /status renders it
  // behind its own Suspense boundary (StatusTimelineSection) so a slow or failed
  // timeline read never blocks the live funnel + cloud matrix.

  // ── Stage states ────────────────────────────────────────────────────────
  const perMin = (n: number) => (n / 5).toFixed(0);

  const genState: StageState =
    f.gen_hb_age_s == null ? "down" : f.gen_hb_age_s > 120 ? "warn" : "ok";
  const dispatchState: StageState = f.dispatched_5m > 0 ? "ok" : "down";
  // ttl_min_s <= 0 means challenges are born already expired (generator clock
  // skew or a TTL misconfiguration): workers claim nothing while the generator
  // heartbeat and dispatch counters all look alive.
  const ttlState: StageState =
    f.ttl_min_s == null
      ? "unknown"
      : f.ttl_min_s <= 0
        ? "down"
        : f.ttl_avg_s != null && f.ttl_avg_s < 10
          ? "warn"
          : "ok";
  const claimState: StageState = f.claimed_5m > 0 ? "ok" : "down";
  const sampleState: StageState = f.sampled_5m > 0 ? "ok" : "down";

  const stages: PipelineStage[] = [
    {
      key: "generator",
      label: "Generator",
      state: genState,
      metric: f.gen_hb_age_s == null ? "no heartbeat" : `heartbeat ${f.gen_hb_age_s}s ago`,
      lastSeenAgeS: f.gen_hb_age_s,
      detail: "Leader is alive and holding the dispatch lock.",
    },
    {
      key: "dispatch",
      label: "Challenges dispatched",
      state: dispatchState,
      metric: `~${perMin(f.dispatched_5m)} / min`,
      lastSeenAgeS: f.dispatch_age_s,
      detail: "New challenges written with assignments fanned out to vantages.",
    },
    {
      key: "ttl",
      label: "Challenge TTL valid",
      state: ttlState,
      metric:
        f.ttl_avg_s == null
          ? "no recent challenges"
          : `avg ${f.ttl_avg_s}s · min ${f.ttl_min_s}s`,
      lastSeenAgeS: null,
      detail:
        ttlState === "down"
          ? "TTL is ≤0: challenges are born expired (generator clock skew). Workers will skip every challenge."
          : "expires_at − generated_at, both DB-clock. Should be ~30s.",
    },
    {
      key: "claim",
      label: "Assignments claimed",
      state: claimState,
      metric: `~${perMin(f.claimed_5m)} / min`,
      lastSeenAgeS: f.claim_age_s,
      detail: "Workers across all clouds are picking up assignments.",
    },
    {
      key: "samples",
      label: "Samples written",
      state: sampleState,
      metric: `~${perMin(f.sampled_5m)} / min`,
      lastSeenAgeS: f.sample_age_s,
      detail: "Benchmark results landing in the samples table, the end of the pipeline.",
    },
  ];

  const clouds: CloudRow[] = cloudRows.map((r) => {
    const state: StageState =
      r.hb_age_s == null
        ? "down"
        : r.sampled_5m > 0
          ? "ok"
          : r.claimed_5m > 0
            ? "warn" // claiming but not producing samples → wedged work loop
            : "down";
    return {
      worker_provider: r.worker_provider,
      label: WORKER_PROVIDER_LABELS[r.worker_provider] ?? r.worker_provider,
      state,
      hbAgeS: r.hb_age_s,
      nWorkers: r.n_workers,
      claimed5m: r.claimed_5m,
      sampled5m: r.sampled_5m,
      sampleAgeS: r.sample_age_s,
      lastBeatIso: r.last_beat == null ? null : new Date(r.last_beat).toISOString(),
      lastSampleIso: r.last_sample == null ? null : new Date(r.last_sample).toISOString(),
    };
  });

  const order: StageState[] = ["down", "warn", "unknown", "ok"];
  const worst = (states: StageState[]) =>
    order.find((o) => states.includes(o)) ?? "ok";
  const overall = worst([...stages.map((s) => s.state), ...clouds.map((c) => c.state)]);

  return {
    overall,
    stages,
    clouds,
    generatedAtIso: new Date().toISOString(),
  };
}

/**
 * NOT unstable_cache'd. /status is force-dynamic and must reflect LIVE DB state.
 * A data-cache wrapper here can get stuck serving a stale snapshot while
 * AutoRefresh + LiveAge keep advancing the "N ago" clocks — making a
 * fully-healthy fleet (heartbeats 0–3s old) read as stale-but-"Healthy". The
 * queries are cheap, indexed, recent-slice scans, so each render fetches fresh;
 * AutoRefresh (20s) and LiveAge keep an open tab current.
 */
export const fetchPipelineStatus = fetchPipelineStatusImpl;

/** Humanize an age in seconds → "3h 31m", "45s", "2d 4h". */
export function humanizeAge(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

/** Absolute UTC clock time `age` seconds before `nowIso`. */
export function brokeAtUtc(nowIso: string, ageS: number): string {
  const t = new Date(new Date(nowIso).getTime() - ageS * 1000);
  return t.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}
