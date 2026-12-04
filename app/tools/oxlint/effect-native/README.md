# Effect-native Oxlint rules

Each rule's source documents its audit mapping, default scope, options, exceptions and limitations. The
original audit lives in git history at `app/docs/architecture/EFFECT_V4_ANTIPATTERN_AUDIT.md`, commit
`36aaa83c98`.

## Adding a rule

- `rules/<name>.ts` exports `rule = defineRule({...})`; register it explicitly in `index.ts`.
- `tests/fixtures/<name>/` holds `invalid/` and `valid/` inputs plus an `.oxlintrc.json` that enables only
  that rule:

  ```json
  {
    "jsPlugins": [{ "name": "effect-native", "specifier": "../../fixture-plugin.ts" }],
    "categories": { "correctness": "off" },
    "rules": { "effect-native/<name>": "error" }
  }
  ```

- Fixture paths mirror production ownership paths rather than enabling the whole repository through
  test-only options. Additional option tests must be identified as such.
- Develop against one rule's fixtures with
  `RULE=<name> pnpm exec rstest --project lint-rules tools/oxlint/effect-native/tests/fixtures.test.mts`.

## False positives and exceptions

Rules see AST, import identity, lexical scope and explicit path/option policies, not a TypeScript checker.
Some are review heuristics, not proofs: adjacent yields without lexical data dependencies do not prove safe
concurrency, local timeout proximity does not prove a whole-program deadline, and names cannot establish
business semantics. Never mechanically parallelize effects or change wire formats to silence a diagnostic.

Correct a confirmed false positive in the detector with a negative regression fixture; use a narrow,
justified rule option for a real architectural exception. Do not hide debt with blanket disables or
zero-count invalid fixtures.

These are not migration targets: forced outer process/framework Promise adapters, correct Drizzle JSONB and
HttpApi encoding, external test-body JSON serialization, deliberate malformed rejection fixtures, legitimate
`as const`/`satisfies`, line-preserving `.env` editing, native collection operations, correctly scoped
fibers, and operational success output. Startup `Layer.orDie` requires the deliberate outer seam and
typed-cause logging; it is not a library escape hatch.
