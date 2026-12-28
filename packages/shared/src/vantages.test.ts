/** Run: `pnpm --filter @rpcbench/shared test` (node:test via tsx). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlockedVantage } from "./vantages.js";
import { GEO_REGION_MAP } from "./types.js";

test("blocks the unreachable TeraSwitch box, not the rest of Tokyo or TeraSwitch", () => {
  assert.equal(isBlockedVantage("teraswitch", "tokyo"), true);
  assert.equal(isBlockedVantage("teraswitch", "ams"), false);
  assert.equal(isBlockedVantage("aws", "ap-northeast-1"), false);
  assert.equal(isBlockedVantage("gcp", "asia-northeast1"), false);
});

test("ap-northeast keeps unblocked vantages", () => {
  const left = Object.entries(GEO_REGION_MAP).flatMap(([wp, regions]) =>
    Object.entries(regions)
      .filter(([region, geo]) => geo === "ap-northeast" && !isBlockedVantage(wp, region))
      .map(([region]) => `${wp}/${region}`),
  );
  assert.ok(left.includes("aws/ap-northeast-1"));
  assert.ok(left.includes("gcp/asia-northeast1"));
});
