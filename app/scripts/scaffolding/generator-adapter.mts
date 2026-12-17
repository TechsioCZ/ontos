import nodePath from 'node:path';
import type { NodeServices } from '@effect/platform-node';
import type { GeneratorContext, GeneratorCore } from '@modern-js/codesmith';
import { Effect, FileSystem } from 'effect';

import { ensureUniqueMutationPaths, formatGeneratedMutationContent, scaffoldFailure } from './shared.mts';
import type { ScaffoldPlan, ScaffoldFailure } from './shared.mts';

type TypedGeneratorContext<Config> = Omit<GeneratorContext, 'config'> & {
  readonly config: Config;
};

type EffectScaffoldPlanner<Config, Result, PlannerError, Services> = (
  workspaceRoot: string,
  config: Config,
) => Effect.Effect<ScaffoldPlan<Result>, PlannerError, Services>;

export const applyMutationPlanEffect = <Result,>(
  core: GeneratorCore,
  plan: ScaffoldPlan<Result>,
): Effect.Effect<Result, ScaffoldFailure, FileSystem.FileSystem> =>
  Effect.gen(function* applyMutationPlanProgram() {
    ensureUniqueMutationPaths(plan.mutations);
    for (const mutation of plan.mutations) {
      const relative = nodePath.relative(core.outputPath, mutation.path);
      if (relative.startsWith(`..${nodePath.sep}`) || relative === '..' || nodePath.isAbsolute(relative)) {
        return yield* scaffoldFailure(`Codesmith mutation escapes its output root: ${mutation.path}`);
      }
    }
    const writes = yield* Effect.forEach(
      plan.mutations.filter((mutation) => mutation.kind !== 'delete'),
      (mutation) =>
        formatGeneratedMutationContent(mutation.path, mutation.content).pipe(
          Effect.map((content) => ({ ...mutation, content })),
        ),
    );
    const deletions = plan.mutations.filter((mutation) => mutation.kind === 'delete');
    yield* Effect.forEach(
      writes,
      (mutation) =>
        Effect.tryPromise({
          catch: (cause) => scaffoldFailure(`Codesmith failed to write ${mutation.path}`, cause),
          try: async () =>
            await core.output.fs(nodePath.relative(core.outputPath, mutation.path), mutation.content, 'utf-8'),
        }).pipe(Effect.uninterruptible),
      { concurrency: 'unbounded', discard: true },
    );
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(deletions, (mutation) => fileSystem.remove(mutation.path), {
      concurrency: 'unbounded',
      discard: true,
    }).pipe(Effect.mapError((cause) => scaffoldFailure('Codesmith failed to delete an artifact', cause)));
    return plan.result;
  });

export const createCodesmithGenerator = <Config, Result, PlannerError, Services extends NodeServices.NodeServices>(
  planner: EffectScaffoldPlanner<Config, Result, PlannerError, Services>,
) =>
  Effect.fn('planAndApplyScaffold')(function* planAndApplyScaffold(
    context: TypedGeneratorContext<Config>,
    core: GeneratorCore,
  ) {
    const plan = yield* planner(core.outputPath, context.config);
    return yield* applyMutationPlanEffect(core, plan);
  });
