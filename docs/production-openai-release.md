# Skinly OpenAI RC2: deployment and rollback runbook

This is a prepared release, not permission to deploy or make paid calls. No mobile code or mobile build changes are included. RC2 descends from RC1 5f4527e and changes only error normalization/accounting, regression tests and release tooling/docs; prompts, models and migrations are preserved. Models remain `gpt-5.4-mini-2026-03-17` and `gpt-6-luna`, SDK `openai@6.49.0`. Source, package lock, immutable Node base and exported AMD64 images form the release. Deploy the verified images; do not build on the VPS. Rebuilding source is not claimed to be byte-identical: Alpine package repositories and build timestamps are additional inputs.

The final real OpenAI smoke completed on 10–11 December 2026. See [current readiness](../READINESS.md) and the [sanitized live-smoke report](openai-rc2-live-smoke.md). Later Git hygiene/documentation commits do not replace frozen source `f28554e45ea34fb7e1abdd97a02b459ab737cbe3` or its verified image archives. Use that original source/tag and manifest for deployment preflight; do not rebuild or substitute images from the review branch.

## Artifacts and boundaries

The durable package contains `source/`, `release-manifest.json`, image archives, checksums, evidence and a readiness report. Backups with real data/secrets are private, outside Git and outside the VPS: `/Users/msvoronov/Documents/SkinlyBackups/2026-12-10-release-rc1`. Keep this directory private (0700; files 0600). Neither the database dump nor production `.env` belongs in the release checkout.

Local staging is Docker project `skinly-openai-rc2`: web on `http://127.0.0.1:3310`, second replica on port 3312. App and PostgreSQL share an internal network with no Internet route; only the fixed reverse proxy has an edge network. OpenAI is mocked. Production accounts and their linked profiles/history were removed from the staging database before starting the app. RC2 staging is a separate copy of the sanitized RC1 catalog with all user/accounting fixtures removed before startup. The verified original restore remains in RC1 `skinly_restore_verify`; RC1 and its artifacts are preserved. PostgreSQL uses tmpfs: Docker/container shutdown loses this disposable environment; the verified off-VPS dump remains the recovery source.

## Controls

* Daily limit: 20 generation attempts per authenticated user, UTC. Deletion does not reset the durable journal; a completed request replay does not create a model call. A failed retry consumes a new attempt.
* Monthly budget: serialized PostgreSQL reservations across processes. Backend code rejects limits above $10. Production overlay defaults to **$9.90 for application calls**, reserving $0.10 for the separate smoke ledger, so the planned combined ceiling is $10. The smoke ledger cap is cumulative across reruns, not per run. Do not delete or reset it. Other applications using the same OpenAI project must have their costs accounted for separately.
* SDK automatic retries are disabled. Explicit gateway retries, classifier, tool rounds and regeneration each reserve before HTTP and settle separately. Missing/ambiguous usage retains the reservation. Known validation codes before any response event are explicit rejections and never retried; a generic invalid_request_error type is nonretryable but alone does not prove a free rejection. Provider codes are retained as safe identifiers in the journal. SDK stream cancellation that ends without a terminal event is normalized as aborted, preserving its reservation and disabling retries. Once settled, a row is immutable to normal settlement: historical unknown holds require a separate billing reconciliation. HTTP status is never invented for a statusless SSE error. Reasoning tokens are already part of output tokens, not charged twice. Cache reads and 30-minute/12-hour writes are recorded separately.
* Every Responses request has `store:false`; encrypted reasoning continuation stays transient in the server tool loop. Catalog tools execute locally. Outbound text filters emails, explicit international phone numbers, API secrets and JWTs. Tool results drop account/auth identifiers. This is data minimization, not a guarantee that arbitrary free-text personal information is fully anonymized.
* Staging preloads never belong in production `NODE_OPTIONS`. Only `OPENAI_API_KEY` in a private backend env file is used. No API key is supplied at build time or to mobile code.

## API key (safe to perform before cutover)

The verified helper is already on the VPS. It requires a TTY, hides input, rejects command-line keys, writes atomically with mode 0600, and does not restart services:

