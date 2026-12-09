# Start Now HQ handoff

## Current phase

Engineering workspace isolation, before write-capable agent execution. This checkout has no commits or prior handoff, implementation plan, or progress documents. Preserve the untracked baseline. The dashboard module inventory in `apps/web/app/(app)/modules/page.tsx` records implemented, partial, and planned features.

## Completed

- Tenant-scoped product lookup for mission creation, repository context, schedule updates, and knowledge ingestion. Existing inconsistent mission references cannot load another tenant's product.
- Schedule validation uses BullMQ's cron implementation. Maintenance skips invalid persisted patterns, removes obsolete registrations, and scans all scheduler entries.
- GitHub checkout refresh publishes a complete path per repository and commit. Existing missions keep their initial checkout. Concurrent refreshes converge. Old checkout paths are preserved. Snapshot retention is outstanding.
- Restored backend build scripts and ESLint. Integration tests allocate and clean up their own PostgreSQL database per run.

## Files

Product ownership changes span `packages/database/src/{products,index}.ts`, `packages/knowledge/src/store.ts`, orchestration missions, and API mission/org routes. Scheduler changes are in orchestration queues and scheduler main. Snapshot code is in integrations repo-analysis. Regression coverage is in unit checkout/orchestration and integration orchestration. Build and lint changes affect the root manifest, lockfile, eslint.config.mjs, three backend app manifests, and lint fixes in API auth, shared redact and orchestration executions. Integration setup and harness changed.

## Verification

63 unit tests passed, including a real local Git fixture with overlapping clones, a branch advance, and a failed checkout. 28 PostgreSQL integration tests passed. Typecheck and all app builds passed after the final checkout change. Lint baseline has 14 explicit-any warnings. The disposable Docker check passed on the cached HQ image: non-root execution, loopback-only networking, read-only source and root filesystem, and a writable temporary work directory. It is a fixture test; the worker has no write grants. Real provider execution, production integrations, interactive UI, and release workflows are unverified.

## Resume

1. Run `pnpm.cmd lint`, `pnpm.cmd typecheck`, `pnpm.cmd test`, `pnpm.cmd test:integration`, and `pnpm.cmd build`. Integration tests need local PostgreSQL with pgvector and create-database permission.
2. Implement disposable write workspaces from pinned snapshots. Verify filesystem, credentials, process and network isolation before granting writes or running repository-defined tests. Docker Desktop is available outside the managed shell. The offline smoke test is `node scripts/verify-workspace.mjs hq-api:test`. It uses a locally cached image and a temporary fixture.
3. Wire test results and artifacts to missions, then implement approval-bound GitHub pull requests and releases. Remaining dashboard and business modules are listed in the module inventory.
