# TASK_PROGRESS — Agent Resource Access Layer audit & fix

Resume protocol: read this file, run `git status`/`git diff --stat`, continue at **Exact next action**.

## Objective
End-to-end audit and fix of the Agent Resource Access Layer in Start Now HQ: product context, GitHub
read-only source access, Vercel read-only deployment info, shared org memory, web-access policy,
mission execution/resource checks/blocked-mission recovery, UI indicators. Final proof must be a
real (non-mocked) agent run: read a source file citing path:line, retrieve Vercel deployment info,
access a prior mission report, complete a task and update mission progress.

## Acceptance criteria
1. Product liveUrl persists (manual PATCH + Vercel alias backfill, never overwriting a manual value).
2. Missions are associated to products (explicit productId; legacy `[Product: X]` prefix backfill).
3. Authorized agents get product context; department scoping enforced.
4. Read-only repo access via snapshot pinned to commit; no credentials reach agents.
5. Vercel deployments/build log via backend-fetched, credential-free snapshot tool.
6. Prior mission reports/task outputs retrievable, org + product isolated.
7. Web access only for external research; cached research reused; no silent grant degradation.
8. Pre-dispatch resource checks; BLOCKED status/resume/recovery without duplicate executions.
9. UI shows resource grants per execution.

## Confirmed root causes (from Codex work + review)
- Provider routing silently dropped `workspaceRead`/`webAccess` needs when no provider satisfied them → agents ran without access and reported blockers (`providers.ts routeFor`).
- CLI adapters ran with cwd = checkout and native shell tools; replaced by an MCP read-only server
  reading Git blobs from the pinned snapshot (`repository-reader.mjs`) so symlinks/untracked files never leak.
- Integration refresh only on manual request; no snapshot/commit tracking → stale or missing checkouts.
- Vercel connect never wrote `liveUrl`; ProductBody accepted non-http URLs.
- Knowledge search lacked mission/product isolation for mission-scoped docs; task results were never ingested.
- `doomedTasks` ignored `blocked` deps; BLOCKED missions were never re-ticked.
- `git` checkout could pick up a host credential helper.

## Completed (by Codex, uncommitted; verified by Claude where noted)
- apps/api/src/resource-sync.ts: periodic (15 min) GitHub snapshot + Vercel deployments/build-log refresh; `fillProductionUrl`.
- apps/api/src/main.ts: 60s refresh loop with graceful shutdown.
- apps/api/src/routes/products.ts: repo-to-other-product conflict, Vercel transactional sync + build log, URL validation, refresh via resource-sync.
- packages/provider-adapters: resource-tools.ts + repository-reader.mjs MCP server (list_files, read_file, vercel_deployment_info); claude-code & codex adapters use it; codex web_search disabled, shell disabled for read-only.
- packages/orchestration missions.ts: product backfill, department access checks, readableSnapshot, deferral ("Waiting for …") + BLOCKED/resume, legacy blocked-task revival (once), Vercel snapshot, web cache, knowledge from prior completed missions, resource indicators in execution input.
- executions.ts: re-validate grants at run time; ingest task results + web research into knowledge; row locks on finalize.
- knowledge/store.ts: mission→product isolation, matchAnyTerm.
- dag.ts: blocked deps doom dependents.
- compose files: workspaces mounted read-only for API? (see Known issues).
- Web UI: resource indicators, product scope select, liveUrl form, snapshot badge.
- Tests: api.test.ts (URL persistence), orchestration.test.ts (blocked propagation), live-resource-read.test.ts (opt-in real agent, `HQ_VERIFY_REAL_AGENT=1`).

## Claude session 2026-12-10 — verification & fixes
- Verified all Codex changes: typecheck clean, lint 0 errors, build OK (api/worker/scheduler/web).
- Compose mounts verified: API (sole checkout writer) stays rw; worker mounts workspaces `:ro`
  (worker writes only to os.tmpdir; implementation patches are stored as artifacts, not applied).
