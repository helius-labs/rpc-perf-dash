import { test } from "node:test";
import assert from "node:assert/strict";
import { createDb } from "@rpcbench/db";

// The leader's advisory lock is released if its connection is ever recycled.
// createDb connects lazily, so these URLs are never dialed.
process.env.NEON_DATABASE_URL_DIRECT = "postgresql://user:pass@localhost/db";
process.env.NEON_DATABASE_URL_POOLED = "postgresql://user:pass@localhost/db";

function options(opts: Parameters<typeof createDb>[0]) {
  const client = (createDb(opts) as unknown as {
    $client: { options: { idle_timeout: unknown; max_lifetime: unknown } };
  }).$client;
  return client.options;
}

test("the leader-lock connection is never recycled", () => {
  const o = options({ mode: "direct", max: 1 });
  assert.equal(o.max_lifetime, null);
  assert.equal(o.idle_timeout, null);
});

test("pooled connections are still recycled", () => {
  const o = options({ mode: "pooled" });
  assert.equal(o.idle_timeout, 60);
  assert.ok(o.max_lifetime);
});
