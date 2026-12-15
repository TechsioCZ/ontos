import { Effect, Schema } from 'effect';
import { TrustedPrincipalContextSchema } from '../../actions/principal-context.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { releaseRefusal } from '../catalog/errors.ts';

/** The identity the planner reads under; no person of any tenant. */
const PUBLICATION_ACTOR = '00000000-0000-4000-8000-000000000a11';

/** Nobody acts here: reading a tenant's intent needs a request scope, and the planner writes nothing. */
export const publicationScope = (tenantId: string) =>
  Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: PUBLICATION_ACTOR,
    authContextRef: 'job:access-catalog-publication',
    authMethod: 'session',
    principalId: PUBLICATION_ACTOR,
    tenantId,
  }).pipe(
    Effect.map((context) => ({ ...context, correlationId: 'access-catalog-publication' }) satisfies OperationalScope),
    Effect.mapError((issue) => releaseRefusal('access_catalog_release_declarations_refused', issue.message)),
  );
