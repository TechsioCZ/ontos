import { Schema } from 'effect';

/*
 * The vocabulary of the E29 Cart acceptance harness (#1915) and the shape of its plan, `cart-acceptance-plan.json`.
 * The plan holds every step of I1 to I5 and, for each step, the parts that decide its verdict: named tests that must
 * pass in the run, a source scan, or a blocker an owner owes. It holds no verdict; the runner derives every one.
 *
 * What the parts stand for, so that no substitute is counted as real:
 * - Cart owner on PostgreSQL: the Cart's services and Actions, RLS and the runtime role are real; Catalog, Assortment,
 *   Availability, Pricing, TAX, Customer Context and Privacy are scripted at their port.
 * - D24 edge: the real edge code in process; every owner on the wire is scripted; no Shell, PostgreSQL, browser or BFF.
 * - Composed world: the production Shell, the D24 edge, the Cart, TAX and their owners as real processes over one
 *   PostgreSQL and SpiceDB (`commerce-storefront-world.ts`). It hosts the Cart and TAX, and its suites name what they
 *   run. A browser and the reference Storefront's BFF are not part of it: a part that needs them is a blocker the plan
 *   states, and a part that ran without them names the browser as its substitute.
 */

export const VerdictSchema = Schema.Literals(['BLOCKED_UPSTREAM', 'FAIL', 'NOT_RUN', 'SUBSTITUTED', 'PASS']);
export type Verdict = typeof VerdictSchema.Type;

/** The strictest first: a step takes the worst verdict of its parts. */
export const VERDICT_ORDER: readonly Verdict[] = ['FAIL', 'BLOCKED_UPSTREAM', 'NOT_RUN', 'SUBSTITUTED', 'PASS'];

/*
 * One suite is one package and one Rstest project (or the Playwright project of the reference Storefront): the unit of
 * one process of the final proof. The key names the package and the project: `<package>-unit`, `<package>-integration`,
 * and `composed-world` for the Shell's composed integration project. The four keys that stood alone first keep their names
 * where they are still exact; `cart-integration` and `context-integration` no longer hold files of `tests/unit`, which
 * their project never ran. `context-native-integration` holds the Customer Context files whose fixtures need the Docker
 * container of the local PostgreSQL (`pg_dump` through `docker exec`), apart from those that run on any PostgreSQL;
 * `context-engine-integration` holds the one whose live operation fixture needs a SpiceDB.
 */
export const SUITE_KEYS = [
  'assortment-integration',
  'assortment-unit',
  'availability-integration',
  'availability-unit',
  'cart-integration',
  'cart-unit',
  'catalog-integration',
  'catalog-unit',
  'composed-world',
  'context-contracts-unit',
  'context-engine-integration',
  'context-integration',
  'context-native-integration',
  'context-unit',
  'core-unit',
  'edge-unit',
  'foundation-unit',
  'inventory-unit',
  'payment-unit',
  'pricing-contracts-unit',
  'pricing-unit',
  'privacy-integration',
  'privacy-unit',
  'promotion-integration',
  'promotion-unit',
  'reference-browser',
  'reference-unit',
  'tax-unit',
  'workspace-integration',
] as const;
export const SuiteKeySchema = Schema.Literals(SUITE_KEYS);
export type SuiteKey = typeof SuiteKeySchema.Type;

/** The browser run's own account of one journey: what the page showed, what the owners answered, and who blocks it. */
export const JourneyRecordSchema = Schema.Struct({
  /** Every request the reference Storefront's backend made of D24 during the journey, as `METHOD path -> status`. */
  calls: Schema.Array(Schema.String),
  /** The first step of the journey that did not go as the scenario expects, as the visitor sees it. */
  firstFailingStep: Schema.optionalKey(Schema.String),
  id: Schema.String,
  /** What the page showed and what the owners answered, as one sentence. */
  observed: Schema.String,
  outcome: Schema.Literals(['BLOCKED_UPSTREAM', 'FAILED', 'PASSED']),
  /** Who owes the missing piece when the owner chain stops the journey. */
  blockedBy: Schema.optionalKey(
    Schema.Struct({ issues: Schema.Array(Schema.Number), owner: Schema.String, reason: Schema.String }),
  ),
});
export type JourneyRecord = typeof JourneyRecordSchema.Type;

export const JourneyFileSchema = Schema.Struct({
  journeys: Schema.Array(JourneyRecordSchema),
  /** The commit the run was made on: a record of another commit is no evidence. */
  sha: Schema.String,
});

/** Who decides the step: the composed or browser part, or a lower level that only supports the verdict (H9a). */
export const PartRoleSchema = Schema.Literals(['DECISIVE', 'SUPPORTING']);
export type PartRole = typeof PartRoleSchema.Type;

export const ProbeKeySchema = Schema.Literals(['declared', 'market-eligibility-unwired', 'repeat-owner-unavailable']);

const Text = Schema.String.check(Schema.isNonEmpty());

/** What the environment must hold before a suite can run; a suite whose need is missing is skipped with the reason. */
export const SuiteNeedSchema = Schema.Literals(['postgres', 'docker', 'spicedb', 'build', 'browser']);
export type SuiteNeed = typeof SuiteNeedSchema.Type;

/**
 * How a suite runs and what it needs: its package folder (under `app/`), its Rstest project (the Playwright project
 * for `reference-browser`), the runner whose JSON the results parser reads, and the needs of the environment.
 * - postgres: `DATABASE_ADMIN_URL` and the database variables of `pnpm db:migrate` name a reachable PostgreSQL 17
 * - docker: fixtures that run `pg_dump` through `docker exec` of `ONTOS_TEST_DB_CONTAINER`
 * - spicedb: `SPICEDB_ENDPOINT` and `SPICEDB_CA_CERT` (PEM text) name a SpiceDB; restart it before each composed suite
 * - build: a `pnpm build` of the exact clean commit
 * - browser: Chromium installed for Playwright
 */
