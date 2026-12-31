#!/usr/bin/env node
/**
 * Links every active CRM client of one company to its canonical identity in Party Registry (CRM.md §3/§4, ADR-0015).
 * LOCAL demo helper, idempotent; runs through the public governed APIs as a company administrator, exactly like a
 * správce clicking "Propojit s Party Registry" on each client card:
 *
 *   1. reads the CRM records and the registry customer list;
 *   2. for a client without PartyRef reuses a current registry CUSTOMER with the same IČO (or, without IČO, the
 *      same exact name), otherwise creates the ORGANIZATION Party (IČO/DIČ unverified), resolves a no-candidate
 *      duplicate case as CREATE_NEW, onboards it as CUSTOMER and records its e-mail / phone / address as Contact
 *      Points. A duplicate case WITH candidate parties is left for an identity reviewer (reported, not linked);
 *   3. stores the link with the CRM `LinkClientParty` command, which re-reads the Counterparty on the server.
 *
 *   cd app/verticals/crm && node scripts/link-party-registry.mts            # read-only plan
 *   cd app/verticals/crm && node scripts/link-party-registry.mts --apply    # write
 *
 * Environment (defaults = local Hanák demo): ONTOS_DEMO_SEED_URL (http://localhost:3020), ONTOS_DEMO_SEED_TENANT_ID,
 * ONTOS_DEMO_SEED_LEGAL_ENTITY_ID, ONTOS_DEMO_SEED_EMAIL (spravce@hanak.demo), ONTOS_DEMO_SEED_PASSWORD.
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import {
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
  CreatePartyPayloadJsonSchema,
  CreatePartyResultSchema,
  DuplicateCandidateDetailRequestSchema,
  DuplicateCandidateDetailResponseSchema,
  AddContactPointPayloadSchema,
  AddContactPointResultSchema,
  ResolveDuplicateCandidateCreatePayloadSchema,
  ResolveDuplicateCandidateCreateResultSchema,
} from '@app/party-registry/api';
import { Config, ConfigProvider, Console, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';

import { connectSeedClient, ownerAction } from '../../../scripts/demo/seed-client.mts';
import { ApplyCommandPayloadSchema } from '../shared/actions/apply-command.ts';
import type { SeedClient, DemoSeedError } from '../../../scripts/demo/seed-client.mts';

const partyAudience = 'party-registry';
const crmAudience = 'crm';
const source = 'demo.crm.party-link-v1';

const CrmClientSchema = Schema.Struct({
  address: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
  id: Schema.String,
  kind: Schema.Literals(['organization', 'person']),
  name: Schema.String,
  partyRef: Schema.optionalKey(
    Schema.Struct({ counterpartyId: Schema.optionalKey(Schema.String.pipe(Schema.brand('CounterpartyId'))) }),
  ),
  phone: Schema.optionalKey(Schema.String),
  regNo: Schema.optionalKey(Schema.String),
  status: Schema.String,
  vatNo: Schema.optionalKey(Schema.String),
});
type CrmClient = typeof CrmClientSchema.Type;
const CrmRecords = Schema.Struct({
  revision: Schema.Int,
  state: Schema.Struct({ clients: Schema.Struct({ items: Schema.Array(CrmClientSchema) }) }),
});
const Empty = Schema.Struct({});
const CustomerSchema = Schema.Struct({
  companyId: Schema.OptionFromNullOr(Schema.String.pipe(Schema.brand('CompanyId'))),
  counterpartyId: Schema.String.pipe(Schema.brand('PartyId')).pipe(Schema.brand('CounterpartyId')),
  displayName: Schema.OptionFromNullOr(Schema.String),
  partyId: Schema.String.pipe(Schema.brand('PartyId')),
  status: Schema.String,
});
type Customer = typeof CustomerSchema.Type;
const Customers = Schema.Struct({ items: Schema.Array(CustomerSchema) });
const ListRequest = Schema.Struct({ includeArchived: Schema.Boolean, limit: Schema.Int });
const PartyLink = Schema.Struct({
  counterpartyId: Schema.String.pipe(Schema.brand('PartyId')).pipe(Schema.brand('CounterpartyId')),
  partyId: Schema.String.pipe(Schema.brand('PartyId')),
});
/** CRM's `apply-command` Action owns `LinkClientParty` (`shared/commands/clients.ts`). */
const applyCrmCommand = ownerAction('apply-command', Schema.toEncoded(ApplyCommandPayloadSchema));

