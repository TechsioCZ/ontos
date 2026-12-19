import { Effect, Layer, Option, Predicate } from 'effect';

import {
  assessRetention,
  contentScopeOfCategory,
  RECORD_CATEGORIES,
  RETENTION_GATE_CODE,
  unruledPersonalCategories,
} from '../lifecycle/evidence.ts';
import { notBuiltDetail, OutputBuilders } from '../ports/output-builder.ts';
import type { BuildOutcome, BuildRequest, NotBuilt } from '../ports/output-builder.ts';
import { RetentionRulesPort } from '../ports/retention-rules.ts';
import { recordControllerOf } from './record-controller.ts';

/*
 * Every build states which approved Retention Rule covers the records it leaves behind, and what is owed where none does
 * (#1734, #1737). The statement is kept with the build's report for the operator, and nothing is deleted for it. A
 * missing mandatory policy is not bypassed: while a record category that may refer to a person has no approved rule, a
 * build that would produce an output produces none, so nothing new is staged or issued. A stop the builder states itself
 * is passed on as it is, so a proven empty set still ends issuance and no withdrawal waits for a rule. A feed's selling
 * Legal Entity is asked as the Controller; a sitemap names none, so the Tenant's stated record Controller is asked.
 */

const NO_NOTES = { ineligible: [], missing: [], withoutLastmod: [] } as const;

/** The builders, with the retention evaluation added to every report and required of every output. */
export const RetentionEvaluatedBuildersLive = Layer.effect(
  OutputBuilders,
  Effect.gen(function* retentionEvaluatedBuilders() {
    const builders = yield* OutputBuilders;
    const rules = yield* RetentionRulesPort;

    const rulesOf = Effect.fn('Refresh.retentionRules')(function* rulesOf({ context, tenantId }: BuildRequest) {
      const controller = Predicate.isTagged(context, 'FeedContext')
        ? Option.some(context.commercial.sellingLegalEntityId)
        : yield* recordControllerOf(tenantId);
      return Option.isNone(controller)
        ? { _tag: 'ControllerNotDetermined' as const }
        : yield* rules.statuses(controller.value, RECORD_CATEGORIES.map(contentScopeOfCategory));
    });

    return {
      build: Effect.fn('Refresh.buildWithRetention')(function* buildWithRetention(request: BuildRequest) {
        const outcome: BuildOutcome = yield* builders.build(request);
        const built = Predicate.isTagged(outcome, 'Built');
        if (!built && outcome.report === undefined) {
          return outcome;
        }
        const retention = assessRetention(yield* rulesOf(request));
        const report = { ...(outcome.report ?? NO_NOTES), retention };
        const unruled = unruledPersonalCategories(retention);
        if (!built || unruled.length === 0) {
          return { ...outcome, report };
        }
        const stopped: NotBuilt = {
          _tag: 'NotBuilt',
          code: RETENTION_GATE_CODE,
          detail: notBuiltDetail(`No approved Retention Rule covers these records: ${unruled.join(', ')}`),
          evidence: [],
          reason: 'MANDATORY_FACT_UNVERIFIABLE',
          report,
        };
        // The items are kept, so staging still sees a published item this build confirms gone and stops issuing it.
        return outcome.items === undefined ? stopped : { ...stopped, items: outcome.items };
      }),
    };
  }),
);
