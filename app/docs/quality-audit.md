# Quality audits

Run the pinned analyzers from `app/`:

```sh
mise exec -- pnpm quality:audit
mise exec -- pnpm quality:audit --tool knip
mise exec -- pnpm quality:audit --tool jscpd
mise exec -- pnpm quality:audit --tool fallow
mise exec -- pnpm quality:audit:test
# Enforce only after a fresh full audit (not --tool):
mise exec -- pnpm quality:audit
mise exec -- pnpm quality:audit:gate
```

The audit reports findings. Existing unused-code, duplication, and complexity findings do not fail the audit command. Missing tools, invalid reports, configuration failures, or an empty analysis are failures and retain diagnostics. A successful report does not prove every reported item should be removed or extracted.

The runner verifies each installed analyzer and invokes its package's JavaScript launcher with the current Node executable. This avoids package-manager shims and keeps installation a separate, explicit step.

The runner process itself holds the knip model, a parsed syntax tree of every audited source file, and decodes the analyzer reports. `quality:audit` therefore starts Node with a 6 GB old-space limit: the default of about 4 GB ran out at about 14,000 audited files, and 6 GB fits beside the analyzer child processes on the 16 GB CI runner. The limit is set on the runner only, not through `NODE_OPTIONS`, so the analyzers keep their own defaults.

The default output is `.codex/reports/quality-audit/`. Use `--output <path>` to select another directory outside the configured source roots. An output such as `scripts/reports`, including a symlink that resolves there, fails before analyzer snapshots are written, so reports cannot become source inputs. Read `summary.md` for the result, `summary.json` for structured status, and the raw analyzer reports and stderr for evidence. Reports are generated artifacts and should not be committed as an accepted baseline. Local run artifacts remain available until the user removes them; this deliberately retains review evidence. The runner does not automatically delete an arbitrary directory supplied through `--output`.

The separate **Quality Audit** workflow runs the full audit, validates report integrity, and publishes reports on pull requests and pushes to `main` and `stage`; it can also be run manually. It is not added to branch-required checks or stage deployment prerequisites in this rollout. Existing formatting, lint, type, architecture, and behavioral gates retain their current behavior. The audit does not install or activate local Git hooks. CI installs dependencies with `--ignore-scripts` to avoid lifecycle-script mutations while collecting reports. Summary publication and artifact upload run even when the audit or gate fails.

## Enforced guardrails

`quality:audit` remains report-only. `quality:audit:gate` reads the resulting `summary.json` and applies the explicit OntOS-owned `qualityAuditDisposition` map in `scripts/quality-audit-gate.mts`:

| Result                                                             | Disposition |
| ------------------------------------------------------------------ | ----------- |
| Calibrated Knip findings                                           | Advisory    |
| Fallow file discovery and integrity of every report                | Blocking    |
| JSCPD token clones and Fallow strict clones                        | Advisory    |
| Fallow normalized control-flow complexity                          | Advisory    |
| Fallow semantic similarity and UI-only weighted cognitive findings | Advisory    |

The gate prints positive unused-code, dependency, clone, complexity, and similarity counts as advisories and exits successfully
when blocking checks pass. It does not hide, zero, or exclude these findings. The report's existing
`advisory` field distinguishes analyzer categories, not gate severity; the explicit disposition map
owns blocking behavior. The gate consumes the runner's normalization and does not recompute findings
or treat native Knip modeled usages as debt. No upstream Effect TSGo diagnostic, Ultracite preset, or `denyWarnings` setting is changed by the reporting policy. In particular,
`preferSucceedSomeOrNone` and `preferTypedSchemaDecoder` belong to upstream Effect TSGo, not OntOS.

The gate requires all six unique expected analyzer results, reported statuses, empty error diagnostics, valid nonnegative integer counts, nonempty analysis coverage, and consistent normalized totals. Missing, duplicate, unknown, malformed, failed, or partial `--tool` summaries cannot pass. The preceding full audit establishes freshness; no timestamp, hash receipt, or accepted-debt baseline is involved. For a custom audit output, pass `quality:audit:gate --summary <output>/summary.json`.

## What each report answers

| Tool   | Report                                                                                 | Interpretation                                                                                                                         |
| ------ | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Knip   | Unused files, exports, types, dependencies, and import/dependency problems             | No consumer was found in the configured model. Framework roots and external consumers need review before removal.                      |
| JSCPD  | Substantial repeated token sequences                                                   | Candidate shared implementation, including copies of unchanged files.                                                                  |
| Fallow | Strict clones, separate semantic similarities, and control-flow complexity above 10/15 | Strict matches are primary clone observations; semantic matches are advisory. Complexity separates React heuristics from control flow. |

