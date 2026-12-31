import { Effect, Layer, Option, Redacted } from 'effect';
import { Digest } from 'effect/crypto';
import { EmailDeliveryService } from '@app/email-delivery/server';
import { emailEnvironment, emailTransport } from '../transport.ts';
import { recipientDelivery } from '../transport-runtime.ts';
import type { DeliveryRoute, EmailEnvironment, EmailTransportRuntime } from '../transport-runtime.ts';
import type { DeliveryOutcome, EmailDeliverySource, PlannedEmail } from './contract.ts';
import { AKROS_LEGAL_ENTITY_ID } from './contract.ts';
import {
  claim,
  finish,
  holdInquiryWithoutInbox,
  readEnabledSince,
  recoverInterrupted,
  skipIneligibleRentReminder,
} from './ledger.ts';
import type { DeliveryIdentity } from './ledger.ts';
import {
  deliveryOutcomeOf,
  planAgendaEmails,
  planAkrosOrderEmails,
  planRentReminderEmail,
  planStorefrontInquiryEmail,
  planStorefrontWithdrawalEmail,
} from './plan.ts';
import { orderEmailLanguage } from './order-email-copy.ts';
import { inDeliveryScope } from './scope.ts';
import type { DeliveryScope } from './scope.ts';
import { agendaSenderFor, senderFor } from './senders.ts';
import { planB2bRejectionEmail, readB2bRejectedRequests } from './b2b-requests.ts';
import { planPersonInvitationEmail, readPersonInvitations } from './person-invitation.ts';
import type { PendingDelivery, StorefrontCompany } from './sources.ts';
import {
  activateStorefrontOrders,
  orderEmailEnabled,
  parseDeliveryId,
  readAgendaRecipients,
  readAkrosOrders,
  readMarketPrimaryLocale,
  readPendingDeliveries,
  readRentReminders,
  readStorefrontInquiryTasks,
  readStorefrontWithdrawals,
} from './sources.ts';

type OutgoingEmail = PlannedEmail & { readonly from: string };
export const DISPATCH_BATCH_SIZE = 10;

/**
 * The provider-facing never-twice identity (Resend `Idempotency-Key`, SMTP `Message-ID` seed): a SHA-256 of the whole
 * ledger identity, company included, so one person's same-keyed e-mails from two companies are never merged or dropped
 * as duplicates downstream, and the key stays 82 characters for a dedupe key of any length. Tenant and legal entity are
 * UUIDs, so the `/`-joined input is unambiguous.
 */
export const deliveryIdempotencyKey = Effect.fn('EmailDispatch.deliveryIdempotencyKey')(function* idempotencyKey(
  planned: DeliveryIdentity,
) {
  const digest = yield* Digest.Digest;
  const identity = `${planned.tenantId}/${planned.legalEntityId}/${planned.dedupeKey}`;
  const fingerprint = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(identity));
  return `ontos-delivery-v1:${fingerprint}`;
});

/** The mail program depends on one service; a caller supplies exactly one implementation per submission. */
const sendPlannedEmail = Effect.fn('EmailDispatch.sendPlannedEmail')(function* sendPlannedEmailEffect(
  planned: OutgoingEmail,
) {
  const service = yield* EmailDeliveryService;
  const email = {
    html: Redacted.make(planned.html),
    idempotencyKey: yield* deliveryIdempotencyKey(planned),
    subject: planned.subject,
    text: Redacted.make(planned.text),
    to: planned.recipient,
  };
  return yield* service.send(planned.bcc === undefined ? email : { ...email, bcc: planned.bcc });
});

/** Only customer messages for the storefront resolved from the database, never staff mail or another shop. */
export const deliveryRoute = (
  storefront: DeliveryScope | undefined,
  email: DeliveryScope & { readonly source: EmailDeliverySource },
): DeliveryRoute =>
  storefront?.tenantId === email.tenantId &&
  storefront.legalEntityId === email.legalEntityId &&
  (email.source === 'akros-order' || email.source === 'storefront-withdrawal' || email.source === 'b2b-request')
    ? 'storefront'
    : 'platform';

