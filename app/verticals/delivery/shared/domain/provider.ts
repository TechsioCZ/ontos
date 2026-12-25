import { Schema } from 'effect';

const ref = Schema.NonEmptyString.check(Schema.isTrimmed());
const time = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identity = {
  accountRef: ref,
  channel: Schema.Literals(['B2B', 'B2C']),
  country: ref,
  environment: Schema.Literals(['TEST', 'PRODUCTION']),
  family: Schema.Literals(['SERVICE', 'DIRECTORY', 'COLLECTION']),
  kind: Schema.Literals(['HOME', 'PICKUP', 'MERCHANT']),
  legalEntityId: ref,
  marketId: ref,
  methodRef: ref,
  path: Schema.Literals(['SYMMY', 'DIRECT']),
  routeRef: ref,
  serviceRef: ref,
  sourceRef: ref,
  storefrontId: ref,
  tenantId: ref,
};
export const ProviderRouteSchema = Schema.Struct({
  ...identity,
  credentialRef: ref,
  enabled: Schema.Boolean,
  revision: ref,
  symmyAvailable: Schema.Boolean,
  validUntil: time,
});
export type ProviderRoute = typeof ProviderRouteSchema.Type;
const health = {
  correlationRef: ref.check(Schema.isPattern(/^[a-zA-Z0-9._:-]{1,128}$/u)),
  coverage: Schema.Literals(['NONE', 'PARTIAL', 'FULL']),
  directoryReason: Schema.optionalKey(Schema.Literals(['REGION', 'TEMPORARY', 'UNSUPPORTED'])),
  observedAt: time,
  operation: Schema.Literals(['SERVICE', 'BAND', 'DIRECTORY', 'POINT', 'COLLECTION']),
  origin: Schema.Literals(['SYMMY', 'SOURCE', 'UNKNOWN']),
  retryable: Schema.Boolean,
  validUntil: time,
};
export const ProviderHealthObservationSchema = Schema.Struct({
  ...health,
  outcome: Schema.Literals(['OUTAGE', 'RECOVERED', 'REJECTED', 'DISABLED', 'PARTIAL']),
  route: ProviderRouteSchema,
});
export type ProviderHealthObservation = typeof ProviderHealthObservationSchema.Type;
export const ProviderAlertSchema = Schema.Struct({
  ...identity,
  ...health,
  nextStep: Schema.Literals(['RETRY', 'CHECK_ROUTE', 'NONE']),
  openedAt: time,
  outcome: Schema.Literals(['OUTAGE', 'RECOVERED', 'PARTIAL']),
});
export type ProviderAlert = typeof ProviderAlertSchema.Type;