const fold = (value: string) =>
  value
    .normalize('NFD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('cs')
    .trim();

/** Czech IČO checksum (the registry rejects an invalid one). */
const IcoSchema = Schema.String.check(
  Schema.isPattern(/^\d{8}$/u),
  Schema.makeFilter((value) => {
    const digits = Array.from(value, Number);
    const sum = digits.slice(0, 7).reduce((total, digit, index) => total + digit * (8 - index), 0);
    return (11 - (sum % 11)) % 10 === digits[7];
  }),
).pipe(Schema.brand('Ico'));
export const validIco = Schema.is(IcoSchema);

export const addressContactPoint = (address: string | undefined) => {
  const parts = (address ?? '').split(',').map((part) => part.trim());
  const zip = /^(?<postalCode>\d{3}\s?\d{2})\s+(?<city>\S.*)$/u.exec(parts.at(-1) ?? '');
  return zip === null || parts.length < 2
    ? undefined
    : {
        address: {
          addressLine1: parts.slice(0, -1).join(', '),
          city: zip.groups?.['city'] ?? '',
          countryCode: 'CZ',
          postalCode: zip.groups?.['postalCode'] ?? '',
        },
        purposes: [{ preferred: true, purpose: 'CORRESPONDENCE' as const }],
        type: 'ADDRESS' as const,
      };
};

/** The registry customer this client already is: same IČO, or (no IČO) the same exact name. */
export const matchingCustomer = (client: CrmClient, customers: readonly Customer[]) => {
  const matches = customers.filter(
    (customer) =>
      customer.status === 'ACTIVE' &&
      (client.regNo === undefined
        ? Option.isSome(customer.displayName) && fold(customer.displayName.value) === fold(client.name)
        : Option.getOrNull(customer.companyId) === client.regNo),
  );
  return matches.length > 1 ? 'ambiguous' : matches[0];
};

/**
 * The Party candidate name fields for one CRM client. Party Registry derives `displayName` from
 * `businessName` for organizations and from `firstName`/`lastName` for people, so the derived display
 * name stays equal to the name the CRM recorded.
 */
export const candidateNameFields = (client: Pick<CrmClient, 'kind' | 'name'>) => {
  if (client.kind === 'organization') {
    return { businessName: client.name };
  }
  const [first = '', ...rest] = client.name.trim().split(/\s+/u);
  return rest.length === 0 ? { firstName: first } : { firstName: first, lastName: rest.join(' ') };
};

const createCustomer = (
  client: SeedClient & { readonly target: { readonly tenantId: string } },
  crmClient: CrmClient,
  now: string,
) =>
  Effect.gen(function* createCustomerInRegistry() {
    const evidenceReference = `demo:crm-party-link:${crmClient.id}`.slice(0, 200);
    const organization = crmClient.kind === 'organization';
    const created = yield* client.call(
      partyAudience,
      '/party-registry/actions/create-party',
      CreatePartyPayloadJsonSchema,
      {
        candidate: {
          ...candidateNameFields(crmClient),
          evidenceRefs: [evidenceReference],
          officialIdentifiers: [
            ...(organization && validIco(crmClient.regNo)
              ? [{ identifierType: 'ICO' as const, value: crmClient.regNo }]
              : []),
            ...(organization && crmClient.vatNo !== undefined && /^CZ\d{8,10}$/u.test(crmClient.vatNo)
              ? [{ identifierType: 'CZ_DIC' as const, value: crmClient.vatNo }]
              : []),
          ],
          partyType: organization ? 'ORGANIZATION' : 'PERSON',
          provenance: { method: 'MANUAL_ENTRY', source },
          subjectEvidence: [
            {
              basis: 'DIRECT_INTERACTION',
              evidenceRef: evidenceReference,
              kind: 'ACTOR_ATTESTATION',
              observedSubject: organization ? 'ORGANIZATION' : 'PERSON',
              statement: `Demo CRM client ${crmClient.name} entered by the company administrator`,
              subjectKey: evidenceReference,
            },
          ],
          validFrom: now,
        },
      },
      Schema.toEncoded(CreatePartyResultSchema),
      true,
    );
    let partyId: string;
    if (created.outcome === 'AMBIGUOUS') {
      const detail = yield* client.call(
        partyAudience,
        '/reads/duplicate-candidate-detail',
        Schema.toEncoded(DuplicateCandidateDetailRequestSchema),
        { caseRef: created.caseRef },
        Schema.toEncoded(DuplicateCandidateDetailResponseSchema),
      );
      if (detail.candidateParties.length !== 0 || detail.lifecycleState !== 'OPEN') {
        return { needsReview: true as const };
      }
      const resolved = yield* client.call(
        partyAudience,
        '/party-registry/actions/resolve-duplicate-candidate-create',
        Schema.toEncoded(ResolveDuplicateCandidateCreatePayloadSchema),
        {
          caseRef: created.caseRef,
          expectedRevision: detail.revision,
          reason: 'CRM client explicitly linked by the administrator; the case lists no candidate Party.',
        },
        Schema.toEncoded(ResolveDuplicateCandidateCreateResultSchema),
        true,
      );
      if (resolved.partyRef === null) {
        return { needsReview: true as const };
      }
      partyId = resolved.partyRef.resourceId;
    } else {
      partyId = created.partyRef.resourceId;
    }
    const partyRef = {
      moduleId: 'party.registry' as const,
      resourceId: partyId,
      resourceType: 'party.registry.party' as const,
      tenantId: client.target.tenantId,
    };
    const onboarded = yield* client.call(
      partyAudience,
      '/party-registry/actions/counterparty-customer-onboard',
      Schema.toEncoded(CounterpartyCustomerOnboardPayloadSchema),
      {
        counterpartyProvenance: {
          evidenceReference,
          method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
          reason: 'Existing CRM client of the company',
          source,
        },
        customerEvidence: {
          evidenceReference,
          method: 'APPROVED_PURCHASING_RELATIONSHIP',
          reason: 'Existing CRM client of the company',
          source,
        },
        partyRef,
        validFrom: now,
      },
      Schema.toEncoded(CounterpartyCustomerOnboardResultSchema),
      true,
    );
    const address = addressContactPoint(crmClient.address);
    const contactPoints = [
      ...(crmClient.email === undefined ? [] : [{ preferred: true, type: 'EMAIL' as const, value: crmClient.email }]),
      ...(crmClient.phone === undefined ? [] : [{ preferred: true, type: 'PHONE' as const, value: crmClient.phone }]),
      ...(address === undefined ? [] : [address]),
    ];
    for (const contactPoint of contactPoints) {
      yield* client
        .call(
          partyAudience,
          '/party-registry/actions/add-contact-point',
          Schema.toEncoded(AddContactPointPayloadSchema),
          {
            contactPoint,
            partyRef,
            privacyClassification: 'BUSINESS_SENSITIVE',
            provenance: {
              authoritative: false,
              evidenceReference,
              method: 'MANUAL_CONFIRMATION',
              source: 'USER_ASSERTION',
            },
            validFrom: now,
          },
          Schema.toEncoded(AddContactPointResultSchema),
          true,
        )
        .pipe(
          // A malformed legacy phone / address must not block the identity link; the CRM card keeps the value.
          Effect.catchTag('DemoSeedError', (error) =>
            Console.log(`  ! ${crmClient.name}: kontaktní bod ${contactPoint.type} nepřijat (${error.reason})`),
          ),
        );
    }
    return { link: { counterpartyId: onboarded.counterpartyRef.resourceId, partyId }, needsReview: false as const };
  });

const configuration = Config.all({
  email: Config.String('ONTOS_DEMO_SEED_EMAIL').pipe(Config.withDefault('spravce@hanak.demo')),
  legalEntityId: Config.String('ONTOS_DEMO_SEED_LEGAL_ENTITY_ID').pipe(
    Config.withDefault('71000000-0000-4000-8000-000000000022'),
  ),
  password: Config.Redacted('ONTOS_DEMO_SEED_PASSWORD').pipe(Config.withDefault(Redacted.make('password1234'))),
  shellUrl: Config.String('ONTOS_DEMO_SEED_URL').pipe(Config.withDefault('http://localhost:3020')),
  tenantId: Config.String('ONTOS_DEMO_SEED_TENANT_ID').pipe(Config.withDefault('70000000-0000-4000-8000-000000000020')),
});

const main = (apply: boolean) =>
  Effect.gen(function* linkParties() {
    const { email, password, ...target } = yield* configuration;
    const seed = yield* connectSeedClient(target, email, password);
    const client = { ...seed, target };
    const records = yield* client.call(crmAudience, '/reads/records', Empty, {}, CrmRecords);
    const { items: customers } = yield* client.call(
      partyAudience,
      '/reads/customer-list',
      ListRequest,
      { includeArchived: true, limit: 500 },
      Customers,
    );
    const linked = new Set(
      records.state.clients.items.flatMap((entry) =>
        entry.partyRef?.counterpartyId === undefined ? [] : [entry.partyRef.counterpartyId],
      ),
    );
    // Archived clients stay as they are (history only); restoring one offers the link on its card.
    const pending = records.state.clients.items.filter(
      (entry) => entry.status === 'active' && entry.partyRef?.counterpartyId === undefined,
    );
    yield* Console.log(
      `CRM ${target.legalEntityId}: ${records.state.clients.items.length} klientů, ${pending.length} aktivních bez PartyRef; registr: ${customers.length} zákazníků.`,
    );
    let { revision } = records;
    const now = DateTime.formatIso(yield* DateTime.now);
    const summary = { created: 0, linked: 0, reused: 0, review: 0 };
    for (const crmClient of pending) {
      const existing = matchingCustomer(crmClient, customers);
      if (existing === 'ambiguous' || (existing !== undefined && linked.has(existing.counterpartyId))) {
        summary.review += 1;
      } else {
        const checksumNote = validIco(crmClient.regNo) ? '' : ', neplatný kontrolní součet';
        const identifierLabel = crmClient.regNo === undefined ? '' : ` (IČO ${crmClient.regNo}${checksumNote})`;
        const decisionLabel =
          existing === undefined
            ? 'založit v registru'
            : `existující zákazník ${Option.getOrElse(existing.displayName, () => '')}`;
        yield* Console.log(`- ${crmClient.name}${identifierLabel}: ${decisionLabel}`);
        if (apply) {
          let link: typeof PartyLink.Type;
          if (existing === undefined) {
            const created = yield* createCustomer(client, crmClient, now);
            if (created.needsReview) {
              summary.review += 1;
              yield* Console.log('  ! shoda s jinou Party čeká na rozhodnutí v Zákaznících; nepropojeno');
              continue;
            }
            summary.created += 1;
            link = yield* Schema.decodeUnknownEffect(PartyLink)(created.link);
          } else {
            summary.reused += 1;
            link = { counterpartyId: existing.counterpartyId, partyId: existing.partyId };
          }
          const result = yield* client.apply(
            crmAudience,
            applyCrmCommand,
            { _tag: 'LinkClientParty', clientId: crmClient.id, partyRef: link },
            revision,
            [partyAudience],
          );
          ({ revision } = result);
          linked.add(link.counterpartyId);
          summary.linked += 1;
        }
      }
    }
    yield* Console.log(
      apply
        ? `Hotovo: propojeno ${summary.linked} (nově založeno ${summary.created}, existující ${summary.reused}), k rozhodnutí ${summary.review}.`
        : 'Jen náhled (bez --apply se nic nezapsalo).',
    );
  });

const command = Command.make(
  'link-party-registry',
  { apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)) },
  ({ apply }) =>
    main(apply).pipe(
      Effect.catchTag('DemoSeedError', (failure: DemoSeedError) => Console.error(`Chyba: ${failure.reason}`)),
    ),
);

const mainLive = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
  Layer.provide(
    Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, ConfigProvider.layer(ConfigProvider.fromEnv())),
  ),
);
NodeRuntime.runMain(Effect.scoped(Layer.build(mainLive)));