const SuiteSpecSchema = Schema.Struct({
  cwd: Text,
  needs: Schema.Array(SuiteNeedSchema),
  project: Text,
  runner: Schema.Literals(['rstest', 'playwright']),
});
export type SuiteSpec = typeof SuiteSpecSchema.Type;

/** A test a part names: a substring of its title, or `*` for every test of the file. */
const TestRefSchema = Schema.Struct({ file: Text, name: Text, suite: SuiteKeySchema });
export type TestRef = typeof TestRefSchema.Type;

const BlockerSchema = Schema.Struct({
  issues: Schema.Array(Schema.Number),
  owner: Text,
  /** How the runner checks the blocker still holds; `declared` is a statement of the plan, not a probe. */
  probe: ProbeKeySchema,
  reason: Text,
});

const PartSpecSchema = Schema.Union([
  Schema.Struct({ blocker: BlockerSchema, kind: Schema.Literal('blocked'), level: Text }),
  /**
   * A part a real browser answers: the reference Storefront (`modern serve`) with its real BFF, pointed at the real D24 of
   * the composed world, driven by Chromium (`commerce-storefront-cart-browser.test.ts`). The verdict is read from the
   * journey record that run wrote for this commit; the plan's blocker only names who is owed when the run is absent.
   */
  Schema.Struct({
    blocker: BlockerSchema,
    journey: Text,
    kind: Schema.Literal('browser'),
    level: Text,
    real: Schema.NonEmptyArray(Text),
    substitutes: Schema.Array(Text),
  }),
  Schema.Struct({
    kind: Schema.Literal('scan'),
    level: Text,
    scan: Schema.Literals(['cart-private-imports', 'reference-ui-kit']),
  }),
  Schema.Struct({
    kind: Schema.Literal('tests'),
    level: Text,
    real: Schema.NonEmptyArray(Text),
    /**
     * Whether the part decides the verdict of its step (H9a). Left out, a part decides when no substitute is listed and
     * is supporting evidence when a neighbour is scripted. A composed test that drives a browser says `DECISIVE`.
     */
    role: Schema.optionalKey(PartRoleSchema),
    /** What was scripted instead of the real thing; empty only when no foreign owner or transport is involved. */
    substitutes: Schema.Array(Text),
    tests: Schema.NonEmptyArray(TestRefSchema),
  }),
]);
export type PartSpec = typeof PartSpecSchema.Type;

const StepSpecSchema = Schema.Struct({
  expected: Text,
  parts: Schema.NonEmptyArray(PartSpecSchema),
  step: Text,
});
export type StepSpec = typeof StepSpecSchema.Type;

const ScenarioSpecSchema = Schema.Struct({
  file: Text,
  issue: Schema.Number,
  key: Schema.Literals(['I1-GUEST', 'I2-RETAIL-COUNTERPARTY', 'I3-RECALCULATION', 'I4-CONCURRENCY', 'I5-INDEPENDENCE']),
  steps: Schema.NonEmptyArray(StepSpecSchema),
});
export type ScenarioSpec = typeof ScenarioSpecSchema.Type;

/**
 * The browser suites of the plan runner: the reference Storefront with its real BFF over the composed world, driven by
 * Chromium. Each writes the journeys it ran for the commit; each later suite runs only when earlier suites
 * left a journey of the selected scenarios unrecorded.
 */
export const BROWSER_SUITES = [
  { file: 'tests/integration/commerce-storefront-cart-browser.test.ts', journeys: '.cache/cart-browser/journeys.json' },
  {
    file: 'tests/integration/commerce-storefront-cart-recovery-browser.test.ts',
    journeys: '.cache/cart-browser-recovery/journeys.json',
  },
  {
    file: 'tests/integration/commerce-storefront-cart-w68-browser.test.ts',
    journeys: '.cache/cart-browser-w68/journeys.json',
  },
  {
    file: 'tests/integration/commerce-storefront-cart-guest-browser.test.ts',
    journeys: '.cache/cart-browser-guest/journeys.json',
  },
  {
    file: 'tests/integration/commerce-storefront-cart-buyer-browser.test.ts',
    journeys: '.cache/cart-browser-buyer/journeys.json',
  },
  {
    file: 'tests/integration/commerce-storefront-cart-signin-browser.test.ts',
    journeys: '.cache/cart-browser-w85/journeys.json',
  },
  {
    file: 'tests/integration/commerce-storefront-cart-permissions-browser.test.ts',
    journeys: '.cache/cart-browser-permissions/journeys.json',
  },
  {
    file: 'tests/integration/commerce-storefront-cart-a11y-browser.test.ts',
    journeys: '.cache/cart-browser-a11y/journeys.json',
  },
] as const;

export const PlanSchema = Schema.Struct({
  scenarios: Schema.NonEmptyArray(ScenarioSpecSchema),
  suites: Schema.Record(SuiteKeySchema, SuiteSpecSchema),
});

export interface PartResult {
  readonly blocker?: { readonly issues: readonly number[]; readonly owner: string; readonly reason: string };
  readonly level: string;
  readonly observed: string;
  readonly realServices: readonly string[];
  /** DECISIVE parts give the step its verdict; SUPPORTING parts (scripted neighbours) are lower-level evidence. */
  readonly role: PartRole;
  readonly substitutes: readonly string[];
  readonly verdict: Verdict;
}

export interface StepResult {
  readonly command: string;
  readonly expected: string;
  readonly observed: string;
  readonly parts: readonly PartResult[];
  readonly realServices: readonly string[];
  readonly step: string;
  readonly substitutes: readonly string[];
  readonly verdict: Verdict;
}
