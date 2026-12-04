---
name: ontos-implement-spec
description: Implement one approved OntOS plan from app/specs/, including writing required tests, running targeted and repository validation, reviewing and fixing the diff against the complete specification, applicable AGENTS.md files, and all relevant referenced guidance. Use when the user explicitly asks to implement a named or uniquely identifiable OntOS specification.
---

# Implement an OntOS Plan

## Locki sandbox (required)

Implement specifications only in a Locki sandbox. Never create a worktree with Git or Codex, never implement in the primary checkout, and do not fall back to either when Locki is unavailable or fails.

- If `LOCKI_SANDBOX_ID` is non-empty, use the current sandbox.
- Otherwise run `command -v locki` before any change. If it fails, stop and tell the developer to install Locki with `uv tool install locki`.
- Otherwise create a sandbox as described in `app/DEVELOPMENT.md` (feature slug derived from the specification basename, `--no-ai`), and continue from its worktree's `app/`. From the host, run commands with `locki exec --match <sandbox-id> -- sh -lc 'cd app && <command>'`.
- If you cannot move your work into the returned worktree, stop after preparation and tell the developer to resume with `locki ai --match <sandbox-id>`.

## Plan

Use the `specs/*.md` path supplied with the invocation; a uniquely identifiable basename is acceptable. Without a path, proceed only when exactly one planned specification matches the request; otherwise ask.

Accept only status `planned` or `in_progress`; change `planned` to `in_progress` before implementing. Stay inside the plan's requirements and non-goals, and ask before a materially different architectural or product decision.

## Implement

- Execute every `Step by Step Task` in order. Mark a task complete only after its implementation and tests are verified.
- Write or update tests for every changed behavior and important failure path; validation commands do not replace them.
- Run the plan's `Validation Commands` in order, then the repository gate from `README.md`. Record each exact command and its result; never claim a command passed that did not run. Record unrelated baseline failures precisely and continue independent validation.
- When acceptance criteria are user-visible or cross-boundary, also validate the critical path in a browser.

## Review and fix

Review the final diff against the whole plan (requirements, non-goals, every task, testing strategy, acceptance criteria, review checklist, risks and trade-offs) and the guidance selected by `AGENTS.md`. Fix every in-scope finding rather than reporting it, then rerun the affected tests and the gate. For UI work, store 1–5 useful screenshots in `app/.codex/reports/review/<spec-basename>/` as evidence, not as a substitute for tests.

## Completion

Set the plan status to `done` only when every task and acceptance criterion is complete, the required validation passes, review findings are resolved or explicitly accepted by the developer, and the diff contains no unexplained changes. Otherwise set `blocked`, keep task checkboxes accurate, and record the blocker.

Create or update one section in the plan:

```md
## Implementation Evidence

### Summary

- <What was implemented.>

### Changed Files

<Concise output from git diff --stat.>

### Tests Written or Updated

- `<test path>` — <behavior and failure path it proves>.

### Validation

- `<exact command>` — <passed, failed, or not run; include the reason>.

### Review

- <Guidance reviewed, findings, fixes, and any screenshots.>

### Deviations and Follow-ups

- <Deviation, accepted finding, baseline failure, or follow-up. Write "None" when empty.>
```

Report the plan path and final status, tests, validation results, review fixes, `git diff --stat`, and any blockers or deviations.

Do not create a branch, commit, push, pull request or GitHub issue unless the user explicitly asks.
