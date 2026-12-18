import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontRetailConsentChangeResponseSchema,
  StorefrontRetailConsentsReadResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/retail-consents.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { grantPortalCapabilities } from '../support/commerce-storefront-customer.ts';
import {
  customerContext,
  diagnostics,
  edge,
  expectProblem,
  makeWorld,
  privacy,
  registry,
  send,
  signIn,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import {
  captureShellLog,
  expectServedReads,
  followedCorrelationId,
  keepsSecretsOutOfLogs,
  logsOf,
  makeLedger,
  recordingWorld,
  remember,
  rememberingEnvironment,
} from '../support/commerce-storefront-evidence.ts';

/*
 * The signed-in Retail customer's own marketing Consent (#332, #1412 ACT-02) through the real processes: Shell, the
 * edge, Privacy and Customer Context. Privacy asks Customer Context about the customer's binding as the customer, by the
 * Shell's own relay under the operator's opt-in naming Privacy. Staff make the marketing Purpose and its Notice through
 * Privacy's own Actions. The customer's Privacy Subject is written to the case database as Privacy's Subject Action
 * records it: that Action asks Party Registry, which this proof does not run.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const controllerRef = 'controller:srest10-consent';
const purposeFrom = '2026-01-01T00:00:00.000Z';
const language = 'cs-CZ';
const wording = 'Souhlasím se zasíláním obchodních sdělení e-mailem.';

const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const ListSchema = Schema.fromJsonString(StorefrontRetailConsentsReadResponseSchema);
const ChangedSchema = Schema.fromJsonString(StorefrontRetailConsentChangeResponseSchema);
const PurposeSchema = Schema.fromJsonString(
  Schema.Struct({
    purposeRef: Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('ProcessingPurposeId')) }),
    versions: Schema.NonEmptyArray(
      Schema.Struct({ versionId: Schema.String.pipe(Schema.brand('ProcessingPurposeVersionId')) }),
    ),
  }),
);

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
});

const decoded = Effect.fn(function* decoded<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
) {
  yield* expectStatus(world, answer, 200);
  return Schema.decodeUnknownSync(schema)(answer.text);
});

/** One staff command: a gateway context of the production Shell for the staff key, then Privacy's Action. */
const staffCommand = Effect.fn(function* staffCommand(
  world: World,
  secret: string,
  action: string,
  body: Schema.JsonObject,
) {
  const context = yield* send(`${world.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`, {
    body: JSON.stringify({
      audience: privacy,
      compositionRevision: world.compositionRevision,
      legalEntityId: world.companyA,
    }),
    headers: { 'content-type': 'application/json', 'x-api-key': secret },
    method: 'POST',
  });
  const { apiBaseUrl, token } = yield* decoded(world, context, TokenSchema);
  return yield* send(`${world.shellOrigin}${apiBaseUrl}/privacy/actions/${action}`, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': yield* uuid,
      'x-correlation-id': storefrontCorrelationId,
      'x-ontos-composition-revision': world.compositionRevision,
    },
    method: 'POST',
  });
});

/** The customer's Privacy Subject, of the Party behind their Retail profile, as Privacy's Subject Action records it. */
const recordSubject = Effect.fn(function* recordSubject(world: World, partyId: string) {
  const subjectId = yield* uuid;
  const record = {
    createdAt: purposeFrom,
    subject: {
      kind: 'DATA_SUBJECT',
      partyRef: {
        moduleId: 'party.registry',
        resourceId: partyId,
        resourceType: 'party.registry.party',
        tenantId: world.tenantA,
      },
    },
    subjectRef: {
      moduleId: 'privacy.core',
      resourceId: subjectId,
      resourceType: 'privacy.core.privacy-subject',
      tenantId: world.tenantA,
    },
    updatedAt: purposeFrom,
  };
  yield* world.sql(
    `insert into privacy.privacy_subjects
       (privacy_subject_id, tenant_id, legal_entity_id, subject_kind, subject_record)
     values ('${subjectId}', '${world.tenantA}', '${world.companyA}', 'DATA_SUBJECT', '${JSON.stringify(record)}'::jsonb)`,
  );
  return subjectId;
});

