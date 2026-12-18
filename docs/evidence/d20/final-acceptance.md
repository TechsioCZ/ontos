# D20 final acceptance continuation

Implementation base: `c48468c418` on `main`, 18 December 2026. This continues the local
`feat/d20-document-owner-access` work against current code; it does not replay its obsolete
owner-key API, generic link Actions, or migrations.

## Delivered delta

- Reserve, byte PUT and confirm accept native tenant integration/service credentials through the
  existing key verifier, binding resolver and governed Core operation lifecycle. A supplied key
  never falls back to a session. Machine origin is provenance, not a permission or a Core system
  attestation. Metadata, rename and ordinary download retain their existing admission.
- Codesmith Core Action HTTP generation has an explicit host-owned principal-resolver option;
  its default remains session authentication. Upload and confirm were regenerated before adapting
  their host composition.
- The Core Media proof reports expected and observed fingerprints and outcomes, rejects malformed
  or mismatched evidence, and requires observations from designated suites. Content's generic
  report behavior remains compatible. Actual Rstest JSON metadata retention was checked.

## Issue disposition

All 13 open D20 issues were reviewed against current implementation. This is a review count,
not a claim that every criterion has operational acceptance.

| Issue | Disposition                                                                                                    |
| ----- | -------------------------------------------------------------------------------------------------------------- |
| #1428 | Aggregate; remains open while the external acceptance below is unverified.                                     |
| #1429 | Existing Media Asset identity and accepted ADR-0031 retained. No second document store.                        |
| #1430 | Existing metadata behavior retained; machine metadata reads remain unsupported.                                |
| #1432 | Existing reserve/stream/confirm lifecycle extended to usable native machine HTTP ingress.                      |
| #1433 | Machine origins use the same byte verification and confirm lifecycle; no bulk importer added.                  |
| #1434 | Existing integrity/recovery and manually enrolled integrity principal retained.                                |
| #1435 | Existing Core authorization retained; credentials do not grant rights themselves.                              |
| #1436 | Gate and row-owner checks retained; key/session, scope and revocation controls added.                          |
| #1442 | Existing Current and exact Catalog document-link contract retained; obsolete generic link/unlink not restored. |
| #1443 | Existing real Catalog/D21 path supersedes the saved branch's test-owner design.                                |
| #1445 | Aggregate verification; real-provider and restore proof remain unverified.                                     |
| #1446 | Observed values added to the composed proof; exact executed results belong below.                              |
| #1447 | Existing provider adapter/restore hold retained; no real R2 or Wasabi proof claimed.                           |

## External acceptance

The owner authorized creating a disposable real object-store environment. Wrangler reported no
Cloudflare account authenticated. No authenticated account access was available.
No bucket was created, no production data was touched, and no real-provider upload or restore was
run. MinIO is emulator evidence only. #1557 is an open backup-ownership decision; this work creates
no backup service, retention policy or operator commitment. #253 and closed issues were not modified;
no issue was created and no execution-status label was changed.

## Validation

- Focused proof-record tests: 9 passed, including actual reporter metadata attachment.
- Focused Core Action HTTP generator tests: 12 passed.
- Strengthened machine ingress suite: 3 passed, zero skipped (native key resolution, tenant/company
  scope, revocation, and authorized human-key rejection).
- Analyzer validation: 582 focused cases and all 5,327 cases across 35 lint-rule files passed;
  analyzer typecheck and scoped typed lint passed. No blocking rule was disabled or downgraded.
- Candidate commit hooks: format, type-aware lint and semantic lint passed.
- `mise exec -- pnpm test:generation --pool.maxWorkers 1`: 285 passed across 18 files.
- `mise exec -- pnpm typecheck`: passed.
- `ULTRAMODERN_SOURCE_REVISION="$(git rev-parse HEAD)" mise exec -- pnpm build`: passed at
  `83f16be0c1158f624c32392176f66aa81feea7ad`, including all deployment builds and federation checks.
- `bash scripts/ci/run-core-media-proof.sh`, with disposable local PostgreSQL, SpiceDB and MinIO:
  200 passed across 17 files, zero failed or skipped; 12 observed content fingerprints and 39 observed
  outcomes. Both artifact and proof source revision were `83f16be0c1158f624c32392176f66aa81feea7ad`.
  This covers Shell (49), digest guards (3), provider integration (147), and compiled Catalog (1).
- The first composed attempt lost its Shell process with exit 139; its incomplete report was retained
  as unverified. An isolated retry of the same source and built artifacts produced the passing result above.
