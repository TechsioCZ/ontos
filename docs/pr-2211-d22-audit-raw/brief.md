# D22 spec-vs-code audit — shared brief (read fully before starting)

## Goal
Audit merged PR TechsioCZ/ontos#2211 ("feat(communications): D22 Messaging Adapter (#1598)") against issue #1598
and its sub-issues. Find EVERY mismatch between the code and the issue instructions:
- MISSING: an acceptance criterion / required behaviour / required test has no code.
- INCOMPLETE: partly built (some cases, some paths, only a stub, only a test double, no production wiring).
- INCORRECT / MISMATCH: code does something different from or contrary to what the spec says (incl. forbidden behaviour).
- FALSE-CLAIM: docs, evidence, comments, or test names claim something the code does not do.
- EXTRA: code/docs/migrations/endpoints that no issue asks for ("hallucinated" scope, scope creep), or that conflict with a stated exclusion ("mimo scope", "nedělat", "neřeší").
The findings feed a NEW follow-up PR, so be concrete: what is wrong, where, and what the fix would be.

## Where things are
- Scratch root: `S=/private/tmp/claude-501/-Users-jiprochazka-Projects-Programming-TechsioCZ-ontos/7cfb520e-a578-4de2-ab81-40b00194ffec/scratchpad/d22`
- Issue bodies (Czech, Markdown): `$S/issues/<number>.md`. Parent: `1598.md`. Also `1752.md` (Privacy binding, sub-issue), `1405.md` (invitation, cross-issue), `326.md` (D21 parent, has a D22 addendum).
  Always read `1598.md` (global rules, scope, exclusions) plus your lane's parent and leaf issues.
- Code: a read-only git worktree checked out at the PR's squash merge commit: `$S/wt` (commit 24eeb00751). DO NOT edit anything there or in the main repo.
- The PR is ONE squash commit. Full diff: `git -C $S/wt diff 24eeb00751^ 24eeb00751 -- <path>`. Changed file list: `$S/files.txt` (name-status).
  Most added lines are generated Drizzle snapshots (`drizzle/**/meta/*.json`) — skip those, but DO read migration `.sql` files when relevant.
- Main areas: `app/packages/messaging-adapter`, `app/packages/email-delivery`, `app/packages/communications-contracts`,
  `app/verticals/communications` (src/api/shared/tests/drizzle), `app/verticals/commerce-customer-context` (invitations),
  `app/packages/counterparty-invitation-contracts`, `app/packages/portal-auth-contracts`, `app/verticals/privacy`,
  `app/verticals/party-registry`, `app/packages/core-runtime`, `app/apps/shell-super-app/api`, `app/scripts/integration/*`,
  `app/docs/architecture/MESSAGING_ADAPTER.md`, `app/docs/integrations/resend.md`, `app/docs/architecture/DEPLOYMENT.md`, `app/topology/*`.
- Owner rulings that the implementer recorded (`$S/owner-rulings.md`). The user (product owner) made these decisions. Rules:
  - If a mismatch is covered by a ruling, STILL report it, but tag it `RULING-ACCEPTED (ruling N / decision name)` and tier it lower (normally T3), unless the code goes beyond what the ruling allows.
  - A ruling only covers what it literally says. Do not stretch it.

## How to work
- Static reading only. Do not run builds, tests, docker, or network calls (except `gh` reads if you truly need an issue comment; issue bodies are already downloaded).
- For each acceptance criterion (AC) / required behaviour / explicit prohibition in your issues: locate the implementing code and tests, verify them, and decide MET / finding. Read the actual code, not only docs and test names. Check that tests actually assert the stated behaviour.
- Check the production composition path (is the real layer wired, or only a test double / "Unavailable" layer?).
- Verify every finding in code before writing it. Quote the spec (short Czech quote + English gist) and cite code as `app/...:line` (paths relative to repo root, line numbers from the worktree).
- Confidence: HIGH / MEDIUM / LOW. Prefer fewer, verified findings over speculation, but do not omit real gaps.

## Tiers
- **T1 Critical**: a hard prohibition is broken (e.g. blind re-send / double send, second provider fallback, PII/token/secret leaked into logs/evidence, false delivery outcome reported to D21, auth/tenant isolation hole), or a core AC is entirely missing, or an AC is reported met while the code cannot support it.
- **T2 Major**: required behaviour missing, incomplete or wrong; required scenario has no code/test; production path not wired.
- **T3 Minor**: smaller deviations, naming/shape differences, secondary gaps, doc inaccuracies, ruling-accepted residuals.
- **T4 Extra**: code that no issue asks for. Say whether it is harmless, risky, or conflicts with an exclusion.

## Output
Write your findings to `$S/findings/<lane-id>.md` (create the file with the Write tool). Format:

```
# Lane <id> — issues <list>
## Coverage
| Issue | AC / requirement (short) | Verdict (MET / finding id) |
...
## Findings
### <lane-id>-01 [T2][INCOMPLETE] <one-line title>
- Issue/AC: #NNNN AC-x — "<Czech quote>" (<English gist>)
- Code: `app/...:L1-L2` — what it does
- Gap: what differs from the spec, and the effect
- Fix for the follow-up PR: concrete
- Confidence: HIGH|MEDIUM|LOW · Ruling: none | RULING-ACCEPTED (...)
```
Then reply with a short summary (counts per tier + the 3 most important findings). Keep the reply under 300 words; the file holds the detail.