/** Staff offer marketing by e-mail: one Purpose that needs Consent per channel, and its marketing Consent Notice. */
const offerMarketing = Effect.fn(function* offerMarketing(world: World, secret: string, governanceOwnerId: string) {
  const purpose = yield* decoded(
    world,
    yield* staffCommand(world, secret, 'create-processing-purpose', {
      businessCode: 'MARKETING',
      effectiveFrom: purposeFrom,
      governanceOwnerId,
      meaning: 'Obchodní sdělení',
      requiredConsentDimensions: ['COMMUNICATION_CHANNEL'],
    }),
    PurposeSchema,
  );
  const [version] = purpose.versions;
  yield* expectStatus(
    world,
    yield* staffCommand(world, secret, 'create-notice-version', {
      input: {
        applicableScope: {
          facts: [
            { dimension: 'CHANNEL', value: 'EMAIL' },
            { dimension: 'CONTROLLER_SCOPE', value: controllerRef },
            { dimension: 'PROCESSING_PURPOSE', value: purpose.purposeRef.resourceId },
            { dimension: 'PROCESSING_PURPOSE_VERSION', value: version.versionId },
          ],
          operation: 'MARKETING_CONSENT_OFFER',
          processingScopeRef: { scopeId: 'marketing-email', scopeType: 'privacy.processing-scope' },
        },
        contentIdentity: `srest10-notice:${yield* uuid}`,
        effectiveFrom: purposeFrom,
        evidenceArtifactRef: null,
        language,
        wording,
      },
      noticeId: yield* uuid,
    }),
    200,
  );
});

interface Session {
  readonly bearer: string;
  readonly cookie: string;
}

const consentsPath = (profileId: string) => `retail-profiles/${profileId}/consents`;

const list = (world: World, session: Session, profileId: string) =>
  world.storefrontCall({ ...session, path: `${consentsPath(profileId)}?language=${language}` });

const change = Effect.fn(function* change(
  world: World,
  session: Session,
  input: {
    readonly body: Schema.JsonObject;
    readonly consentId: string;
    readonly idempotencyKey?: string;
    readonly ifMatch?: string;
    readonly profileId: string;
  },
) {
  return yield* world.storefrontCall({
    ...session,
    body: input.body,
    idempotencyKey: input.idempotencyKey ?? (yield* uuid),
    ifMatch: input.ifMatch,
    method: 'PUT',
    path: `${consentsPath(input.profileId)}/${encodeURIComponent(input.consentId)}`,
  });
});

/**
 * Every retained decision of the customer's one scope, as stored, in the order it was recorded. The storefront names the
 * scope only by an opaque id, so the decisions are found by the customer's Subject.
 */
const history = (world: World, subjectId: string) =>
  world.accessCase.admin
    .unsafe<{ readonly decision: string }>(
      `select decision.decision
         from privacy.consent_decisions decision
         join privacy.consent_scope_bindings binding
           on binding.tenant_id = decision.tenant_id
          and binding.legal_entity_id = decision.legal_entity_id
          and binding.scope_ref = decision.scope_ref
        where binding.privacy_subject_id = '${subjectId}'
        order by decision.recorded_at`,
    )
    .pipe(Effect.orDie);