- Production image runs packages from source via tsx, so `repository-reader.mjs` ships; `git` is installed.
- Codex CLI 0.175.0 confirmed to accept `--disable shell_tool|unified_exec` and `web_search` config.
- Hardening: `read_file` refuses tracked secret files (.env*, except .example/.sample/.template/.dist; *.pem/.key/.p12/.pfx; id_rsa/ed25519/ecdsa).
- Added tests/unit/repository-reader.test.ts (real MCP stdio session against a temp Git repo).
- live-resource-read.test.ts now takes `HQ_VERIFY_PROVIDER` (default codex).

## Pending
- [ ] Live Vercel leg (needs a read-scoped Vercel token; none on this machine). Command below.
- [ ] Production deploy + smoke test (not authorized in this session).
- [ ] Follow-up (non-blocking): `refreshIntegration` holds a DB transaction + row lock across network
      git clone/Vercel calls; consider moving network I/O outside the transaction for large repos.

## Changed files
Modified: apps/api/src/{main.ts,routes/missions.ts,routes/products.ts}; apps/web/app/(app)/{missions/[id],missions/new,products/[id]}/page.tsx;
apps/web/lib/types.ts; compose.vercel-vps.yml; docker-compose.yml; packages/integrations/src/{github,repo-analysis,vercel}.ts;
packages/knowledge/src/store.ts; packages/orchestration/src/{dag.ts,service/executions.ts,service/missions.ts,service/providers.ts};
packages/provider-adapters/src/{claude-code,codex,types}.ts; tests/integration/{api,orchestration}.test.ts.
New: apps/api/src/resource-sync.ts; packages/provider-adapters/src/{resource-tools.ts,repository-reader.mjs};
tests/integration/live-resource-read.test.ts; tests/unit/repository-reader.test.ts; TASK_PROGRESS.md.

## Test results (2026-12-10)
- `pnpm typecheck`: pass. `pnpm lint`: 0 errors, 35 explicit-any warnings (baseline style).
- `pnpm test`: 10 files, 103 tests pass.
- `pnpm test:integration`: 33 pass, 3 skipped (opt-in live/sandbox tests).
- `pnpm build`: all apps build.
- LIVE (real Claude Code CLI, isolated test DB, clone of HEAD 3bf7d2d):
  `HQ_VERIFY_REAL_AGENT=1 HQ_VERIFY_PROVIDER=claude-code npx vitest run --config vitest.integration.config.ts tests/integration/live-resource-read.test.ts` → PASS (63s)
  - Agent read packages/orchestration/src/dag.ts via MCP `read_file`, cited `dag.ts:78` (correct declaration line); tool_use event recorded.
  - Task completed → review → mission COMPLETED (progress synchronized).
  - Second mission retrieved the prior mission's final report and cited its exact `artifact:<uuid>`.
  - Vercel leg SKIPPED: no VERCEL_TOKEN/VERCEL_PROJECT_ID available.

## Known blockers
- No Vercel credential on this machine → live Vercel retrieval unverified (unit tests cover client/error mapping).
- Codex subscription quota reported exhausted; live run used claude-code instead.

## Exact next action
1. Run the Vercel live leg:
   `HQ_VERIFY_REAL_AGENT=1 HQ_VERIFY_PROVIDER=claude-code VERCEL_TOKEN=<read token> VERCEL_PROJECT_ID=<prj_...> [VERCEL_ORG_ID=<team_...>] npx vitest run --config vitest.integration.config.ts tests/integration/live-resource-read.test.ts`
2. Commit, then deploy with authorization (see below).

## Deployment / production verification
Not deployed. No production data touched. Deploy (on VPS, existing compose files, volumes preserved):
  `docker compose -f docker-compose.yml -f compose.vercel-vps.yml build api worker scheduler web`
  `docker compose -f docker-compose.yml -f compose.vercel-vps.yml up -d api worker scheduler web`
Smoke test: open a product → GitHub card shows "read-only checkout @ <sha>" and Production URL is set;
create a product mission asking to cite a file as path:line → execution row shows
"Source @ <sha> | N memory excerpts | Vercel snapshot | Web off"; mission reaches COMPLETED; previously
BLOCKED source-access missions auto-resume once (check no duplicate executions per task).
