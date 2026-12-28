import { randomUUID } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { PORTAL_PASSWORD, PORTAL_TRUSTED_ORIGIN, ResourceIdSchema, sqlOf } from './commerce-storefront-customer.ts';
import { verificationLinkOf } from './commerce-storefront-enrollment-mail.ts';
import type { MailSink } from './commerce-storefront-enrollment-mail.ts';
import { signIn } from './commerce-storefront-world.ts';
import type { World } from './commerce-storefront-world.ts';

/*
 * A Retail customer made by the owners' own public enrollment (E29 #1906, #1998; lane w93): `POST /customer-enrollments`
 * of the Commerce Storefront API (D24) starts Customer Context's enrollment, the portal realm creates the account and
 * mails its verification link, the shopper follows the link, and the owner's continuation runs Party Registry's candidate
 * submission, Customer Context's own Retail profile and its binding of the profile to the Principal, from which Core
 * assigns the portal roles. Nothing of those is written by the test.
 *
 * SUBSTITUTED, by SQL (owner Core identity, #337 / enrollment gap below): the Principal and its Principal Auth Binding of
 * the new account. Core's identity API refuses the continuation's reservation: the Shell's admission asks the portal realm
 * about the reservation as a live session (`sessionRef` must be `better-auth-session:<namespace>:<id>`), while the
 * continuation presents the Attempt's derived reference (a UUID), and no session of the new account exists. Until Core and
 * Customer Context agree how a server-side enrollment is admitted, the one fact the test writes is that binding, for the
 * exact provider subject the realm created; the owner then finds it by its own read and continues.
 */

const AttemptIdSchema = Schema.String.pipe(Schema.brand('EnrollmentAttemptId'));
const EnrollmentSchema = Schema.Struct({ attemptId: AttemptIdSchema, state: Schema.String });
const SubjectRowSchema = Schema.Struct({ provider_subject_id: Schema.String });
const UuidSchema = Schema.TemplateLiteral([
  Schema.String,
  '-',
  Schema.String,
  '-',
  Schema.String,
  '-',
  Schema.String,
  '-',
  Schema.String,
]);
const IdentityRowSchema = Schema.Struct({
  auth_binding_id: UuidSchema,
  binding_id: ResourceIdSchema,
  principal_id: Schema.String,
  profile_id: ResourceIdSchema,
});

/** The transitions the Retail journey declares, each made by its owner, as `owner transition status`. */
export const RETAIL_ENROLLMENT_OPERATIONS = [
  'commerce.customer-context commerce.customer-context.bind-retail-portal-profile SUCCEEDED',
  'commerce.customer-context commerce.customer-context.ensure-retail-customer-profile SUCCEEDED',
  'commerce.portal-auth provider.account.create SUCCEEDED',
  'party.registry party.candidate.submit SUCCEEDED',
] as const;

export interface EnrolledCustomer {
  readonly attemptId: string;
  /** The Auth Binding the owner stored in the Retail binding, as its REVOKE and RECOVER routines compare it. */
  readonly authBindingId: ReturnType<typeof randomUUID>;
  readonly bindingId: typeof ResourceIdSchema.Type;
  /** What D24 answered to the storefront's reads and writes of the enrollment, as `METHOD path -> status`. */
  readonly calls: readonly string[];
  readonly email: string;
  /** The owner transitions of the Attempt, as `owner transition status`, sorted. */
  readonly operations: readonly string[];
  readonly password: string;
  /** The customer's own Core binding of the portal account (written by SQL, see the note above). */
  readonly portalAuthBindingId: ReturnType<typeof randomUUID>;
  readonly principalId: ReturnType<typeof randomUUID>;
  readonly profileId: typeof ResourceIdSchema.Type;
}