/** ACT-02: the offered channel is listed, given with the Notice shown, and withdrawn, each against its revision. */
const givesAndWithdrawsOwnConsent = Effect.fn(function* givesAndWithdrawsOwnConsent(
  world: World,
  session: Session,
  subjectId: string,
) {
  const { partyId, profileId } = world.customer;
  const offered = yield* list(world, session, profileId);
  const { consents } = yield* decoded(world, offered, ListSchema);
  expect(offered.headers.get('cache-control')).toBe('no-store');
  expect(consents).toHaveLength(1);
  const [email] = consents;
  expect(email).toMatchObject({
    channel: 'EMAIL',
    notice: { language, wording },
    purposeMeaning: 'Obchodní sdělení',
    revision: 0,
    state: 'NOT_GIVEN',
  });
  // No Party, Subject, controller or evidence is published.
  for (const hidden of [partyId, subjectId, controllerRef, 'provision', world.customer.principalId]) {
    expect(offered.text).not.toContain(hidden);
  }
  const consentId = email?.consentId ?? '';
  const noticeId = email?.notice?.noticeId ?? '';
  // An opaque id: nothing of the scope reference staff or Privacy recorded is published.
  expect(consentId).toMatch(/^consent-[0-9a-f]{40}$/u);

  // A change states the revision it applies to.
  yield* expectProblem(
    world,
    yield* change(world, session, { body: { noticeId, state: 'GIVEN' }, consentId, profileId }),
    428,
    'ACTION_REVISION_REQUIRED',
  );
  const giveKey = yield* uuid;
  const give = { body: { noticeId, state: 'GIVEN' }, consentId, idempotencyKey: giveKey, ifMatch: '"0"', profileId };
  const given = yield* change(world, session, give);
  const recorded = yield* decoded(world, given, ChangedSchema);
  expect(recorded).toMatchObject({ consentId, state: 'GIVEN' });
  expect(given.headers.get('etag')).toBe('"1"');
  expect(yield* history(world, subjectId)).toStrictEqual([{ decision: 'GRANTED' }]);
  // The same request with the same Idempotency-Key is answered with the committed answer and appends nothing.
  const repeated = yield* change(world, session, give);
  expect(yield* decoded(world, repeated, ChangedSchema)).toStrictEqual(recorded);
  expect(repeated.headers.get('etag')).toBe('"1"');
  expect(yield* history(world, subjectId)).toStrictEqual([{ decision: 'GRANTED' }]);
  const provisions = yield* world.accessCase.admin
    .unsafe<{ readonly outcome: string }>(
      `select outcome from privacy.notice_provisions where privacy_subject_ref = '${subjectId}'`,
    )
    .pipe(Effect.orDie);
  expect(provisions).toStrictEqual([{ outcome: 'PROVEN_PROVISION' }]);

  const afterGive = yield* decoded(world, yield* list(world, session, profileId), ListSchema);
  expect(afterGive.consents).toMatchObject([
    { consentId, decisionId: recorded.decisionId, revision: 1, state: 'GIVEN' },
  ]);

  // The revision the customer saw before giving is no longer the Consent's.
  yield* expectProblem(
    world,
    yield* change(world, session, { body: { state: 'WITHDRAWN' }, consentId, ifMatch: '"0"', profileId }),
    412,
    'ACTION_REVISION_CONFLICT',
  );
  expect(yield* history(world, subjectId)).toStrictEqual([{ decision: 'GRANTED' }]);
  // Giving a Consent already given is refused like an unknown one, and appends nothing.
  yield* expectProblem(
    world,
    yield* change(world, session, { body: { noticeId, state: 'GIVEN' }, consentId, ifMatch: '"1"', profileId }),
    404,
    'CONSENT_NOT_FOUND',
  );
  expect(yield* history(world, subjectId)).toStrictEqual([{ decision: 'GRANTED' }]);

  const withdrawn = yield* change(world, session, {
    body: { state: 'WITHDRAWN' },
    consentId,
    ifMatch: '"1"',
    profileId,
  });
  expect(yield* decoded(world, withdrawn, ChangedSchema)).toMatchObject({ consentId, state: 'WITHDRAWN' });
  expect(withdrawn.headers.get('etag')).toBe('"2"');
  expect(yield* history(world, subjectId)).toStrictEqual([{ decision: 'GRANTED' }, { decision: 'WITHDRAWN' }]);
  const afterWithdrawal = yield* decoded(world, yield* list(world, session, profileId), ListSchema);
  expect(afterWithdrawal.consents).toMatchObject([{ consentId, revision: 2, state: 'WITHDRAWN' }]);
  return { consentId, noticeId };
});

/**
 * Two tabs give the withdrawn Consent again on the revision they both saw, with different keys and at the same time:
 * Privacy records exactly one, and the other is `412`.
 */
const racesOnOneRevision = Effect.fn(function* racesOnOneRevision(
  world: World,
  session: Session,
  subjectId: string,
  { consentId, noticeId }: { readonly consentId: string; readonly noticeId: string },
) {
  const { profileId } = world.customer;
  const give = change(world, session, { body: { noticeId, state: 'GIVEN' }, consentId, ifMatch: '"2"', profileId });
  const answers = yield* Effect.all([give, give], { concurrency: 2 });
  const statuses = answers.map(({ status }) => status).toSorted((left, right) => left - right);
  const log = statuses[0] === 200 && statuses[1] === 412 ? '' : yield* diagnostics(world);
  expect(statuses, log).toStrictEqual([200, 412]);
  const conflict = answers.find(({ status }) => status === 412);
  if (conflict !== undefined) {
    yield* expectProblem(world, conflict, 412, 'ACTION_REVISION_CONFLICT');
  }
  expect(yield* history(world, subjectId)).toStrictEqual([
    { decision: 'GRANTED' },
    { decision: 'WITHDRAWN' },
    { decision: 'GRANTED' },
  ]);
});

/**
 * Privacy cannot read the customer's current binding from Customer Context: the withdrawal answers `503` and appends
 * nothing, and the same request is committed once the read is back.
 */
