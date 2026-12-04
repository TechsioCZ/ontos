# Quality audits

Commands are in `package.json` (`quality:*`); blocking versus advisory results are the
`qualityAuditDisposition` map in `scripts/quality-audit-gate.mts`. Run `quality:audit:gate` only after
a fresh full audit (not `--tool`): the full audit establishes freshness; no timestamp, receipt or
accepted-debt baseline is involved.

## Reading findings

A successful report does not prove every reported item should be removed or extracted. The gate
reports advisory counts without hiding, zeroing or excluding them. The report's `advisory` field
distinguishes analyzer categories, not gate severity.

| Tool   | Interpretation                                                                                                                         |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Knip   | No consumer was found in the configured model. Framework roots and external consumers need review before removal.                      |
| JSCPD  | Candidate shared implementation, including copies of unchanged files.                                                                  |
| Fallow | Strict matches are primary clone observations; semantic matches are advisory. Complexity separates React heuristics from control flow. |

Do not compare duplication percentages between tools as if they used the same denominator. Never add
JSCPD, Fallow strict, and Fallow semantic totals: their pairs, groups, and source spans overlap. Raw
duplicated-line statistics are observations from the detector, not verified replaceable lines or
distinct defect counts. Semantic normalization can match different numeric policies, string values,
API contracts, and worker wiring, while also finding renamed implementations that strict mode misses.

The 10/15 complexity policy concerns control flow. A branch-free component whose props and hooks
alone cross the native threshold is a UI advisory; a neighboring branch-heavy function remains a
primary finding. This projection changes the metric interpretation without raising thresholds or
excluding UI files.

An unused export identifies an unnecessary exported name or forwarding surface; it does not
establish that its declaration or initializer can be deleted. Preserve locally used implementations
and prove the intended public boundary before changing an export. An export listed in a package
manifest is a compatibility boundary, not proof that every member has a current consumer. Knip
duplicate-export groups concern aliases and remain separate from JSCPD/Fallow body-clone
observations. Disabling problematic dynamic configuration loading in the audit config requires
explicit static roots; it is not permission to delete the corresponding tool dependencies.

Modeled Knip consumers belong to the temporary analyzer model and do not create runtime coupling
between MicroVerticals. A count change caused by corrected consumer modeling is not a code removal
or an accepted-debt baseline.

Some analyzers recover from malformed syntax and still emit JSON, so report validation does not
replace compiler and lint checks. Audit health metrics deliberately avoid using estimated coverage or
an aggregate health score as a gate.

## Review and maintenance

Advisory is not an instruction to refactor. Review substantial new findings at their source
locations against the base revision using the same analyzer/config versions. This gate does not
compute a merge-base delta; if comparable evidence is unavailable, report that limitation instead
of calling an absolute count a regression. Never offset one new finding against an unrelated
removed finding, add overlapping analyzer counts, or force a global zero. Record the owner and
reason for significant intentional duplication or complexity in the PR; track material deferred
work in an issue. Existing hard architectural and behavioral contracts still apply.

Confirmed first-party model defects need a valid reproducer and a nearby invalid regression
control. Repair the detector rather than reshape valid application code. Temporary exceptions
must identify their exact scope, evidence, owner, tracking issue, and removal condition. Do not
create broad exclusions for scripts, tests, or generated source.

ADR-0016 remains binding throughout. A clone between MicroVerticals never permits importing another deployment's private registration, handler, repository, worker, or business behavior. Repeat deliberate domain structure when ownership or type semantics require it and document the reason.

Tool upgrades must rerun the report integrity tests and representative real-source scans. Compare discovery, findings, native exit behavior, and report schemas before updating policy. An audit implementation defect is fixed in the reporting tooling; existing application debt stays in the corresponding follow-up PR.

For a lint preset upgrade, run
`pnpm quality:lint-policy diff /absolute/base/app /absolute/candidate/app BASE_COMMIT` with
dependencies installed in both checkouts and link the artifact at the reviewed commit so the evidence identifies the exact
candidate.

## Tests that block merges

A blocking test checks observable behavior or an explicit, important restriction: auth, tenant
isolation, database identity, API contracts, release-asset safety, or a real Node/Cloudflare build.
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
