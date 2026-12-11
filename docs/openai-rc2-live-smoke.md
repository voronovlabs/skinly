# RC2 real OpenAI smoke — sanitized evidence summary

Executed 10–11 December 2026 (Europe/Moscow), against immutable RC2 `f28554e45ea34fb7e1abdd97a02b459ab737cbe3`. This is a summary of the archived session, not a new test execution. Raw databases, credentials, provider response identifiers and HTTP histories are not published here.

## Results and limits

| Check | Result |
|---|---|
| Authorization and generation | `gpt-6-luna` classifier and `gpt-5.4-mini-2026-03-17` main model succeeded |
| Application HTTP route | Synthetic account, bearer authentication, conversation, response, history and idempotent replay passed; replay added no model call |
| SSE | Original RC2 web image produced the existing events; the mobile parser accepted four chunk sizes. The orchestrator buffers the main text before validated UI delivery; this does not prove token-by-token UI streaming |
| Catalog tool | Main model generated `search_products`; JSON arguments parsed and the registry executed against a synthetic product. No additional model continuation after the tool result was purchased |
| RC1 regression | Real HTTP 200 / `text/event-stream` carried `invalid_function_parameters`; one attempt, no retry, error code retained and rejected-call reservation released |
| Ambiguous transport errors | Separate synthetic fault injection, with zero real requests, preserved two unknown SQL reservations. This is not a real network-failure billing observation |
| Secrecy and isolation | No key matches in 27 inspected session log/report streams; production container/image/configuration snapshots were unchanged; production DB was not used by the test harness |
| Cleanup | Only the temporary session containers/network were removed; synthetic DB and evidence were archived, ledger and unknown holds retained |
| Physical iPhone | Not performed. Ten proxy checks passed on Mac; neither those nor mobile parser checks prove installed-build acceptance |

## Cost and cumulative cap

| Request | Input tokens | Output tokens | Usage-derived USD |
|---|---:|---:|---:|
| Classifier | 196 | 28 | 0.00003360 |
| Main HTTP response | 619 | 58 | 0.00072525 |
| Catalog function call | 243 | 27 | 0.00030375 |
| Validation rejection | No usage | No usage | 0 classified as rejected |
| **New RC2 usage** | **1,058** | **113** | **0.00106260** |

Four real requests were made, three completed successfully. Cached/cache-write/reasoning tokens were zero in these responses; nonzero accounting cases were covered by earlier automated tests, not asserted as real cache hits.

Across all smoke sessions: known usage **$0.0028632**, old unknown holds **$0.0146700**, occupied cap **$0.0175332**, remaining cap **$0.0824668** of $0.10. Provider invoice reconciliation was not performed. The fault-injection SQL holds of $0.0132345 are synthetic and created no real billable requests. Ledger SHA-256 after the live session: `bc8463a5becc4fbbc69d0e29cfecef5f4f25f161ea09d3b263f2dc538cc71a5e`.

## Evidence fingerprints

These files are retained in the private release evidence package. Hashes allow matching that package without publishing raw operational data.

| Evidence file | SHA-256 |
|---|---|
| `server-evidence/validation-report.json` | `2ed4e78ba2b924b3febedcc9e1984f0016e14992d44934ef36eb2b5ca36b7aaa` |
| `server-evidence/http-report.json` | `1b2a95fdd74355cef01c1bd7a569fea991d9f26e9bdf2bae83863837a611990b` |
| `server-evidence/catalog-report.json` | `e864f11c8d300d48a9a9d704f91d5afdfb8b9b781de8424482ae286aa691b990` |
| `server-evidence/final-audit.json` | `fa4ef124d82e86f1aa15c91d293d1911c76b1252f0f24bd517e2939b8ea91f0c` |
| `server-evidence/cost-summary.json` | `11627fce04106eaaeec75421360d8505e0c6e9067a9fd0ff1e79163f8c2f6392` |
| `server-evidence/cleanup-report.json` | `9a37ad6abe7754de1fdf4693b18a2765f003cfef935a5acf89a1978901b8236b` |
| `evidence/mobile-live-sse.json` | `c4cc8092b00dc5cd0d9c72e98c3db1c11d3a3ab8db91a6b42536dc49e377f855` |
| `evidence/iphone-proxy-report.json` | `c8a4fe2431bc6bdc17f610ead812f47b78c10d9ce07b9b3d8ea3497f4b2f3f63` |

The previously archived READINESS and release manifest predate this live smoke and remain immutable. This report and the repository [READINESS](../READINESS.md) record the later results. Remaining release conditions are physical-device acceptance, fresh backup/preflight and separately authorized production cutover.
