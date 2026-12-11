# Skinly OpenAI RC2 — release readiness

Updated 12 December 2026. **The real OpenAI smoke passed; production cutover and installed-iPhone acceptance remain outstanding.** This document updates the pre-smoke readiness record without modifying the archived release package.

## Frozen release identity

| Artifact | Identity |
|---|---|
| Source | `f28554e45ea34fb7e1abdd97a02b459ab737cbe3` |
| Source tag | `skinly-openai-rc2-f28554e` |
| Web image | `sha256:66ad17b31e7650019a424f38755efe52b132ac06d5bb48c6b5a9a3251aacb1e9` |
| Tools image | `sha256:f147374dac1fe889e6816373aa651a276ff551666d93d02c8144294f3f523c5f` |

The Git review branch adds ignore rules, removes an accidental temporary-worktree gitlink and updates documentation. It does not change RC2 application code, prompts, models, package lock, Prisma migrations or images. Deploy only the original verified image archives with the original release source/manifest. A later documentation commit is not a rebuilt release candidate.

## Completed checks

- Automated RC2 evidence: 333 backend checks, 80 golden cases, 3,509 compatibility cases, 88 mobile mock checks, 14 staging HTTP checks and four mobile-parser chunkings passed.
- Parallel HTTP quota: two replicas admitted 20 of 30 attempts; deleting dialogs did not reset the quota. Parallel monthly reservations did not exceed the configured ceiling.
- Real OpenAI smoke on 10–11 December: both selected models generated successfully; the application HTTP/SSE route and a catalog function call passed.
- Real HTTP 200/SSE `invalid_function_parameters`: one request, no retry, provider error code preserved, only the rejected request's reservation released.
- Ambiguous transport failures retained reservations in an offline fault-injection check. Historical real unknown holds were not reset.
- Secret/log and production-isolation checks passed in that session; the temporary live staging was removed after evidence archival.

See the [live-smoke report](docs/openai-rc2-live-smoke.md) for costs, evidence hashes and limits of these checks. The automated suites are historical results for the frozen RC2, not claims of a new run during Git publication.

## Outstanding release conditions

1. Accept the installed App Store iOS 1.4/build 39 on a physical device. EAS metadata, mobile-source tests and the HTTPS proxy test on Mac do not establish this acceptance. The prepared mock-staging scenario requires no paid calls or new mobile build.
2. Immediately before an authorized cutover, take a fresh off-VPS production backup and run the read-only preflight. Previously restored backups remain valid for their snapshot time.
3. Obtain authorization for cutover and follow the [deployment/rollback runbook](docs/production-openai-release.md). Publication of this branch does not authorize production changes.

The documented first-migration checksum exception is unchanged and did not block the verified additive migration path. Do not rewrite Prisma history or remove the manually managed index. Existing dependency-audit warnings remain documented in the runbook. No new RC2 code blocker was found by the completed tests.

Application limits remain 20 daily attempts per user and $9.90 per UTC month. The cumulative smoke cap remains $0.10; all old reservations are retained. No additional LLM calls, production migration, deployment or mobile build is part of this Git publication.