const recoversFromABindingReadOutage = Effect.fn(function* recoversFromABindingReadOutage(
  world: World,
  session: Session,
  { consentId, subjectId }: { readonly consentId: string; readonly subjectId: string },
) {
  const withdraw = {
    body: { state: 'WITHDRAWN' },
    consentId,
    idempotencyKey: yield* uuid,
    ifMatch: '"3"',
    profileId: world.customer.profileId,
  };
  const before = yield* history(world, subjectId);
  yield* world.shellOutage.failing((pathname) => pathname.includes(`/module-api/${customerContext}/`));
  const refused = yield* change(world, session, withdraw);
  yield* world.shellOutage.restored;
  expect(refused.status, refused.text).toBe(503);
  expect(yield* history(world, subjectId)).toStrictEqual(before);
  const withdrawn = yield* change(world, session, withdraw);
  expect(yield* decoded(world, withdrawn, ChangedSchema)).toMatchObject({ consentId, state: 'WITHDRAWN' });
  expect(yield* history(world, subjectId)).toStrictEqual([...before, { decision: 'WITHDRAWN' }]);
});

/** A profile of the company the customer is not bound to is refused, before any Consent is looked at. */
const refusesAForeignProfile = Effect.fn(function* refusesAForeignProfile(
  world: World,
  session: Session,
  { consentId, subjectId }: { readonly consentId: string; readonly subjectId: string },
) {
  const before = yield* history(world, subjectId);
  for (const profileId of [world.otherProfile.profileId, yield* uuid]) {
    yield* expectProblem(world, yield* list(world, session, profileId), 403, 'PROFILE_ACCESS_DENIED');
    yield* expectProblem(
      world,
      yield* change(world, session, { body: { state: 'WITHDRAWN' }, consentId, ifMatch: '"3"', profileId }),
      403,
      'ACTION_PERMISSION_DENIED',
    );
  }
  expect(yield* history(world, subjectId)).toStrictEqual(before);
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'own Consent on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'lists, gives and withdraws only the signed-in customer’s own marketing Consent through the real owners',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontConsent() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const ledger = makeLedger();
              const composed = yield* makeWorld(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCompositionSnapshot,
                  makeExternalIdentityProviderDeployment,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                { privacy: true, routeDeadlineMillis: 60_000, unitEnvironment: rememberingEnvironment(ledger) },
              );
              const world = recordingWorld(composed, ledger);
              const staffPrincipalId = accessCase.ids.get('member')?.principalId ?? '';
              const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
              remember(ledger, 'staff key', secret);
              remember(ledger, 'revalidation key', world.revalidator.secret);
              yield* accessCase.assignRole({
                capabilityKeys: ['privacy.core.notice-version.create', 'privacy.core.processing-purpose.create'],
                legalEntityId: world.companyA,
                persona: 'member',
              });
              // What Customer Context's binding activation assigns: Privacy's own-Consent role and the binding read
              // Privacy then makes as the customer. This world binds its customer by the owner's routine instead.
              yield* grantPortalCapabilities(accessCase, {
                capabilityKeys: [
                  'commerce.customer-context.retail-consent-binding.read',
                  'privacy.core.consent.self-service',
                  'privacy.core.own-consent.read',
                ],
                companies: [world.companyA],
                principalId: world.customer.principalId,
                tenantId: world.tenantA,
              });
              const subjectId = yield* recordSubject(world, world.customer.partyId);
              yield* offerMarketing(world, secret, staffPrincipalId);
              const session = { bearer: yield* world.accessToken(world.storefront), cookie: yield* signIn(world) };
              remember(ledger, 'customer e-mail', world.customer.email);

              const decided = yield* givesAndWithdrawsOwnConsent(world, session, subjectId);
              yield* racesOnOneRevision(world, session, subjectId, decided);
              yield* refusesAForeignProfile(world, session, { consentId: decided.consentId, subjectId });
              yield* recoversFromABindingReadOutage(world, session, { consentId: decided.consentId, subjectId });

              const correlationId = yield* followedCorrelationId('consent');
              yield* expectStatus(
                world,
                yield* world.storefrontCall({
                  ...session,
                  correlationId,
                  path: consentsPath(world.customer.profileId),
                }),
                200,
              );
              const logs = yield* logsOf(world, shellLog);
              expectServedReads(logs, correlationId, [
                { readKey: 'commerce.storefront-registry.api.current-storefront-application', unit: registry },
                { readKey: 'privacy.core.api.own-consents', unit: privacy },
                { readKey: 'commerce.customer-context.api.retail-consent-binding', unit: customerContext },
              ]);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, privacy, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
