import { Effect, Option } from 'effect';

import type { CommerceSearchCapabilitiesService } from '../../capabilities/registry.ts';
import { ConfigurationPersistenceUnavailable } from './errors.ts';
import type { ConfigurationLaneSlice } from './lane-routines.ts';
import type { ConfigurationAssessmentInputs, ConfigurationScopeFacts } from './operations.ts';

const scopeKey = ({
  languageTag,
  storefrontAppId,
}: {
  readonly languageTag: string;
  readonly storefrontAppId: string;
}) => `${storefrontAppId} ${languageTag}`;

export const collectConfigurationAssessmentInputs = Effect.fn('CommerceSearch.collectConfigurationAssessmentInputs')(
  function* collectConfigurationAssessmentInputs(
    tenantId: string,
    inventory: readonly ConfigurationLaneSlice[],
    factsSource: Pick<CommerceSearchCapabilitiesService, 'lexiconBounds' | 'read' | 'scopeEvidence'>,
    allocateLaneId: Effect.Effect<string>,
  ) {
    const facts = yield* Effect.forEach(
      [...new Set(inventory.map(scopeKey))],
      (key) => {
        const slices = inventory.filter((slice) => scopeKey(slice) === key);
        const [scope] = slices;
        const evidence =
          scope === undefined
            ? Option.none()
            : factsSource.scopeEvidence({
                languageTag: scope.languageTag,
                storefrontAppId: scope.storefrontAppId,
                tenantId,
              });
        if (Option.isNone(evidence)) {
          return Effect.fail(
            new ConfigurationPersistenceUnavailable({ cause: 'Missing owner facts for a live configuration scope' }),
          );
        }
        const layouts = new Map<string, ConfigurationLaneSlice['metricLayout']>(
          slices.map(({ metricLayout, sliceId }) => [sliceId, metricLayout]),
        );
        return Effect.succeed([
          key,
          { ...evidence.value, sliceLayout: (sliceId: string) => layouts.get(sliceId) },
        ] as const);
      },
      { concurrency: 1 },
    );
    const byScope = new Map<string, ConfigurationScopeFacts>(facts);
    return {
      allocateLaneId,
      capabilities: yield* factsSource.read,
      lexiconBounds: factsSource.lexiconBounds,
      scopeFacts: (scope) => Option.fromNullishOr(byScope.get(scopeKey(scope))),
    } satisfies ConfigurationAssessmentInputs;
  },
);