/** A test recipient without a sink or an invalid address settles as SKIPPED before building any provider. */
export const submitEmail = Effect.fn('EmailDispatch.submitEmail')(function* submitPlannedEmail(
  planned: OutgoingEmail,
  transport: EmailTransportRuntime,
  storefront?: DeliveryScope,
) {
  const delivery = recipientDelivery(transport, planned.from, planned.recipient, deliveryRoute(storefront, planned));
  if (Option.isNone(delivery)) {
    const skipped: DeliveryOutcome = { errorTag: 'undeliverable_recipient', status: 'SKIPPED' };
    return skipped;
  }
  const context = yield* Layer.build(delivery.value);
  return yield* sendPlannedEmail(planned).pipe(
    Effect.provideContext(context),
    Effect.match({
      onFailure: deliveryOutcomeOf,
      onSuccess: (receipt): DeliveryOutcome => ({ messageId: receipt.id, status: 'SENT' }),
    }),
  );
}, Effect.scoped);

/** Work of one tenant + legal entity this tick: due delivery ids grouped by source subject. */
export interface ScopeWork {
  readonly keys: ReadonlySet<string>;
  readonly scope: DeliveryScope;
  readonly subjects: Readonly<Record<EmailDeliverySource, readonly string[]>>;
}

/**
 * Round-robin over sources (an order backlog cannot starve reminders or personal notifications), at most `limit`
 * deliveries, grouped by scope. An interrupted SENDING row arrives under its own key: its scope's transaction settles
 * it as UNKNOWN before planning, and the claim then refuses it.
 */
export const scheduleScopes = (pending: readonly PendingDelivery[], limit: number): readonly ScopeWork[] => {
  const lanes = new Map<EmailDeliverySource, { readonly item: PendingDelivery; readonly subjectId: string }[]>();
  for (const item of pending) {
    const parsed = parseDeliveryId(item.deliveryId);
    if (parsed === null) {
      continue;
    }
    lanes.set(parsed.source, [...(lanes.get(parsed.source) ?? []), { item, subjectId: parsed.subjectId }]);
  }
  const scopes = new Map<
    string,
    { keys: Set<string>; scope: DeliveryScope; subjects: Record<EmailDeliverySource, string[]> }
  >();
  let taken = 0;
  const rounds = Math.max(0, ...[...lanes.values()].map((lane) => lane.length));
  for (let index = 0; index < rounds; index += 1) {
    const round = [...lanes.entries()].flatMap(([source, lane]) => {
      const entry = lane[index];
      return entry === undefined ? [] : [{ ...entry, source }];
    });
    for (const { item, source, subjectId } of round) {
      if (taken >= limit) {
        return [...scopes.values()];
      }
      const id = `${item.tenantId}/${item.legalEntityId}`;
      const work = scopes.get(id) ?? {
        keys: new Set<string>(),
        scope: { legalEntityId: item.legalEntityId, tenantId: item.tenantId },
        subjects: {
          'akros-order': [],
          'b2b-request': [],
          'facility-agenda': [],
          'person-invitation': [],
          'rent-reminder': [],
          'storefront-inquiry': [],
          'storefront-withdrawal': [],
        },
      };
      scopes.set(id, work);
      if (work.keys.has(item.deliveryId)) {
        continue;
      }
      work.keys.add(item.deliveryId);
      taken += 1;
      if (!work.subjects[source].includes(subjectId)) {
        work.subjects[source].push(subjectId);
      }
    }
  }
  return [...scopes.values()];
};

