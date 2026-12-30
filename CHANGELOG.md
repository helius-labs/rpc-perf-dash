# Changelog

Product releases for the RPC Benchmark Dashboard, following
[semantic versioning](https://semver.org/). This tracks the software: features,
DB schema, infra, and fixes. Methodology and scoring behavior is documented in
[`docs/methodology.md`](docs/methodology.md).

## 1.3.2 — 2026-12-30

- **Orca sends no longer go out with an expired blockhash.** The send tick fetched
  one blockhash, then did each scenario's database work in turn. Transfers landed
  about 12s into the tick, Raydium swaps about 24s, and Orca swaps, third in line,
  usually missed the ~32s blockhash lifetime. About 18% landed on every provider,
  which pulled the board's landing rate down to about 69% and pushed the adaptive
  fee to its cap. Each scenario now gets a fresh blockhash right before its
  challenge is created.
- Send challenges expire after 15s instead of 30s, so a late claim is skipped
  rather than scored as a miss. The fee controller's landing-rate query now names
  the send targets so it can use the existing index.
- Results recorded before this deploy aren't corrected. Deploy: generator only
  (`SENDS_ENABLED=true`), no migration.

## 1.3.1 — 2026-12-28

- **Generator no longer restarts every 30-60 minutes.** postgres.js closes each
  connection after a random 30-60 minutes by default. That dropped the leader's
  advisory lock, so the generator exited and the standby took over, about 50
  times a day, each time rebuilding two days of daily aggregates. Direct
  connections now stay open. Deploy: generator only, no migration.

## 1.3.0 — 2026-12-28

- **Triton retired from the read and send boards.** We no longer have access to
  an endpoint: every retained request (since 2026-11-28) returned HTTP 403. The
  registry row stays with `benchmarked: false` so the generator's provider seed
  clears the DB flag. The panel is now Helius, Alchemy, Quicknode, Chainstack.
- Consensus floors move on three methods. `simulateBundle` goes to
  `{ minGroup: 2, minVoters: 2 }` (Helius, Alchemy; it could never reach three
  answers before). `getStakeMinimumDelegation` and `getTokenLargestAccounts` go
  to `{ minGroup: 2, minVoters: 3 }`.
- `METHODOLOGY_VERSION` stays at **4**. Removing a provider normally bumps it;
  this one cast no votes in retained history, so a bump would have emptied every
  board without changing what the other methods measure.
- `TRITON_URL` is gone from the worker secret lists. The next `terraform apply`
  deletes that GCP secret. It stays in the CDK secret template on purpose:
  editing the template makes CloudFormation overwrite `rpcbench/env` with
  placeholders.
- **`BLOCKED_VANTAGES`** (`packages/shared/src/vantages.ts`): vantages that get no
  work even while they heartbeat. TeraSwitch Tokyo is retired.
- **Fixes.** Cloudflare's Dallas PoP (`dfw`) maps to North America East; its
  samples were missing from every board. The 5-minute rollup and the hourly send
  rollup start on a bucket boundary, so their last pass no longer replaces a full
  bucket with part of its samples. History isn't backfilled.
- **Less database load.** The daily aggregates are rebuilt about every 30 minutes
  instead of every 5, with one final pass per day after midnight UTC
  (`DailyRebuildSchedule`). Views over 7 days can lag by up to ~35 minutes. The
  send leaderboard only rewrites the buckets that were just rebuilt, instead of
  its whole history, and the send rollup jobs can no longer overlap themselves.
- Deploy: no migration. Web auto-deploys on merge; then the generator
  (`SENDS_ENABLED=true`), then the workers with `SKIP_TSW=1`. Don't reseed
  `rpcbench/env` without `TRITON_URL` until the AWS workers are on this version.

## 1.2.2 — 2026-08-31

- **Quicknode votes on `getTransactionsForAddress` again.** Its variant had
  been declared `unsupported_methods` because it was non-comparable by
  construction: a bare-array result instead of the `{data, paginationToken}`
  envelope, always-full details (ignoring `transactionDetails: "signatures"`),
  `filters.slot.lte` ignored, string `commitment` rejected with -32602, and
  `maxSupportedTransactionVersion` required even in signatures mode. Re-probed
  live 2026-08-31: every one of those five defects is gone, and its responses
  are byte-equal with Helius and Alchemy across 12 challenges × both buckets ×
  cold+warm (72 samples, zero divergence). Removing the declaration restores a
  3-voter panel.
- Second panel change for the method inside a month, after Triton's drop in
  1.2.1 below took it to 2 voters. The floors go back from the relaxed
  `{ minGroup: 2, minVoters: 2 }` pairwise-agreement pair to
  `{ minGroup: 2, minVoters: 3 }` — all three must answer, and a 2-1 split is
  decided with the deviator attributed.
- `METHODOLOGY_VERSION` stays at **4**, as it did for the 2026-08-20 change, so
  history is preserved rather than reset. Consequence: this method's
  correctness series changes shape twice within version 4 — a step there is a
  rule change, not a provider regression. Documented in
  `docs/methodology.md` § Consensus and on the methodology page.
- Deploy: generator + workers + web (no DB migration). The panel size is
  compiled into `@rpcbench/shared`, so the generator and every worker lane must
  ship for scoring to change; web carries the methodology-page and changelog
  copy and auto-deploys on merge to `main`.

## 1.2.1 — 2026-08-20

- **Triton dropped `getTransactionsForAddress`.** Its endpoint began returning
  -32601 "Method not found" for the method, 100% of calls, while every other
  method on the same endpoint stayed healthy (verified by direct probe and
  against the fleet: all retained samples `rpc_error`, zero `correct`).
  Declaring it `unsupported_methods` scores Triton on reliability there rather
  than marking it wrong on a method its tier no longer serves.
- Left undeclared, its error body scored as a `correctness_failure` AND held
  the panel at 2 usable voters against a 3-voter floor, so every gTFA challenge
  fleet-wide resolved `no_consensus` — the method went dark on the boards.
- Took the panel to 2 voters (Helius, Alchemy), relaxing both floors to
  `{ minGroup: 2, minVoters: 2 }`: a pairwise byte-equal agreement check with
  no tie-breaker, weaker than a majority vote and documented as such. That
  regime lasted eleven days, until 1.2.2 above.
- `METHODOLOGY_VERSION` held at 4 — see the carve-out in
  `packages/shared/src/timing.ts`.

## 1.2.0 — 2026-07-28

- Added a **transaction-sending ("sends") archetype** and a new **Sends**
  leaderboard tab (`/sends`). Instead of consensus-scored reads, it broadcasts
  real transactions through competing send paths and scores them against the
  chain on two axes: landing rate (reliability) and slot latency (latency).
  Scenarios: `transfer`, `raydium_swap`, `orca_swap`.
- **Confirmation folded into the generator** (no separate service): a ~2s poll
  loop reads in-flight sends and classifies them via `getSignatureStatuses`
  (landed / reverted / not_landed / submit_error) with a single-winner write,
  reaping unlanded sends at ~80s. No Yellowstone/gRPC dependency.
- Migration `0002`: an `archetype` discriminator on `challenges` /
  `challenge_assignments`; new `send_pending`, `landing_tx_results`,
  `landing_wallet_balances`, `send_wallets`, `send_service_status` tables; and
  `send_rollups_5m` / `send_rollups` / `send_leaderboard_agg` precompute.
  Additive — read scoring semantics are unchanged, so no read-methodology
  redeploy is required.
- Send targets: the **5 benchmarked read providers** (Helius, Alchemy, Triton,
  Quicknode, Chainstack). We measure plain JSON-RPC `sendTransaction` on each
  provider's standard endpoint — **no tips, no relays, no premium send paths** —
  an apples-to-apples landing comparison. Sends reuse the already-seeded read
  URLs, so there are **no new worker secrets**.
- New secret: generator-only `SEND_MASTER_KEYPAIR` (funds the send wallets). The
  generator's confirm poll reuses the shared `UTILITY_RPC_URL` — no dedicated
  confirm secret. Swap pool config in `SEND_RAYDIUM_CONFIG` / `SEND_ORCA_CONFIG` +
  `SEND_POOL_RPC_URL` for pool reads. Gated by the `SENDS_ENABLED` kill-switch
  (off = no send challenges, no SOL spent).
- New **send methodology version** (`SEND_METHODOLOGY_VERSION`), versioned
  independently of the read `METHODOLOGY_VERSION` (still 4).

## 1.1.0 — 2026-07-23

- Added Chainstack to the benchmarked panel (now five providers: Helius,
  Triton, Alchemy, Quicknode, Chainstack). Verified live against a Chainstack
  mainnet endpoint across all ~45 emitted methods: `simulateBundle` and
  `getTransactionsForAddress` aren't served (Jito extension / custom indexer
  API, same as the existing Quicknode exclusions), and `getTokenLargestAccounts`
  is restricted to dedicated nodes on the shared tier. Every other method is
  fully supported.
- Bumped `METHODOLOGY_VERSION` to 4: adding Chainstack changes
  `getStakeMinimumDelegation`'s consensus rule from a relaxed 2-of-3 majority
  to the default 3-of-4 strict majority (a real decision-rule change, not just
  more data), so results before and after this change are scored under
  different semantics and must not be blended. Deploying this requires the
  full-fleet redeploy in `docs/operations.md` § "Quick reference: full prod
  deploy after a methodology change."

## 1.0.0 — 2026-07-17

First public release.

- Majority-consensus correctness across the benchmarked panel (Helius, Triton,
  Alchemy, Quicknode), with honeypot spot-checks as the anti-gaming backstop.
- ~45 read methods with per-method projection and equivalence rules.
- Commit-reveal challenge protocol with a 30s TTL and honeypot spot-checks.
- Per-region, per-egress vantages; filterable leaderboard scoring latency, win
  rate, reliability, correctness, and freshness.
- Reproducible end-to-end against your own Postgres and provider keys.