```sh
ssh -t maksim@5.252.179.115 'python3 /home/maksim/.local/lib/skinly-openai-rc1/set-openai-key.py --file /home/maksim/.config/skinly/openai.env'
```

Never paste the key into chat, shell assignments, command arguments, Git, Docker build args or logs. Do not print `docker inspect` environment or full `docker compose config` after key entry.

## Before any approved cutover

1. Transfer the release package to a private directory, for example `/home/maksim/releases/skinly-openai-rc2`. Verify `SHA256SUMS`, load both release images with `docker load`, and compare image IDs to the manifest. Load/tag the archived old web image as `skinly-rollback:20261210` and verify its ID too. Keep production source and `.env` in `/opt/skinly` unchanged.
2. Refresh the production dump immediately before cutover and copy it off the VPS. The already verified backup records a point in time; it does not include later user writes.
3. Run the read-only preflight on the server after the key and images are present:

```sh
python3 /home/maksim/releases/skinly-openai-rc2/source/ops/openai/preflight-production.py \
  --release-dir /home/maksim/releases/skinly-openai-rc2/source \
  --manifest /home/maksim/releases/skinly-openai-rc2/release-manifest.json
```

It checks exact source/lock/image identities, nine existing migrations, private key-file mode, loopback web port and the actual PostgreSQL bind mount `/srv/skinly/postgres`. It accepts only the precisely recorded historical checksum exception below. Any new discrepancy requires investigation.

4. The EAS metadata for build 39 is verified, but its IPA artifact returns 404. Contract tests cover the available mobile source and actual backend SSE; an installed App Store 1.4/build 39 device still needs a final manual acceptance check.

## Paid smoke — completed and CLOSED; no additional calls authorized

The separately authorized RC2 session completed on 10–11 December 2026: four real Responses requests, three successful generations and one rejected validation request. New cost from received usage was $0.0010626. Combined known usage is $0.0028632; retained earlier unknown holds are $0.0146700. Therefore $0.0175332 of the shared $0.10 cap is occupied and $0.0824668 remains. These are usage-derived amounts and conservative reservations, not invoice reconciliation.

The old ledger rows and unknown holds were preserved; the RC2 session and temporary VPS staging were closed. Retain the ledger and closed-session markers. No repeat is required to close the RC1 validation-error defect: the live test already confirmed one attempt and no retry. Do not create a new state directory to bypass the cumulative cap. Any additional paid run requires separate authorization and must preserve the existing ledger.

Default command `node --import tsx scripts/smoke-openai-live.ts --plan` makes zero HTTP calls. Actual execution additionally requires `--execute` and `SKINLY_ALLOW_PAID_SMOKE=explicit`. It checks classifier JSON, main-model function calling and stateless continuation, using only synthetic text. Maximum three requests per attempt, 192 output tokens per call, SDK retries zero. Each request is reserved durably before sending. Unknown costs stay reserved; a stale lock requires review, not deletion and automatic retry.

After explicit authorization, on the VPS, load the tools tag from `release-manifest.json` into `SKINLY_TOOLS_IMAGE` (a nonsecret value), then:

```sh
install -d -m 700 /home/maksim/.local/state/skinly-openai-smoke
# SKINLY_TOOLS_IMAGE must equal the verified manifest tag.
docker run --rm --pull never --read-only --tmpfs /tmp \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges --log-driver none --ulimit core=0 \
  --env-file /home/maksim/.config/skinly/openai.env \
  -e SKINLY_ALLOW_PAID_SMOKE=explicit -e SKINLY_SMOKE_STATE_DIR=/state \
  -v /home/maksim/.local/state/skinly-openai-smoke:/state \
  "$SKINLY_TOOLS_IMAGE" node --import tsx scripts/smoke-openai-live.ts --execute
```

RC2 tools source permissions allow this non-root UID to read scripts; the image is checked with a private non-root writable test state. Never place the real key in a local test. No production database is attached. The ledger contains model/usage/cost/response IDs, not prompts or the key. Retain it beside deployment evidence. The $0.10 reserve remains excluded from the application's $9.90 ceiling.

## Approved deployment sequence (not executed)