/** The storefront companies served this tick, each with the instant its order e-mails started. */
interface ServedStorefronts {
  /** The AKROS storefront's company (ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID) when its order e-mails are enabled. */
  readonly akros: StorefrontCompany | undefined;
  /** The demo company's pseudonymous e-shop (ŠroubShop). */
  readonly shop: StorefrontCompany | undefined;
}

/** Plans exactly the due e-mails of one scope. Must run inside inDeliveryScope(work.scope). */
const planScope = Effect.fn('EmailDispatch.planScope')(function* planScopeEmails(
  work: ScopeWork,
  enabledSince: string,
  storefronts: ServedStorefronts,
  transport: EmailTransportRuntime,
  environment: EmailEnvironment,
) {
  const { scope } = work;
  const appUrl = environment.ONTOS_PUBLIC_URL ?? 'http://localhost:3020';
  const served = (company: StorefrontCompany | undefined) =>
    company?.tenantId === scope.tenantId && company.legalEntityId === scope.legalEntityId ? company : undefined;
  const akros = served(storefronts.akros);
  const storefront = akros ?? served(storefronts.shop);
  const storefrontName = akros === undefined ? 'ŠroubShop' : 'AKROS';
  const storefrontUrl =
    akros === undefined
      ? (environment.AKROS_STOREFRONT_PUBLIC_URL ?? 'http://localhost:3070')
      : environment.AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL;
  // Only a served company's orders, each only from the instant that company's order e-mails started.
  const orderPlan =
    storefront === undefined || storefrontUrl === undefined
      ? undefined
      : { enabledSince: storefront.enabledSince, storefrontUrl };
  const orders =
    orderPlan === undefined
      ? []
      : (yield* readAkrosOrders(scope, work.subjects['akros-order'])).map((row) => ({ ...row, ...orderPlan }));
  const orderEmails = yield* Effect.forEach(
    orders,
    Effect.fn('EmailDispatch.planOrder')(function* planOrder({ order, ...plan }) {
      // Every e-mail of an order is in its Market's language; an order without a Market was placed in Czech.
      const language = orderEmailLanguage(
        order.market === undefined ? null : yield* readMarketPrimaryLocale(scope, order.market),
      );
      const from = yield* senderFor(scope, storefrontName, environment, transport.kind);
      return planAkrosOrderEmails(order, {
        ...plan,
        language,
        legalEntityId: scope.legalEntityId,
        storefrontName,
        tenantId: scope.tenantId,
      }).map((email) => ({ ...email, from }));
    }),
    { concurrency: 1 },
  );
  const reminders = yield* readRentReminders(scope, work.subjects['rent-reminder']);
  let skipped = 0;
  const reminderEmails = yield* Effect.forEach(
    reminders,
    Effect.fn('EmailDispatch.planReminder')(function* planReminder(reminder) {
      if (!work.keys.has(`rent-reminder:${reminder.reminder.id}`)) {
        return [];
      }
      if (reminder.invoiceDirection !== 'OUTGOING') {
        if (yield* skipIneligibleRentReminder(reminder)) {
          skipped += 1;
        }
        return [];
      }
      const email = planRentReminderEmail(reminder, enabledSince);
      if (email === null) {
        return [];
      }
      const from = yield* senderFor(email, reminder.legalName, environment, transport.kind);
      return [{ ...email, from }];
    }),
    { concurrency: 1 },
  );
  const people = yield* readAgendaRecipients(scope, work.subjects['facility-agenda']);
  const agendaEmails = yield* Effect.forEach(
    people,
    (person) =>
      agendaSenderFor(person, environment, transport.kind).pipe(
        Effect.map((from) => planAgendaEmails(person, { appUrl, enabledSince }).map((email) => ({ ...email, from }))),
      ),
    { concurrency: 1 },
  );
  const tasks = yield* readStorefrontInquiryTasks(scope, work.subjects['storefront-inquiry']);
  let held = 0;
  const inquiryEmails = yield* Effect.forEach(
    tasks,
    Effect.fn('EmailDispatch.planInquiry')(function* planInquiry(task) {
      const plan = planStorefrontInquiryEmail(task, {
        ...scope,
        appUrl,
        enabledSince,
        recipient: environment.AKROS_INQUIRY_EMAIL_TO ?? '',
      });
      if (plan === null || !work.keys.has(plan.email.dedupeKey)) {
        return [];
      }
      if (plan.kind === 'INBOX_MISSING') {
        if (yield* holdInquiryWithoutInbox(plan.email)) {
          held += 1;
        }
        return [];
      }
      const from = yield* senderFor(scope, storefrontName, environment, transport.kind);
      return [{ ...plan.email, from }];
    }),
    { concurrency: 1 },
  );
  const withdrawals = yield* readStorefrontWithdrawals(scope, work.subjects['storefront-withdrawal']);
  const withdrawalEmails = yield* Effect.forEach(
    withdrawals,
    Effect.fn('EmailDispatch.planWithdrawal')(function* planWithdrawal(withdrawal) {
      const planned = planStorefrontWithdrawalEmail(withdrawal, {
        copyTo: environment.AKROS_WITHDRAWAL_COPY_TO,
        legalEntityId: scope.legalEntityId,
        tenantId: scope.tenantId,
      });
      if (planned === null || !work.keys.has(planned.dedupeKey)) {
        return [];
      }
      const from = yield* senderFor(scope, storefrontName, environment, transport.kind);
      return [{ ...planned, from }];
    }),
    { concurrency: 1 },
  );
  const invitations = yield* readPersonInvitations(scope, work.subjects['person-invitation']);
  const invitationEmails = yield* Effect.forEach(
    invitations,
    (invitation) =>
      agendaSenderFor(invitation, environment, transport.kind).pipe(
        Effect.map((from) => ({ ...planPersonInvitationEmail(invitation, appUrl), from })),
      ),
    { concurrency: 1 },
  );
  const b2bRequests = yield* readB2bRejectedRequests(scope, work.subjects['b2b-request']);
  const b2bEmails = yield* Effect.forEach(
    b2bRequests,
    Effect.fn('EmailDispatch.planB2bRejection')(function* planB2bRejection(request) {
      const planned = planB2bRejectionEmail(request, { ...scope, storefrontName });
      if (planned === null || !work.keys.has(planned.dedupeKey)) {
        return [];
      }
      const from = yield* senderFor(scope, storefrontName, environment, transport.kind);
      return [{ ...planned, from }];
    }),
    { concurrency: 1 },
  );
  const emails = [
    ...orderEmails.flat(),
    ...reminderEmails.flat(),
    ...agendaEmails.flat(),
    ...inquiryEmails.flat(),
    ...withdrawalEmails.flat(),
    ...invitationEmails,
    ...b2bEmails.flat(),
  ].filter((email) => work.keys.has(email.dedupeKey));
  return { emails, held, skipped };
});

