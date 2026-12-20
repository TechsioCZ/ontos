import { Cause, Effect, Exit, Option } from 'effect';

import { laneOf } from './capabilities.ts';
import type { CapabilityReport } from './capabilities.ts';
import { blockedUpstream, failed, notRun, passed } from './scenario.ts';
import type {
  Artifact,
  Capability,
  Check,
  Lane,
  ScenarioDefinition,
  ScenarioOutcome,
  UpstreamKey,
} from './scenario.ts';
import { upstreamBlocks } from './upstream.ts';
import type { UpstreamFinding } from './upstream.ts';

/*
 * Turns a registry row into an outcome. The order is fixed and the reasoning is the report's: an unpublished upstream
 * operation blocks a scenario whatever D25 has built (BLOCKED_UPSTREAM); a missing D25 feature or a missing runner means
 * it was not executed (NOT_RUN); only an executed runner can yield PASS or FAIL, and only with the artifacts it recorded.
 */

/**
 * What an executed runner observed: the artifacts that show it and every check it made. A runner that records an
 * exchange and asserts nothing has not observed anything: it has no checks, and is not a PASS.
 */
export interface Observation {
  readonly artifacts: readonly Artifact[];
  readonly checks: readonly Check[];
}

export interface ScenarioRunner<Context, Failure, Requirements> {
  readonly id: string;
  readonly run: (context: Context) => Effect.Effect<Observation, Failure, Requirements>;
}

export interface RunInput<Context, Failure, Requirements> {
  readonly capabilities: CapabilityReport;
  readonly context: Context;
  readonly registry: readonly ScenarioDefinition[];
  readonly runners: readonly ScenarioRunner<Context, Failure, Requirements>[];
  /** The substituted owner seeds of the world a row rests on, by the fixtures it reads; named in a PASS. */
  readonly substitutionsOf?: ((definition: ScenarioDefinition) => readonly string[]) | undefined;
  readonly upstream: ReadonlyMap<UpstreamKey, UpstreamFinding>;
  /** Rows this run cannot execute although nothing they require is missing, each with the exact reason. */
  readonly withheld?: ReadonlyMap<string, string> | undefined;
}

export interface ScenarioResult {
  readonly definition: ScenarioDefinition;
  readonly outcome: ScenarioOutcome;
}

/** A runner that crashed: not a failed expectation, a defect of the harness or of the world to be fixed. */
export interface RunnerDefect {
  readonly code: 'crash' | 'missing_artifact' | 'missing_check' | 'upstream_drift';
  readonly id: string;
  readonly message: string;
}

const lanesOf = (capabilities: readonly Capability[]): readonly Lane[] => [
  ...new Set(capabilities.map((capability) => laneOf(capability))),
];

/** The outcome a scenario has before any runner runs: blocked, not runnable, or runnable. */
export const preRunOutcome = (
  definition: ScenarioDefinition,
  capabilities: CapabilityReport,
  upstream: ReadonlyMap<UpstreamKey, UpstreamFinding>,
  hasRunner: boolean,
  withheld?: string,
): ScenarioOutcome | undefined => {
  const blocks = definition.upstream.flatMap((key) => {
    const finding = upstream.get(key);
    return finding?.blocked === true ? [{ block: upstreamBlocks[key], finding }] : [];
  });
  const [firstBlock] = blocks;
  if (firstBlock !== undefined) {
    return blockedUpstream({
      evidence: {
        detail: blocks.map(({ finding }) => finding.evidence.detail).join(' | '),
        kind: blocks.every(({ finding }) => finding.evidence.kind === 'OPENAPI_ABSENT') ? 'OPENAPI_ABSENT' : 'DECLARED',
      },
      operation: blocks.map(({ block }) => block.operation).join('; '),
      ownerIssues: [...new Set(blocks.flatMap(({ block }) => block.ownerIssues))],
    });
  }
  const missing = definition.requires.filter((capability) => !capabilities.present.has(capability));
  if (missing.length > 0) {
    return notRun(
      `waiting for ${missing.join(', ')} (lanes ${lanesOf(missing).join(', ')}): ${missing.map((capability) => capabilities.evidence.get(capability) ?? capability).join('; ')}`,
      missing,
    );
  }
  if (withheld !== undefined) {
    return notRun(withheld);
  }
  return hasRunner
    ? undefined
    : notRun(
        `no runner is registered for ${definition.id}; its owner lanes (${definition.owners.join(', ')}) add runners/${definition.id}.ts`,
      );
};

const withoutRunner = (definition: ScenarioDefinition): ScenarioOutcome =>
  notRun(`no runner is registered for ${definition.id}`);

/** Runs one runner and turns its exit into an outcome, naming a crash as a defect instead of hiding it. */
const execute = <Context, Failure, Requirements>(
  definition: ScenarioDefinition,
  runner: ScenarioRunner<Context, Failure, Requirements>,
  context: Context,
  substitutions: readonly string[],
) =>
  Effect.gen(function* execution() {
    const exit = yield* runner.run(context).pipe(Effect.exit);
    if (Exit.isFailure(exit)) {
      const message = Cause.pretty(exit.cause);
      return {
        defect: Option.some<RunnerDefect>({ code: 'crash', id: definition.id, message }),
        outcome: notRun(`the runner of ${definition.id} did not complete: ${message.split('\n')[0] ?? message}`),
      };
    }
    const { artifacts, checks } = exit.value;
    if (artifacts.length === 0) {
      return {
        defect: Option.some<RunnerDefect>({
          code: 'missing_artifact',
          id: definition.id,
          message: 'the runner recorded no artifact',
        }),
        outcome: notRun(`the runner of ${definition.id} recorded no artifact, so nothing was observed`),
      };
    }
    if (checks.length === 0) {
      return {
        defect: Option.some<RunnerDefect>({
          code: 'missing_check',
          id: definition.id,
          message: 'the runner asserted nothing',
        }),
        outcome: notRun(`the runner of ${definition.id} recorded exchanges but made no check, so nothing was verified`),
      };
    }
    const violations = checks
      .filter(({ held }) => !held)
      .map(({ expected, name, observed }) => `${name}: expected ${expected}, observed ${observed}`);
    return {
      defect: Option.none<RunnerDefect>(),
      outcome:
        violations.length === 0
          ? passed(artifacts, checks, substitutions)
          : failed(artifacts, checks, violations, substitutions),
    };
  });

export const runScenarios = Effect.fn('StorefrontAcceptance.runScenarios')(function* run<
  Context,
  Failure,
  Requirements,
>(input: RunInput<Context, Failure, Requirements>) {
  const results: ScenarioResult[] = [];
  const defects: RunnerDefect[] = [];
  for (const definition of input.registry) {
    const runner = input.runners.find(({ id }) => id === definition.id);
    const before = preRunOutcome(
      definition,
      input.capabilities,
      input.upstream,
      runner !== undefined,
      input.withheld?.get(definition.id),
    );
    const executed =
      before === undefined && runner !== undefined
        ? yield* execute(definition, runner, input.context, input.substitutionsOf?.(definition) ?? [])
        : { defect: Option.none<RunnerDefect>(), outcome: before ?? withoutRunner(definition) };
    if (Option.isSome(executed.defect)) {
      defects.push(executed.defect.value);
    }
    results.push({ definition, outcome: executed.outcome });
  }
  return { defects, results } as const;
});
