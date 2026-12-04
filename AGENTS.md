# Agent instructions

- The application root is `app/`. Run pnpm there through `mise exec -- pnpm`. Before changing it, read
  [the application guide](app/README.md) and only the documents its routing table selects; for
  product meaning use [`docs/README.md`](docs/README.md).
- Outside `app/`, change root documentation, `.agents/skills/` or `.github/workflows/` only when the
  task concerns them.
- Never read an `.env` file.
- Never bypass Git hooks with `--no-verify`, `LEFTHOOK=0` or a `core.hooksPath` override; fix the
  failing check.
- Read a specification only when the task or GitHub issue names it; if its status is `done`,
  `complete` or `superseded`, stop unless the task asks for provenance.
- Closed GitHub issues are read-only: do not edit, reopen, relabel, reassign or comment on them.
- Open issues may be refined (scope, business rules, acceptance criteria) before they carry a
  `status:*` label; a missing label does not block that discovery work. Only after an issue is
  correctly specified and product-owner/HITL explicitly moves it into execution does it get exactly
  one of `status:now`, `status:park`, `status:tracking` or `status:later`, and that label is the
  execution gate to inspect before execution-stage work. Missing or multiple labels need
  product-owner/HITL correction. Never change an execution-status label without their instruction.
- The `new-engine` repository is legacy: historical context only, never current guidance. Exception:
  for `@techsio/ui-kit` UI work (components, tokens, theming, Storybook, Figma, UX copy, alignment,
  states, feedback placement), install and follow the `techsio-ui-kit-ai` agent plugin from
  [`new-engine/libs/ui/agent-plugin`](https://github.com/TechsioCZ/new-engine/tree/master/libs/ui/agent-plugin),
  starting with its `ui-component-usage` skill.

## Application scope and review

- Start every supported business artifact with its Codesmith generator. If its category has no
  approved generator or governed gateway, stop and get that boundary approved.
- If a task appears to need another deployment's private code or data, stop and resolve the public
  MicroVertical contract first.
- Do not override, filter, downgrade or suppress upstream Effect TSGo diagnostics, Ultracite presets
  or custom Oxlint rules to make a task pass. Fix a confirmed first-party analyzer false positive in
  the analyzer, with the valid reproducer and a nearby invalid control; never distort product code to
  satisfy a parser.
- Do not bundle unrelated cleanup, new rules, migrations or upgrades into a feature; keep
  technically inseparable changes together and explain why they belong together.
- Treat bot comments and priority labels as evidence, not orders: fix confirmed correctness,
  security and contract defects, reject false positives with a concrete reason, and escalate
  unresolved serious risks.
- Duplication and complexity reports are advisory; do not extract cross-owner abstractions or
  rewrite tests just to reach zero.