Use a shell function, preserving BOTH existing production compose files and their bind mounts. Load the two nonsecret image tags from the manifest, rather than inventing tags:

```sh
RELEASE_DIR=/home/maksim/releases/skinly-openai-rc2/source
export SKINLY_RELEASE_IMAGE SKINLY_TOOLS_IMAGE
export OPENAI_ENV_FILE=/home/maksim/.config/skinly/openai.env
export SKINLY_ASSISTANT_BUDGET_USD=9.90
export ASSISTANT_ENABLED=false
skinly_release_compose() {
  docker compose -p skinly --project-directory /opt/skinly --env-file /opt/skinly/.env \
    -f /opt/skinly/docker-compose.yml -f /opt/skinly/docker-compose.prod.yml \
    -f "$RELEASE_DIR/docker-compose.openai.yml" \
    -f "$RELEASE_DIR/ops/openai/docker-compose.release.yml" "$@"
}
```

Schedule a short maintenance window. Stop only web, with time for existing requests to finish, **before** quota backfill; otherwise the old application could insert messages outside the new journal during cutover:

```sh
skinly_release_compose stop -t 300 web
skinly_release_compose --profile release run --rm --no-deps release-tools node_modules/.bin/prisma migrate deploy
skinly_release_compose up -d --no-deps --no-build --pull never web
```

Only migration `20261210010000_assistant_accounting` is pending. It adds accounting tables and backfills authenticated USER messages with their original timestamps, without inventing token costs. Confirm migration count 10 and no failed migration; check unauthenticated `/api/v1/me` returns 401, catalog GET returns 200, assistant returns 503 while disabled. Check current web image ID and PostgreSQL container identity/mount are unchanged except the intended web replacement. Do not use `compose down`, `down -v`, `db push`, `migrate reset`, or a broad `up` that may recreate PostgreSQL.

After reviewing the completed RC2 offline/staging/live evidence and accepting the installed mobile application check, enable AI by exporting `ASSISTANT_ENABLED=true` and recreating only web with the same `up -d --no-deps --no-build --pull never web` command. Monitor error codes, unknown/reserved costs, daily quota and monthly journal totals. Do not log complete requests, profiles, bearer tokens or environment.

## Rollback (prepared and locally boot-tested)

Use the archived old image and original production configuration; keep AI disabled because the old version has the quota-deletion bypass. Create a small override outside `/opt/skinly`:

```yaml
services:
  web:
    image: skinly-rollback:20261210
    environment:
      ASSISTANT_ENABLED: "false"
```

Apply it after `/opt/skinly/docker-compose.yml` and `/opt/skinly/docker-compose.prod.yml`, with project `skinly`, original `.env`, and `up -d --no-deps --no-build --pull never web`. Do not include the new OpenAI/release overlays in this rollback command. The old production image was boot-tested against the migrated local database using a SELECT-only role. Keep the additive tables and journal: dropping them is unnecessary and would erase quota/cost history. Database restoration is a separate disaster-recovery action, only after explicit assessment of writes since the snapshot; it is not the normal application rollback.

## Recorded pre-existing exceptions

* Migration `20260508165210_phase6_domain`: database checksum `94d56cedb450e827f67b93f5e5448b33204398df001bfd19c8c7b01aa82e48f6`; production source, archived production image and Git SQL all have `78515efb144d11c219c9cca1c3eb961ced2260bdfa25229da563cf643c109d4d`. Eight other historical checksums match. No migration history was rewritten. Restored database upgrade succeeds. The exact originally applied file is unavailable.
* Schema diff after upgrade only proposes removing manually managed `product_barcode_trgm`. Keep this index; do not apply the generated diff blindly.
* Dependency audit is not represented as completely clean: Prisma CLI transitive `effect`/`deepmerge-ts` remain flagged in the tools dependency tree; they are absent from the standalone web image. `next-intl` 3.x advisories affect its redirect middleware/experimental precompilation; this app uses its own middleware and does not enable that precompiler. Major Prisma/next-intl upgrades are outside this tested release. Next.js, sharp and nested PostCSS were patched within compatible versions. See final audit evidence.
