---
name: ontos-implementation-review
description: Review an existing OntOS implementation for PR readiness against its task specification, applicable AGENTS.md files, and every governing file they reference; fix in-scope failures and rerun validation until it passes or a developer/external blocker remains. Use when the user asks whether OntOS work is PR-ready, requests an implementation review, or wants completed work reviewed and repaired before opening a PR.
---

# OntOS Implementation Review

Answer one question with evidence: **Is this implementation PR-ready?** Repair every in-scope failure and repeat the audit until the answer is yes or progress requires a developer decision or external state change.

## Inputs

- `spec_file` — the specification the user supplied; a uniquely identifiable file under `specs/` is acceptable. When omitted, infer it only if exactly one specification unambiguously matches the branch or implementation; otherwise ask.
- `fixed_point` — the user's base commit, branch, tag, or merge-base; otherwise `origin/main`.
- `review_diff` — `fixed_point...HEAD` plus staged, unstaged, and relevant untracked files.

The specification is the immutable review target. Update its status, checkboxes, or evidence only when the implementation proves the update accurate. Preserve pre-existing unrelated work.

## Audit

Build a review matrix mapping every requirement, ordered task, acceptance criterion, edge case, test requirement, validation command, non-goal, risk, and deliberate trade-off to concrete implementation and test evidence. Check the diff against the guidance that `AGENTS.md` routes to for each changed file or behavior, read fresh rather than from memory.

Classify each finding:

- `blocker` — prevents PR readiness;
- `non_blocking` — valid follow-up that does not prevent the specified change from shipping;
- `baseline` — unrelated pre-existing failure, proven outside the review surface.

## Fix loop

For each blocker: make the smallest complete fix within the specification's scope, add a test that fails without it, run the narrowest relevant checks, then re-read the whole `review_diff` because a fix can create a finding elsewhere. Resolve directly related `non_blocking` findings when that does not expand scope. When required business functionality has no approved generator or gateway, record a developer blocker instead of inventing the artifact.

Finally run the focused tests, the specification's validation commands, and the repository gate from `README.md`, recording each exact command and its result in the final state.

## Verdict

**PR ready: yes** only when every requirement and acceptance criterion is satisfied, applicable guidance is followed, changed behavior and failure paths have meaningful tests, all required checks pass in the final state, every file in the review surface is intentional, and no blocker, unexplained deviation, or unapproved scope expansion remains.

**PR ready: no** only when a developer decision, missing authority, external dependency, or proven baseline failure makes a required gate impossible after all safe in-scope fixes. State the exact blocker and the smallest action that clears it.

Lead the report with the verdict, then give the specification path and base, findings and fixes, tests added, validation results, diff stat, and remaining follow-ups.

Do not create a branch, commit, push, pull request or GitHub issue unless the user explicitly asks.
