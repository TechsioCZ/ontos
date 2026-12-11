import type { OperationalScope } from '@app/core-runtime';
import type { CoreSearchStaffVisibilityRefInput } from '@app/core-runtime/search/foundation/staff-visibility';
import { Context } from 'effect';
import type { Effect, Redacted } from 'effect';

import type { ShellProviderUnavailableError } from './provider-contracts.ts';

/** The relay of one owner visibility question to the owner deployment, under the caller's issued assertion. */
export interface OntosSearchOwnerGatewayService {
  readonly visible: (input: {
    /** The owner deployment of the read. */
    readonly appId: string;
    readonly authorization: Redacted.Redacted;
    readonly compositionRevision: string;
    readonly path: string;
    readonly refs: readonly CoreSearchStaffVisibilityRefInput[];
    /** The caller's trusted scope; only its request identity reaches the owner, as a header. */
    readonly scope: OperationalScope;
  }) => Effect.Effect<ReadonlySet<string>, ShellProviderUnavailableError>;
}

export class OntosSearchOwnerGateway extends Context.Service<OntosSearchOwnerGateway, OntosSearchOwnerGatewayService>()(
  '@app/shell-super-app/api/ontos-search/owner-gateway/OntosSearchOwnerGateway',
) {}