export interface DispatchResult {
  readonly configured: boolean;
  readonly processed: number;
  readonly skipped: number;
}

/**
 * Same dispatcher in Node and workerd, as the runtime role under RLS. One cross-tenant read lists due delivery ids;
 * each scope then reads, claims (committed before its send, so a dead send is never repeated), sends and settles in
 * transactions bound to its tenant + legal entity. No runtime DDL, no retained DB sockets, no provider fallback.
 */
interface DispatchCounts {
  readonly processed: number;
  readonly skipped: number;
}
const sumCounts = (counts: readonly DispatchCounts[]): DispatchCounts => {
  let processed = 0;
  let skipped = 0;
  for (const count of counts) {
    processed += count.processed;
    skipped += count.skipped;
  }
  return { processed, skipped };
};

// Settle disabled messages in the claim transaction so they neither block the next page nor replay on enable.
const claimForDelivery = Effect.fn('EmailDispatch.claimForDelivery')(function* claimForDelivery(email: OutgoingEmail) {
  if (!(yield* claim(email))) {
    return 'unclaimed' as const;
  }
  if (email.source === 'akros-order' && !(yield* orderEmailEnabled(email, email.subjectId, email.event))) {
    yield* finish(email, { errorTag: 'disabled_by_storefront', status: 'SKIPPED' });
    return 'disabled' as const;
  }
  return 'ready' as const;
});