Use the checked-in analyzer configs and runner as the command and scope authority. They account for runtime source, tooling, tests, and framework consumers. Intentionally invalid custom-rule fixtures, dependencies, and generated build output require explicit handling; editable Codesmith starter files remain source. Discovery totals and clone-eligible file totals differ because clone detectors omit files shorter than their token/line minimums. Do not compare duplication percentages between tools as if they used the same denominator.

Knip must preserve filename-loaded Modern runtime files, route loaders and metadata, synthetic registration imports, Module Federation exposes, declared contract exports, separate worker processes, and tool/test loaders. An export listed in a package manifest is a compatibility boundary, not proof that every member has a current consumer. Disabling problematic dynamic configuration loading in the audit config requires explicit static roots; it is not permission to delete the corresponding tool dependencies.

Keep the existing compiler and lint checks. Some analyzers recover from malformed syntax and still emit JSON, so report validation does not replace syntax/type validation. Audit health metrics deliberately avoid using estimated coverage or an aggregate health score as a gate.

## Calibrated reporting model

Knip's model adapters inspect source and configuration syntax without evaluating application modules. They derive concrete consumer evidence for dynamic framework behavior, including federation package keys, subprocess source arguments, source-reading validators, reflective Drizzle schemas, and loader configuration. Each modeled consumer records its owning workspace, source location, target, and reason in `knip-model.json`. `provenance.json` records the Git revision, whether the working tree is clean or modified, and tracked/untracked changes; a modified scan is not attributed to the commit alone. The run retains both `configs/knip-base.json` and the effective `configs/knip.json` so the model's effect is reviewable.

The generated `knip-consumers-N.mts` snapshots, split so each stays below Knip's parser limit, express proven file, named-export, and root dependency consumption through scoped imports. Root dependency imports avoid Knip's inherited root exceptions, so a root consumer cannot hide an unused declaration in a child workspace. A file-only consumer does not imply that all of its exports are used; a reflected named export does not protect an unused neighboring helper. These imports belong to the temporary analyzer model and do not modify application imports or create runtime coupling between MicroVerticals.

Knip's `report.ndjson` remains the native report. The calibrated summary retains `nativeFindingCounts` alongside `findingCounts` and `modeledUsages`. The corresponding `knip/modeled-usages.json` records the exact original issue category and consumer evidence for each modeled usage, including an empty array when none apply. Resolver handling requires the actual source, line, column, package target, explicit resolution anchor, resolved path, and an `owningManifest` declaration proof. A vendor dependency chain must also be proved, including that the declaring producer resolves the same canonical installed target. Unproved resolver ownership remains a finding and records `resolver-unproven` evidence with the available paths and reason; dependency layouts can therefore produce different calibrated totals. A package that happens to resolve inside the same workspace without being declared remains a finding, as do unanchored imports elsewhere. A count change caused by corrected consumer modeling is not a code removal or an accepted-debt baseline.

The compiler-option correction applies only to Knip's exact locationless `@effect/language-service` record for `tsconfig.base.json`. It requires the pinned Effect TSGo manifest, documentation proving the plugin is built in, and evidence that the actual typecheck command chain uses that compiler. This configuration namespace does not imply an installed JavaScript plugin dependency. References in `types[]` and direct imports retain their findings.

Fallow runs `strict` mode for its primary clone report and `semantic` mode for the separate `fallow-similarity` advisory. Semantic normalization can match different numeric policies, string values, API contracts, and worker wiring, while also finding renamed implementations that strict mode misses. Both reports remain useful when their meanings stay explicit. JSCPD is an independent token detector. Never add JSCPD, Fallow strict, and Fallow semantic totals: their pairs, groups, and source spans overlap. Raw duplicated-line statistics are observations from the detector, not verified replaceable lines or distinct defect counts.

Fallow's raw cognitive metric includes the React contribution kinds `hook-density` and `prop-count`. The 10/15 policy concerns control flow, so the runner reconstructs the native metrics from each function's contributions and derives:

```text
cyclomatic = 1 + sum(cyclomatic contribution weights)
weightedCognitive = sum(cognitive contribution weights)
controlFlowCognitive = weightedCognitive - hookDensityWeight - propCountWeight
primaryViolation = cyclomatic > 10 || controlFlowCognitive > 15
```