- `mise exec -- pnpm check --concurrency 2`: failed. The native lint and API scanners exited 139
  without diagnostics; three first-party lint-model assertions also failed. All other gate stages
  passed. The assertions exposed missing recognition of closed owner-API Layer composition; the
  analyzer repair includes both valid reproductions and rejection controls. Serial gate retry pending.

## Review

Separate evidence and machine-ingress reviews found no concrete static security defect. The machine
review requested explicit confirm, revocation between reserve and seal, and credential separation
controls; those cases were added. The person-key control additionally grants its human owner upload
and confirm rights and uses matching user provenance, preventing an unrelated denial from masking
the machine-only ingress boundary. Runtime testing additionally identified the need to provide the
existing module-credential configuration to the three ingress handlers.

## Review follow-up after 451c321

- Principal resolver validation now reads actual module-scope declarations rather than matching
  source text. It refuses generated handler bindings, including the `resolved` temporal-dead-zone
  collision and names shadowed by handler parameters or later local declarations.
- Default-value proofs have a shared traversal budget. The new owner-group provider path verifies
  local Layer origins instead of accepting any immutable constructor result; the existing native
  managed Effect boundary and valid owner compositions remain supported.
- Every case in a designated observing file now requires observations. The reporter rejects a silent
  case even when a sibling provides both observation kinds. Previously silent acceptance cases now
  retain their observed outcomes; generic Content evidence remains unchanged.
- The three changed Shell integration suites passed 18/18 with zero skips, using real local
  PostgreSQL, SpiceDB and MinIO. Their actual JSON report passes `observedCoreMediaEvidence`, with
  9 content observations and 28 outcomes. This is emulator evidence, not a real-provider proof.
- Focused generator tests passed 13/13, and proof-record tests passed 9/9. The full generation
  suite passed 286/286 across 18 files, and workspace typechecking passed. Exact-head CI results
  belong to the PR.
- Follow-up analyzer validation: 599 focused cases and all 5,344 cases across 35 lint-rule files
  passed; analyzer typecheck and scoped typed lint (zero warnings/errors) passed. Native managed Effect programs remain the existing boundary,
  while eager local, destructuring and imported-factory acquisition controls remain blocking.
- The later local rebuild at 451c321 reached the Shell runtime-contract step and failed its
  compiled/current release identity comparison; it is not counted as another successful build.
  The earlier successful build and composed proof above retain their exact recorded revision.
- CI's failed checkout jobs and Lean Core comparison-base fetch reported GitHub connection,
  interrupted pack or HTTP 503 errors. No application or check was weakened to bypass those failures.

## CI concurrency repair

The native constructor-import check was reproduced failing while generation removed an executable
`.ontos-contract-*/bundle.mjs` beneath an actual vertical. The package-ownership scan had enumerated
the temporary bundle as source, then its read failed with `ENOENT`. Isolated native lint passed.

Module owner bundles now live under the owning vertical's `.codex/module-contract-bundles` artifact
root, retaining Node package self-reference and dependency resolution. The module-contract source
walker recognizes that exact artifact directory; `.codex-source` remains authored source. The
regression walks the owner's sources while the bundle entry exists and loads an owner self-import.

Concurrent verification after the repair passed: native lint of the actual database access checker
(zero diagnostics), the full generation suite (287/287 across 18 files), and workspace typechecking.
The focused module-contract generator suite passed 20/20, and source-walk tests passed 2/2. Temporary
diagnostic instrumentation was removed before committing the repair.

## Provider analyzer review follow-up

Three confirmed review findings were repaired together: exported provider factories now reject writes
of their actual exported binding; export specifiers resolve through lexical references rather than
matching declaration names; managed Layer arguments prove their eager construction and referenced
factory initializers. Package and relative-module factories follow the same bounded proof.

Native `Effect.gen`, `Effect.fn`, managed callbacks and configuration construction remain deferred.
Program-origin evidence is separate from inert data construction, so a plain record or class cannot
supply an eager custom `pipe` implementation. Pipeline transforms are checked as immediately invoked
functions; native curried combinators retain their deferred callback boundary. Regression controls
cover stable and reassigned exports, nested shadowing, eager managed arguments and tags, package
factories, native arrays/records, custom pipelines and the actual Shell composition source.

Validation: the full analyzer suite passed 5,382/5,382 across 35 files, including 637 focused
constructor/composition cases. Analyzer typechecking and scoped typed lint passed. No temporary
diagnostics, source exceptions, severity changes or hook bypasses remain in the repair.