const dispatchClaimedEmail = Effect.fn('EmailDispatch.dispatchClaimedEmail')(function* sendClaimedEmail(
  scope: DeliveryScope,
  email: OutgoingEmail,
  transport: EmailTransportRuntime,
  storefront: DeliveryScope | undefined,
) {
  // Each claim commits before submission. An interrupted attempt leaves at most one ambiguous SENDING row.
  const decision = yield* inDeliveryScope(scope, claimForDelivery(email));
  if (decision === 'disabled') {
    return { processed: 1, skipped: 1 };
  }
  if (decision === 'unclaimed') {
    return { processed: 0, skipped: 0 };
  }
  const outcome = yield* submitEmail(email, transport, storefront);
  yield* inDeliveryScope(scope, finish(email, outcome));
  return { processed: 1, skipped: outcome.status === 'SKIPPED' ? 1 : 0 };
});

const dispatchScope = Effect.fn('EmailDispatch.dispatchScope')(function* processScope(
  work: ScopeWork,
  enabledSince: string,
  storefronts: ServedStorefronts,
  transport: EmailTransportRuntime,
  environment: EmailEnvironment,
) {
  const planned = yield* inDeliveryScope(
    work.scope,
    recoverInterrupted.pipe(Effect.andThen(planScope(work, enabledSince, storefronts, transport, environment))),
  );
  const counts = yield* Effect.forEach(
    planned.emails,
    (email) => dispatchClaimedEmail(work.scope, email, transport, storefronts.akros),
    {
      concurrency: 1,
    },
  );
  return sumCounts([{ processed: planned.skipped + planned.held, skipped: planned.skipped }, ...counts]);
});

export const dispatchEmailBatchWith = Effect.fn('EmailDispatch.dispatchEmailBatchWith')(function* dispatchBatch(
  transport: EmailTransportRuntime,
  environment: EmailEnvironment,
): Effect.fn.Return<
  DispatchResult,
  Effect.Error<ReturnType<typeof dispatchScope>>,
  Effect.Services<ReturnType<typeof dispatchScope>>
> {
  if (!transport.provider.configured) {
    return { configured: false, processed: 0, skipped: 0 };
  }
  const enabledSince = yield* readEnabledSince;
  // ŠroubShop has sent order e-mails since the ledger began. The AKROS storefront's company starts when it is first
  // served here (its storefront URL and company both configured), so no order it took before is ever e-mailed.
  const [shop] = yield* activateStorefrontOrders(AKROS_LEGAL_ENTITY_ID, enabledSince);
  const akrosCompany = environment.ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID;
  const [akros] =
    akrosCompany === undefined ||
    akrosCompany === AKROS_LEGAL_ENTITY_ID ||
    environment.AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL === undefined
      ? []
      : yield* activateStorefrontOrders(akrosCompany, null);
  const storefronts: ServedStorefronts = { akros, shop };
  const work = scheduleScopes(yield* readPendingDeliveries(storefronts.akros), DISPATCH_BATCH_SIZE);
  const counts = yield* Effect.forEach(
    work,
    (item) => dispatchScope(item, enabledSince, storefronts, transport, environment),
    { concurrency: 1 },
  );
  return { configured: true, ...sumCounts(counts) };
});

export const dispatchEmailBatch = Effect.gen(function* dispatchConfiguredEmailBatch() {
  const environment = yield* emailEnvironment;
  const transport = yield* emailTransport;
  return yield* dispatchEmailBatchWith(transport, environment);
});
