import type { OperationalScope } from '@app/core-runtime';
import { Effect, Option } from 'effect';

import { currentResendProviderKeyOf } from '../integrations/resend/resend-submission.service.ts';
import { defaultPrivacyOwnerCoverageOptions } from './privacy-owner-coverage.service.ts';
import type { PrivacyOwnerCoverageOptions } from './privacy-owner-coverage.service.ts';
import { failClosedOwnerExecutionFacts } from './privacy-owner-execution-receipt.service.ts';
import type { OwnerExecutionFacts } from './privacy-owner-execution-receipt.service.ts';

/**
 * Everything the owner cannot know by itself and that only Privacy, a deployment owner or the owner's own enforcement can
 * supply (audit T3-21, T3-24, R-D11):
 * - `coverage.supplied`, `coverage.eligibility`: Privacy's approved references (purpose, retention rule, controller, legal-hold
 *   applicability, human disposition owner) and its per-right Processing Eligibility;
 * - `coverage.backup`: the deployment owner's authoritative backup evaluation;
 * - `coverage.externalRelationships`: the Processing Relationships of provider accounts, from their owners;
 * - `coverage.currentTransportProviderKey`: the configured Messaging Adapter (step 22), the one input read here, from the
 *   deployment's own sender variables (#1671);
 * - `execution`: Privacy's CURRENT blocker assessment and a real enforcement signal, asked again at every evaluation.
 *
 * Both owner Reads obtain them ONLY through a `PrivacyOwnerInputSource`, so the day an owner publishes a supply Read, one
 * implementation here replaces the default and nothing else changes. Until then the source is the explicit fail-closed form:
 * coverage is never COMPLETE, no input counts as supplied, no hold is assessed and no enforcement exists. A deployment
 * whose sender variables give this Tenant no usable sender names no current transport.
 */
export interface PrivacyOwnerInputs {
  readonly coverage: PrivacyOwnerCoverageOptions;
  readonly execution: OwnerExecutionFacts;
}

export type PrivacyOwnerInputSource = (scope: OperationalScope) => Effect.Effect<PrivacyOwnerInputs>;

export const failClosedPrivacyOwnerInputs: PrivacyOwnerInputs = Object.freeze({
  coverage: defaultPrivacyOwnerCoverageOptions,
  execution: failClosedOwnerExecutionFacts,
});

/**
 * The production source: no owner supplies any Privacy input yet (recorded as open owner work, never defaulted to "none
 * needed"). A test gives its own fictional deployment variables in place of the process environment.
 */
export const privacyOwnerInputSourceFrom =
  (environment?: Readonly<Record<string, string>>): PrivacyOwnerInputSource =>
  (scope) =>
    currentResendProviderKeyOf(scope.tenantId, environment).pipe(
      Effect.map(
        Option.match({
          onNone: () => failClosedPrivacyOwnerInputs,
          onSome: (currentTransportProviderKey) => ({
            ...failClosedPrivacyOwnerInputs,
            coverage: { ...failClosedPrivacyOwnerInputs.coverage, currentTransportProviderKey },
          }),
        }),
      ),
    );

export const productionPrivacyOwnerInputSource: PrivacyOwnerInputSource = privacyOwnerInputSourceFrom();
