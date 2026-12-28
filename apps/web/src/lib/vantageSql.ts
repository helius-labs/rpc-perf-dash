import { sql } from "drizzle-orm";
import { BLOCKED_VANTAGES } from "@rpcbench/shared";

/**
 * `AND NOT (...)` clauses that drop blocked vantages from a `worker_heartbeat`
 * read. They still heartbeat but get no work, so without this they show up as
 * live vantages with zero samples. Append after an existing WHERE condition.
 */
export function andNotBlocked() {
  return sql.join(
    BLOCKED_VANTAGES.map(
      (v) => sql`AND NOT (worker_provider = ${v.worker_provider} AND region = ${v.region})`,
    ),
    sql` `,
  );
}
