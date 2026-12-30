/**
 * Regression test for the send tick's blockhash age. One blockhash shared across
 * the whole tick expired before the third scenario (orca_swap) was sent, so
 * every provider was scored not_landed. Run: `pnpm --filter @rpcbench/generator test`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { SendChallengeParams, Scenario } from "@rpcbench/shared";
import { runSendTick, type SendTickDeps } from "./send/tick.js";

const SCENARIOS: Scenario[] = ["transfer", "raydium_swap", "orca_swap"];

/** Record the order of slow DB reads, blockhash fetches and challenge inserts. */
function harness(vantageCount = 1) {
  const events: string[] = [];
  const created: { params: SendChallengeParams; tipSlot: bigint; ttl: number }[] = [];
  let n = 0;
  const deps = {
    db: {
      execute: async () => {
        events.push("fee");
        return [{ rate: 0.6 }];
      },
    },
    utility: {
      call: async (method: string) => {
        assert.equal(method, "getLatestBlockhash");
        n += 1;
        events.push(`blockhash${n}`);
        return { context: { slot: 100 + n }, value: { blockhash: `bh${n}`, lastValidBlockHeight: 1_000 + n } };
      },
    },
    sampleVantages: () =>
      Array.from({ length: vantageCount }, () => ({
        worker_provider: "aws",
        region: "us-east-2",
        egress_path: "aws-nat-a",
      })),
    scenarios: SCENARIOS,
    createChallenge: async (
      _db: unknown,
      c: { params: SendChallengeParams; ttl_seconds: number },
      ref: { tip_slot: bigint },
    ) => {
      events.push(`create:${c.params.scenario}`);
      created.push({ params: c.params, tipSlot: ref.tip_slot, ttl: c.ttl_seconds });
      return "id";
    },
  } as unknown as SendTickDeps;
  return { deps, events, created };
}

test("each scenario fetches its blockhash after the fee query, right before the insert", async () => {
  const { deps, events, created } = harness();
  await runSendTick(deps);
  assert.deepEqual(events, [
    "fee", "blockhash1", "create:transfer",
    "fee", "blockhash2", "create:raydium_swap",
    "fee", "blockhash3", "create:orca_swap",
  ]);
  assert.deepEqual(created.map((c) => c.params.recent_blockhash), ["bh1", "bh2", "bh3"]);
  assert.deepEqual(created.map((c) => c.params.last_valid_block_height), [1_001, 1_002, 1_003]);
  assert.deepEqual(created.map((c) => c.tipSlot), [101n, 102n, 103n]);
});

test("a challenge expires well inside the ~30s a blockhash lasts at 200ms slots", async () => {
  const { deps, created } = harness();
  await runSendTick(deps);
  for (const c of created) assert.ok(c.ttl <= 15, `ttl ${c.ttl}s`);
});

test("no vantages: nothing is read or created", async () => {
  const { deps, events } = harness(0);
  await runSendTick(deps);
  assert.deepEqual(events, []);
});
