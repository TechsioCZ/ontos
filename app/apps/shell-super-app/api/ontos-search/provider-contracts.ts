import type {
  ApplicationCompositionModule,
  OperationalScope,
  TenantModuleStateServiceContract,
} from '@app/core-runtime';
import { Schema } from 'effect';
import type { Effect, Redacted } from 'effect';

import type { ShellSearchPayload } from '../../shared/browser-api.ts';
import type {
  InstalledModuleCatalogUnavailableError,
  ShellInstalledCatalog,
} from '../modules/installed-module-catalog.ts';
import type { ShellAccessGate } from '../modules/shell-access-decisions.ts';

export type OntosSearchRequest = Omit<ShellSearchPayload, 'compositionRevision'>;

export class ShellProviderUnavailableError extends Schema.TaggedError<ShellProviderUnavailableError>()(
  'ShellProviderUnavailableError',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}

export interface ShellProviderAssertionIssuer {
  readonly issueAssertion: (input: {
    readonly appId: string;
    readonly compositionRevision: string;
    readonly context: OperationalScope;
  }) => Effect.Effect<Redacted.Redacted, ShellProviderUnavailableError>;
}

export interface ShellProviderDependencies extends ShellProviderAssertionIssuer {
  readonly access: ShellAccessGate;
  readonly catalog: Effect.Effect<ShellInstalledCatalog, InstalledModuleCatalogUnavailableError>;
  readonly moduleStates: Pick<TenantModuleStateServiceContract, 'getTenantModuleStates'>;
}

export interface ShellSearchProviderRequest extends OntosSearchRequest {
  readonly appId: string;
  readonly authorization: Redacted.Redacted;
  readonly catalog: ShellInstalledCatalog;
  readonly compositionRevision: string;
  readonly contributionKey: string;
  readonly correlationId: string;
  readonly moduleId: string;
  readonly release: ApplicationCompositionModule;
  readonly resourceType: string;
  readonly searchKey: string;
}

export interface ShellSearchProviderHandler {
  readonly search: (
    input: ShellSearchProviderRequest,
  ) => Effect.Effect<readonly unknown[], ShellProviderUnavailableError>;
}
