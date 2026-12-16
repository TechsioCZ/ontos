import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { Effect, Schedule, Schema } from 'effect';
import { discoveryGuestCorrelations, isDiscoveryGuestProof } from './commerce-search-discovery-guest.mts';
import type { DiscoveryGuestProof } from './commerce-search-discovery-guest.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Binding {
  readonly catalog: Parameters<typeof isDiscoveryGuestProof>[1];
  readonly composition: { readonly revision: string };
  readonly guestProof: DiscoveryGuestProof;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
}
interface Input extends Binding {
  readonly transcript: Effect.Effect<string>;
  readonly verifyNoHistory: Effect.Effect<void, Error>;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryReadAuditProof'));
export type DiscoveryReadAuditProof = typeof Proof.Type;
const receipts = new WeakMap<
  object,
  {
    readonly compositionRevision: string;
    readonly first: DiscoveryTenantPair['first'];
    readonly guestProof: DiscoveryGuestProof;
  }
>();
export const isDiscoveryReadAuditProof = (proof: typeof Schema.Unknown.Type, input: Binding) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.guestProof === input.guestProof &&
    saved.compositionRevision === input.composition.revision &&
    isDeepStrictEqual(saved.first, input.tenants.first) &&
    isDiscoveryGuestProof(input.guestProof, input.catalog, input.projectionRevision)
  );
};

// The native child uses Effect's console logger. Match the entire annotation set, not just the
// correlation: an extra query, digest, credential or unrecognized annotation must fail the proof.
const validRecord = (record: string, input: Binding, correlation: string) => {
  const { clientId, storefrontAppId, tenantId } = input.tenants.first;
  const expected = new Set([
    "actorKind: 'guest'",
    "channel: 'B2C'",
    `clientPrincipalId: '${clientId}'`,
    `compositionRevision: '${input.composition.revision}'`,
    `correlationId: '${correlation}'`,
    "outcomeClass: 'success'",
    "outcomeCode: 'SUCCESS'",
    "routeKey: 'search.list'",
    'status: 200',
    `storefrontAppId: '${storefrontAppId}'`,
    `tenantId: '${tenantId}'`,
  ]);
  const phases = new Set([
    'searchPreRegistryMillis',
    'searchRegistryMillis',
    'searchDelegationMillis',
    'searchOwnerMillis',
  ]);
  let latency = false;
  let owners = false;
  for (const line of record.split(',\n')) {
    const field = line.trim();
    const phase = /^(?<name>[a-zA-Z]+): (?<millis>0|[1-9]\d{0,4})$/u.exec(field)?.groups;
    if (
      expected.delete(field) ||
      (phase?.['name'] !== undefined && Number(phase['millis']) <= 60_000 && phases.delete(phase['name']))
    ) {
      continue;
    }
    if (!latency && /^latencyMillis: (?:0|[1-9]\d{0,14})$/u.test(field)) {
      latency = true;
    } else if (
      !owners &&
      (field === "ownersCalled: [ 'commerce-search' ]" ||
        field === "ownersCalled: [ 'storefront-registry', 'commerce-search' ]")
    ) {
      owners = true;
    } else {
      return false;
    }
  }
  return latency && owners && expected.size === 0;
};
const invalid = () => new Error('D26 Guest: missing or unsafe edge request records');

export const verifyDiscoveryReadAudit = Effect.fnUntraced(function* verifyDiscoveryReadAudit(input: Input) {
  const { guestProof } = input;
  const correlations = discoveryGuestCorrelations(guestProof);
  if (
    !isDiscoveryGuestProof(guestProof, input.catalog, input.projectionRevision) ||
    !correlations ||
    correlations[0] === correlations[1]
  ) {
    return yield* Effect.fail(invalid());
  }
  yield* input.verifyNoHistory;
  // The HTTP response and the child's stdout arrive on separate pipes. Wait only for complete
  // records and never log, persist or return the raw transcript, even on a failed assertion.
  const output = yield* input.transcript.pipe(
    Effect.map(stripVTControlCharacters),
    Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: (text) => text.split('\n}\n').length >= 3 }),
    Effect.timeoutOrElse({ duration: '3 seconds', orElse: () => Effect.fail(invalid()) }),
  );
  const records = output.split(/\[\d{2}:\d{2}:\d{2}\.\d{3}\] INFO \(#\d+\): Commerce storefront request \{\n/u);
  const [prefix, sku, title] = records;
  if (
    prefix !== '' ||
    records.length !== 3 ||
    sku?.endsWith('\n}\n') !== true ||
    title?.endsWith('\n}\n') !== true ||
    !validRecord(sku.slice(0, -3), input, correlations[0]) ||
    !validRecord(title.slice(0, -3), input, correlations[1])
  ) {
    return yield* Effect.fail(invalid());
  }
  const proof = Proof.make(Object.freeze({}));
  receipts.set(proof, {
    compositionRevision: input.composition.revision,
    first: structuredClone(input.tenants.first),
    guestProof,
  });
  return proof;
}, Effect.withTracerEnabled(false));