const completeEnrollment = Effect.fn('Enrollment.complete')(function* completeEnrollment(
  world: World,
  bearer: string,
  email: string,
  attemptId: typeof AttemptIdSchema.Type,
) {
  const calls: string[] = [];
  const path = `customer-enrollments/${attemptId}`;
  const anonymous = yield* world.storefrontCall({ bearer, origin: PORTAL_TRUSTED_ORIGIN, path });
  expect(anonymous.status).toBe(404);
  expect(JSON.parse(anonymous.text)).toMatchObject({ code: 'CUSTOMER_ENROLLMENT_NOT_FOUND' });
  calls.push(`GET customer-enrollments/{attemptId} -> ${String(anonymous.status)}`);

  // Detail is read-only. The account explicitly resumes once to acknowledge verification, then once to
  // continue the newly discoverable work if a worker hasn't claimed it. Polling never issues another change.
  const cookie = yield* signIn(world, email);
  let state = '';
  const resumed = new Set<string>();
  for (let tick = 0; tick < 90 && state !== 'COMPLETE'; tick += 1) {
    const read = yield* world.storefrontCall({ bearer, cookie, origin: PORTAL_TRUSTED_ORIGIN, path });
    expect(read.status).toBe(200);
    calls.push(`GET customer-enrollments/{attemptId} -> ${String(read.status)}`);
    const enrollment = Schema.decodeUnknownSync(EnrollmentSchema)(JSON.parse(read.text));
    expect(enrollment.attemptId).toBe(attemptId);
    ({ state } = enrollment);
    if ((state === 'VERIFICATION_REQUIRED' || state === 'IN_PROGRESS') && !resumed.has(state)) {
      const resume = yield* world.storefrontCall({
        bearer,
        body: {},
        cookie,
        idempotencyKey: `resume-${randomUUID()}`,
        origin: PORTAL_TRUSTED_ORIGIN,
        path: 'portal-account/enrollment/resumptions',
      });
      expect(resume.status).toBe(201);
      calls.push(`POST portal-account/enrollment/resumptions -> ${String(resume.status)}`);
      resumed.add(state);
    }
    if (state !== 'COMPLETE') {
      yield* Effect.sleep('1 second');
    }
  }
  expect(state).toBe('COMPLETE');

  return calls;
});

const startDiagnostic = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly diagnostic: string }>(
      `with actions as (
         select distinct on (action_key) tenant_id, action_invocation_id, correlation_id, action_key, status, started_at
           from core.action_invocations
          where tenant_id = $1 and (legal_entity_id = $2 or legal_entity_id is null)
            and action_key in ('commerce.customer-context.start-portal-enrollment',
                               'commerce.customer-context.claim-portal-enrollment-transition')
          order by action_key, started_at desc
       )
       select concat_ws(' ', i.action_key, i.status, a.outcome_stage, a.outcome_code,
                        d.reasons_json -> 0 ->> 'code', o.transition_key, o.status, o.failure_code) as diagnostic
         from actions i
         left join core.audit_events a using (tenant_id, action_invocation_id)
         left join core.access_decision_logs d on d.tenant_id = i.tenant_id and d.correlation_id = i.correlation_id
          and d.capability_key = case i.action_key
            when 'commerce.customer-context.start-portal-enrollment' then 'commerce.customer-context.portal-enrollment.start'
            else 'commerce.customer-context.portal-enrollment-transition.claim' end
         left join commerce_customer_context.portal_enrollment_attempts t
           on t.tenant_id = i.tenant_id and t.originator_action_invocation_id = i.action_invocation_id
         left join commerce_customer_context.portal_enrollment_owner_operations o
           on o.tenant_id = t.tenant_id and o.portal_enrollment_attempt_id = t.portal_enrollment_attempt_id
          and o.transition_key = 'provider.account.create'
        order by i.started_at, a.occurred_at`,
      [world.tenantA, world.companyA],
    )
    .pipe(
      Effect.match({
        onFailure: () => 'Enrollment diagnostics unavailable',
        onSuccess: (rows) => rows.map(({ diagnostic }) => diagnostic).join('; ') || 'No enrollment actions recorded',
      }),
    );

