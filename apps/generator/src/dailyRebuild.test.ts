import { test } from "node:test";
import assert from "node:assert/strict";
import { DailyRebuildSchedule, type DailyLookback } from "./dailyRebuild.js";

const at = (iso: string) => Date.parse(`${iso}Z`);

async function tick(s: DailyRebuildSchedule, iso: string): Promise<DailyLookback | null> {
  let built: DailyLookback | null = null;
  await s.run(async (lookback) => {
    built = lookback;
  }, at(iso));
  return built;
}

test("first build after a start covers yesterday, then today every 30 min", async () => {
  const s = new DailyRebuildSchedule();
  assert.equal(await tick(s, "2026-12-28T12:00:00"), "1 day");
  assert.equal(await tick(s, "2026-12-28T12:05:00"), null);
  assert.equal(await tick(s, "2026-12-28T12:25:00"), null);
  assert.equal(await tick(s, "2026-12-28T12:30:00"), "0 days");
  assert.equal(await tick(s, "2026-12-28T12:35:00"), null);
});

test("yesterday gets one final build once midnight UTC has settled", async () => {
  const s = new DailyRebuildSchedule();
  await tick(s, "2026-12-28T23:50:00");
  assert.equal(await tick(s, "2026-12-29T00:05:00"), null);
  assert.equal(await tick(s, "2026-12-29T00:10:00"), "1 day");
  assert.equal(await tick(s, "2026-12-29T00:15:00"), null);
  assert.equal(await tick(s, "2026-12-29T00:40:00"), "0 days");
});

test("a start just after midnight still gets the final build", async () => {
  const s = new DailyRebuildSchedule();
  assert.equal(await tick(s, "2026-12-29T00:01:00"), "1 day");
  assert.equal(await tick(s, "2026-12-29T00:06:00"), null);
  assert.equal(await tick(s, "2026-12-29T00:11:00"), "1 day");
});

test("a failed build is retried on the next tick with the same coverage", async () => {
  const s = new DailyRebuildSchedule();
  await tick(s, "2026-12-28T23:50:00");
  await assert.rejects(
    s.run(() => Promise.reject(new Error("statement timeout")), at("2026-12-29T00:10:00")),
    /statement timeout/,
  );
  assert.equal(await tick(s, "2026-12-29T00:15:00"), "1 day");
});

test("a full day of 5-min ticks: 49 or fewer builds, exactly one covering yesterday", async () => {
  const s = new DailyRebuildSchedule();
  await tick(s, "2026-12-28T23:55:00");
  const built: Array<DailyLookback | null> = [];
  for (let ms = at("2026-12-29T00:00:00"); ms < at("2026-12-30T00:00:00"); ms += 300_000) {
    built.push(await tick(s, new Date(ms).toISOString().slice(0, -5)));
  }
  assert.equal(built.length, 288);
  assert.equal(built.filter((b) => b === "1 day").length, 1);
  assert.ok(built.filter((b) => b !== null).length <= 49);
});
