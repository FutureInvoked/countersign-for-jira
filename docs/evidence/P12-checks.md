# P12: static checks (2026-11-09 22:40 CET)

Run in `repo/app` with Node 24.22.2, Forge CLI 15.1.0, on commit 75fcaa1.

| Check | Command | Result | Criterion |
|---|---|---|---|
| Runs on Atlassian | `forge eligibility -e staging` | "The version of your app [2.9.0] that's deployed to [staging] is eligible for the Runs on Atlassian program." | A-30 pass |
| Forge lint | `forge lint` | "No issues found." | A-26 pass |
| Types | `npm run typecheck` (tsc --noEmit) | 0 errors | A-26 pass |
| Manifest | `npm run check-manifest -- --strict` | "manifest ok" (all SPEC §3 modules, unique keys, no permissions.external) | A-29 pass |
| Tests + coverage | `npx vitest run --coverage` | 20 files, 274 tests passed; src/core lines 97.85%, statements 96.62%, functions 98.09%, branches 89.53% | A-25 pass (≥ 90% lines) |
| Secrets | `bash tools/secret-scan.sh` | "secret-scan: clean" | A-27 pass |

Per-file core coverage (lines): canonical 100, executor-plan 95.38, ledger 96.29, policy-history 100, policy 98.82.
Lowest branch coverage: executor-plan.ts 82.73% (not a criterion; noted for later).
