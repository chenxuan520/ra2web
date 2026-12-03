# Repository guide

## Layout and tools

- `ts-redalert2/`: React/TypeScript game, Vite frontend, Bun gateway and tests.
- `pvpgn-server/`: C++ PvPGN server. Keep its existing conventions and license notices.
- `deploy/`, `Dockerfile`, `compose.yaml`: combined deployment and resource preparation.
- Use Bun with the committed `ts-redalert2/bun.lock`; install with `bun install --frozen-lockfile`. Docker currently uses Bun 1.3.14. Do not rewrite lockfiles as part of unrelated changes.
- Run frontend commands from `ts-redalert2/`. Use `bun run dev:bun` for the HTTPS development server on port 4000. Repository-wide Compose commands run from the root.

## Implementation

- Inspect the working tree and relevant code before editing. Preserve unrelated user changes.
- Follow existing TypeScript conventions and `@/` imports; keep changes focused on the requested behavior.
- Game simulation and built-in AI must remain deterministic: use simulation ticks and the game random API, with stable tie-breaking. Do not use wall-clock timing or `Math.random()` for gameplay decisions.
- Issue AI commands through the existing actions/production APIs. Preserve visibility rules, resource costs, prerequisites and unit ownership. Avoid repeatedly interrupting attack animations or pathfinding with redundant orders.
- Preserve numeric enums, packet formats and shared simulation behavior used by online games and replays. Consider effects on saved lobby options when changing difficulty choices.
- Keep normal and highest-difficulty behavior explicit. Stronger AI needs scenario-based evidence; do not claim unbeatable behavior based on unit tests alone.
- Evaluate AI upgrades against a frozen historical bot and previous candidates in the real simulation. Use fixed seeds, swap starting positions, keep resources and game handicaps identical, and retain per-game metrics. Report time limits as draws, runtime failures as errors, and compare more than one map before generalizing win rates.
- **Benchmark/qualification batches are parallel by default.** Never run long serial ladders: split matches into shards keyed by (opponent, map, seed, matchup) and drain them through a bounded worker pool (see the canonical sharded runner at `ts-redalert2/.artifacts/research-1006/20261124/strategy-phase14/run-parallel.ts`). Keep the integrity contract unchanged: fresh out directories only, never overwrite a completed report, zero runtime errors required, every time limit kept as a draw, sources/rules/version hashes recorded. Machines are multi-core by policy (64-core/200G class) — leaving them idle while a batch crawls is a defect, not caution.
- **Iteration acceptance gate (user-set): mirror matchups must not regress to losses.** Any new candidate version must show zero losses in `Russians:Russians` and `Americans:Americans` on the standard ablation16 screen before it may proceed to arena64; a mirror loss invalidates the candidate regardless of gains elsewhere. Diagnose mirror failures from per-tick telemetry first (economy breakpoints, unit composition at the first engagement), then change the smallest mechanism that explains the failure.
- Use Iraqi desolators primarily for positional defence and area denial. Keep radioactive ground clear of friendly infantry and production exits. Transport insertion is a separate flank tactic; follow real boarding/unloading and preserve a passenger's identity while it is removed from the world. Read the actual unit rules: the shipped HARV and CMIN are immune to radiation.
- Report actual matrix feature events separately from preplaced mechanics fixtures. A deployment, detachment or Capture command alone does not prove damage, a successful raid or an enemy engineer capture. Preserve missing telemetry as missing data rather than a recorded zero.
- Do not commit game resource archives, dependencies, build outputs, credentials or local runtime data. Preserve existing license and attribution notices.

## Verification

- Add focused regression tests for gameplay, strategy, production and networking changes, including failure cases. Documentation-only changes need a diff/link review rather than a full suite.
- Run `bun run typecheck:entry`, `bun run typecheck:server` and `bun run build` for affected TypeScript changes.
- Run focused tests during development and `bun test` before finishing gameplay changes. Existing resource tests use `/tmp/opencode`; create it with `mkdir -p /tmp/opencode` first.
- Real PvPGN tests require `PVPGN_TEST_PREFIX`. Resource tests require their documented `RA2_*` inputs. Report skipped tests and missing prerequisites accurately.
- Browser multiplayer verification uses `bun run test:online` with an existing Chrome and a running game service; see `ts-redalert2/README.md` for modes and configuration.
- Review `git diff --check` and the final diff. Report what changed, validation results and any unverified behavior. Push when the user has authorized repository updates; never force-push as a routine step.