/** Enrolls one Retail customer of the world's seller through the public path and returns what the owners made. */
export const enrollRetailCustomer = Effect.fn('Enrollment.enrollRetailCustomer')(function* enrollRetailCustomer(
  world: World,
  mail: MailSink,
) {
  const bearer = yield* world.accessToken(world.storefront);
  const email = `enrolled-${randomUUID()}@example.test`;
  const started = yield* world.storefrontCall({
    bearer,
    body: { displayName: 'Enrolled Retail customer', email, password: PORTAL_PASSWORD },
    idempotencyKey: `enroll-${randomUUID()}`,
    origin: PORTAL_TRUSTED_ORIGIN,
    path: 'customer-enrollments',
  });
  const diagnostic = started.status === 201 ? undefined : yield* startDiagnostic(world);
  expect(started.status, diagnostic).toBe(201);
  const calls = [`POST customer-enrollments -> ${String(started.status)}`];
  const { attemptId } = Schema.decodeUnknownSync(EnrollmentSchema)(JSON.parse(started.text));

  // The shopper follows the link of the mail the realm sent.
  const sent = mail.mails().find((candidate) => candidate.to === email);
  const link = sent === undefined ? undefined : verificationLinkOf(sent);
  expect(link, 'the realm mailed no verification link').toBeDefined();
  // The trusted storefront exchanges the mailed credential through its B2C API, not the public DNS host.
  const url = link !== undefined && URL.canParse(link) ? new URL(link) : undefined;
  expect(url?.origin).toBe(PORTAL_TRUSTED_ORIGIN);
  expect(url?.pathname).toBe('/commerce-customer-context-api/api/portal-auth/verify-email');
  const token = url?.searchParams.get('token');
  if (token === null || token === undefined || token === '') {
    return yield* Effect.die('Missing enrollment verification credential');
  }
  const verified = yield* world.storefrontCall({
    bearer,
    body: { token },
    idempotencyKey: `verify-${randomUUID()}`,
    origin: PORTAL_TRUSTED_ORIGIN,
    path: 'email-verifications',
  });
  expect(verified.status).toBe(200);
  expect(JSON.parse(verified.text)).toMatchObject({ outcome: 'EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT' });

  // SUBSTITUTED: the Principal and its Auth Binding of the account the realm created (see the note above).
  const [subject] = yield* world.accessCase.admin
    .unsafe(
      `select provider_subject_id from commerce_customer_context.portal_enrollment_attempts
        where portal_enrollment_attempt_id = '${attemptId}'`,
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SubjectRowSchema))), Effect.orDie);
  const providerSubjectId = subject?.provider_subject_id ?? '';
  expect(providerSubjectId).not.toBe('');
  const principalId = randomUUID();
  const authBindingId = randomUUID();
  const sql = sqlOf(world.accessCase);
  yield* sql(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
     values ('${principalId}', '${world.tenantA}', 'human', 'Enrolled customer', 'active')`,
  );
  yield* sql(
    `insert into core.principal_auth_bindings
       (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type,
        provider_subject_id, status)
     values ('${authBindingId}', '${world.tenantA}', '${principalId}', 'ontos.commerce.portal.better-auth.v1',
             'better-auth', 'user', '${providerSubjectId}', 'active')`,
  );

  calls.push(...(yield* completeEnrollment(world, bearer, email, attemptId)));

  // Every transition of the journey was made by its owner: the realm's account, Party Registry's Party, Customer Context's
  // Retail profile and its binding.
  const operations = yield* world.accessCase.admin
    .unsafe<{ readonly owner: string; readonly status: string; readonly transition: string }>(
      `select owner_module_key as owner, status, transition_key as transition
         from commerce_customer_context.portal_enrollment_owner_operations
        where portal_enrollment_attempt_id = '${attemptId}'`,
    )
    .pipe(Effect.orDie);
  const made = operations.map(({ owner, status, transition }) => `${owner} ${transition} ${status}`).toSorted();
  expect(made).toStrictEqual([...RETAIL_ENROLLMENT_OPERATIONS]);

  const [facts] = yield* world.accessCase.admin
    .unsafe(
      `select b.retail_portal_profile_binding_id as binding_id, b.retail_customer_profile_id as profile_id,
              b.principal_id, b.auth_binding_id
         from commerce_customer_context.retail_portal_profile_bindings b
        where b.tenant_id = '${world.tenantA}' and b.principal_id = '${principalId}' and b.lifecycle = 'ACTIVE'`,
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(IdentityRowSchema))), Effect.orDie);
  if (facts === undefined) {
    return yield* Effect.die('The owner bound no Retail profile to the enrolled Principal');
  }
  expect(facts.principal_id).toBe(principalId);
  // The owner's binding row records the Auth Binding of the identity that ran the continuation (a service actor of the
  // seller), not the customer's own portal binding written above; the owner's REVOKE and RECOVER routines compare against
  // exactly the stored one. It must be an active Core binding of the Tenant and not the customer's.
  const [stored] = yield* world.accessCase.admin
    .unsafe<{ readonly principal_id: string; readonly status: string }>(
      `select principal_id, status from core.principal_auth_bindings
        where tenant_id = '${world.tenantA}' and principal_auth_binding_id = '${facts.auth_binding_id}'`,
    )
    .pipe(Effect.orDie);
  expect(stored?.status).toBe('active');
  expect(facts.auth_binding_id).not.toBe(authBindingId);
  return {
    attemptId,
    authBindingId: facts.auth_binding_id,
    bindingId: facts.binding_id,
    calls,
    email,
    operations: made,
    password: PORTAL_PASSWORD,
    portalAuthBindingId: authBindingId,
    principalId,
    profileId: facts.profile_id,
  } satisfies EnrolledCustomer;
});