The normalized `fallow-health/complexity.json` retains each function's path, line, name, raw weighted cognitive value, both React weights, projected control-flow cognitive value, and threshold classification. The report separates native weighted findings, control-flow findings, and UI-only advisories. A branch-free component whose props and hooks alone cross the native threshold is a UI advisory; a neighboring branch-heavy function remains a primary finding. Missing contribution evidence or arithmetic inconsistent with the native metrics is an analysis failure. This projection changes the metric interpretation without raising thresholds or excluding UI files.

## Review and maintenance

Advisory is not an instruction to refactor. Review substantial new findings at their source
locations against the base revision using the same analyzer/config versions. This gate does not
compute a merge-base delta; if comparable evidence is unavailable, report that limitation instead
of calling an absolute count a regression. Never offset one new finding against an unrelated
removed finding, add overlapping analyzer counts, or force a global zero. Record the owner and
reason for significant intentional duplication or complexity in the PR; track material deferred
work in an issue. Existing hard architectural and behavioral contracts still apply.

`pnpm check` runs correctness checks only; `pnpm quality:check` and the separate Quality Audit workflow own the slower repository-wide analysis. Suppression totals are no longer tracked in a committed baseline. Adding or removing a justified suppression must not require an unrelated counter update. Unused suppression-comment bookkeeping no longer blocks lint either; obsolete comments can be removed when their code changes. Enabled correctness rules still report their diagnostics.

The production lint configuration no longer loads the factory-import purity heuristic or bans nullable schema fields. Source-shape inference cannot reliably distinguish a data builder from a service constructor, and null may be a required wire value. Type checking, generated API validation, database-access checks, and explicit owner boundaries remain blocking. Analyzer unit fixtures remain tests of the optional tooling, but tests demanding that current application source be proven pure by the retired heuristic are removed. Production-option tests cover enabled policies, not every available analysis rule. Effect tag-dispatch style applies to application code, not assertions in tests. Next.js storefront Promise/UI boundaries retain native Error discrimination.

Confirmed first-party model defects need a valid reproducer and a nearby invalid regression
control. Repair the detector rather than reshape valid application code. Temporary exceptions
must identify their exact scope, evidence, owner, tracking issue, and removal condition. Do not
create broad exclusions for scripts, tests, or generated source. Upstream rules are not eligible
for local severity changes under this calibration.

Rollout measurements, calibration evidence, and follow-up scope belong to [PR #492](https://github.com/TechsioCZ/ontos/pull/492).

## Tests that block merges

A blocking test checks observable behavior or an explicit, important restriction: auth, tenant
isolation, database identity, API contracts, release-asset safety, or a real Node build.
It must pass after a harmless refactor and after an intended app policy change, such as new browser
targets or checker settings.

- Do not compare an app's whole evaluated config or output with a generated starter. Apps own their
  policy; test the one setting that matters through the code that applies it.
- Do not match source text, helper names, or option order to stand in for behavior. Call the code with
  an input and check the result. A text check is acceptable for a dependency boundary or a forbidden
  binding that a harmless refactor cannot trip.
- Delete a check that has no independent useful failure. Add a replacement only when the deletion
  leaves an important behavior untested.
- When a test blocks a legitimate change, fix or delete that test. Do not add an exception list to it,
  and do not make the gate advisory.

An unused export identifies an unnecessary exported name or forwarding surface; it does not establish that its declaration or initializer can be deleted. Preserve locally used implementations and prove the intended public boundary before changing an export. Knip duplicate-export groups concern aliases and remain separate from JSCPD/Fallow body-clone observations.

ADR-0016 remains binding throughout. A clone between MicroVerticals never permits importing another deployment's private registration, handler, repository, worker, or business behavior. Repeat deliberate domain structure when ownership or type semantics require it and document the reason.

Tool upgrades must rerun the report integrity tests and representative real-source scans. Compare discovery, findings, native exit behavior, and report schemas before updating policy. An audit implementation defect is fixed in the reporting tooling; existing application debt stays in the corresponding follow-up PR.

### Compare effective lint policy

Run `pnpm quality:lint-policy snapshot .` to print this checkout’s resolved rules, scopes, analyzer defaults and versions. For a preset upgrade, run `pnpm quality:lint-policy diff /absolute/base/app /absolute/candidate/app BASE_COMMIT` with dependencies installed in both checkouts. The delta records the policy content hashes; link the artifact at the reviewed commit so the evidence identifies the exact candidate.
