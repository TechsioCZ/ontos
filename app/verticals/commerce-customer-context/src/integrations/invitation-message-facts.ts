import { requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { ContactPointOriginalEmailRequestSchema } from '@app/party-registry/apis/contact-point-original-email';
import type {
  ContactPointOriginalEmailRequest,
  ContactPointOriginalEmailResponse,
} from '@app/party-registry/apis/contact-point-original-email';
import { executeContactPointOriginalEmailWithAuthorization } from '@app/party-registry/apis/contact-point-original-email/client';
import { ContactPointCounterpartyLinkRequestSchema } from '@app/party-registry/apis/contact-point-counterparty-link';
import type {
  ContactPointCounterpartyLinkRequest,
  ContactPointCounterpartyLinkResponse,
} from '@app/party-registry/apis/contact-point-counterparty-link';
import { executeContactPointCounterpartyLinkWithAuthorization } from '@app/party-registry/apis/contact-point-counterparty-link/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { invitationContactPointOf } from '../../shared/domain/invitation-contact-reference.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import type {
  CounterpartyInvitationMessageFactsService,
  InvitationOwnerScope,
} from '../../shared/domain/invitation-release-owner-ports.ts';
import {
  INVITATION_CONTACT_TIE_REQUIREMENTS,
  INVITATION_ORIGINAL_ADDRESS_REQUIREMENTS,
} from '../portal-auth/communications/requirement-keys.ts';
import { UNRESOLVED_REFERENCE } from './invitation-proof-sealer.ts';

/**
 * The three facts of a released invitation message this module does not hold (#1405, #1663):
 *
 * - the ORIGINAL address, from Party Registry's protected Read of the exact Contact Point revision the invitation's
 *   `deliveryReference` names (`<contact point id>:<revision>`), for `VERIFIED_CONTACT_POINT` only;
 * - the inviting company's display name, configured per company. There is no default and no fallback to a legal name or
 *   a Party display name;
 * - the claim link, from an https template configured per company and Storefront. The claim page it points to does not
 *   exist yet.
 *
 * Anything absent, unresolved, ambiguous or unusable is not supplied. A binding that names no Contact Point revision, and
 * a revision Party Registry says is not Current, have no address for good. No value is logged or kept in an error.
 *
 * A contact is also asked about as the Counterparty's: an invitation is admitted because its contact belongs to the
 * Counterparty's company (Create and Resend), and every assessment and release asks Party Registry again, so it ends with
 * the tie. It is not recorded which rule admitted the invitation: a proof is releasable only while its inviter still holds
 * `counterparty.access.manage`, and the holder of that is held to the tie, so every releasable invitation is asked.
 */

/** `[{ tenantId, legalEntityId, displayName }]`, one entry per company. */
export const INVITATION_COMPANY_NAMES_VARIABLE = 'ONTOS_COMMERCE_INVITATION_COMPANY_NAMES';
/**
 * `[{ tenantId, legalEntityId, storefrontId?, template }]`, one entry per company and Storefront; the entry without a
 * Storefront serves Counterparty-wide invitations only. `{proof}` stands exactly once in the template, in its fragment,
 * so no server ever receives it in a request line. `{invitationId}` and `{proofReference}` also stand exactly once each:
 * a signed-in customer accepts with all three (`PUT /storefront/v1/invitations/{invitationId}/acceptance`).
 */
export const INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE = 'ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES';

const notSupplied = () =>
  new CounterpartyAccessUnavailable({
    code: 'counterparty_access_unavailable',
    reason: 'A fact of the invitation message is not supplied',
  });

/** Only the failure's own kind is kept: it can repeat an address, a link or a configured value. */
const unavailable = (cause: unknown) => withSafeCause(notSupplied(), cause);

/** A deployment reference nothing resolved is not configuration. */
const configured = (value: string) => value.length > 0 && !UNRESOLVED_REFERENCE.test(value);

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
const identifier = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed());
const companyId = identifier.pipe(Schema.brand('InvitationSettingsLegalEntityId'));
const storefrontKey = identifier.pipe(Schema.brand('InvitationSettingsStorefrontId'));

/** The entries of one variable, each read on its own, so one malformed entry never disables another company. */
const entriesOf = <Entry>(variable: string, decodeEntry: (entry: Schema.Json) => Option.Option<Entry>) =>
  Config.String(variable).pipe(
    Effect.option,
    Effect.map((value) =>
      value.pipe(
        Option.map((raw) => raw.trim()),
        Option.filter(configured),
        Option.flatMap(decodeDocument),
        Option.getOrElse((): readonly Schema.Json[] => []),
        (entries) => entries.flatMap((entry) => Option.toArray(decodeEntry(entry))),
      ),
    ),
  );

/** The one entry of an exact company (and Storefront); several are ambiguous and none of them is used. */
const only = <Entry>(entries: readonly Entry[]) =>
  entries.length === 1 ? Option.fromNullishOr(entries[0]) : Option.none<Entry>();

const decodeCompanyName = Schema.decodeUnknownOption(
  Schema.Struct({ displayName: identifier, legalEntityId: companyId, tenantId: TenantIdSchema }),
  { onExcessProperty: 'error' },
);
const decodeTemplate = Schema.decodeUnknownOption(
  Schema.Struct({
    legalEntityId: companyId,
    storefrontId: Schema.optionalKey(storefrontKey),
    template: identifier,
    tenantId: TenantIdSchema,
  }),
  { onExcessProperty: 'error' },
);

const PLACEHOLDER = /\{[^{}]*\}/gu;
const PLACEHOLDERS: ReadonlySet<string> = new Set(['{proof}', '{invitationId}', '{proofReference}']);

/** The template's https shape with `{proof}` once and only in the fragment; none otherwise. */
const usableTemplate = (template: string): boolean => {
  const placeholders = template.match(PLACEHOLDER) ?? [];
  const fragmentStart = template.indexOf('#');
  const proofStart = template.indexOf('{proof}');
  const filled = template.replaceAll(PLACEHOLDER, 'x');
  const url = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.URLFromString)(filled));
  return (
    configured(template) &&
    url !== undefined &&
    url.protocol === 'https:' &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    !/\s|[{}]/u.test(filled) &&
    placeholders.every((placeholder) => PLACEHOLDERS.has(placeholder)) &&
    [...PLACEHOLDERS].every(
      (required) => placeholders.filter((placeholder) => placeholder === required).length === 1,
    ) &&
    fragmentStart !== -1 &&
    proofStart > fragmentStart &&
    // no placeholder may form the origin
    template.toLowerCase().startsWith(`https://${url.host}`)
  );
};

const approvedCompanyName: CounterpartyInvitationMessageFactsService['approvedCompanyName'] = (scope) =>
  entriesOf(INVITATION_COMPANY_NAMES_VARIABLE, decodeCompanyName).pipe(
    Effect.map((entries) =>
      only(
        entries.filter((entry) => entry.tenantId === scope.tenantId && entry.legalEntityId === scope.legalEntityId),
      ).pipe(
        Option.map(({ displayName }) => displayName),
        Option.filter(configured),
      ),
    ),
  );

/** The one usable template of exactly this company and Storefront, if there is one. */
const templateFor = (scope: InvitationOwnerScope) =>
  entriesOf(INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE, decodeTemplate).pipe(
    Effect.map((entries) =>
      only(
        entries.filter(
          (entry) =>
            entry.tenantId === scope.tenantId &&
            entry.legalEntityId === scope.legalEntityId &&
            (entry.storefrontId ?? null) === scope.storefrontResourceId,
        ),
      ).pipe(
        Option.map(({ template }) => template),
        Option.filter(usableTemplate),
      ),
    ),
  );

const claimLinkConfigured: CounterpartyInvitationMessageFactsService['claimLinkConfigured'] = (scope) =>
  templateFor(scope).pipe(Effect.map(Option.isSome));

const claimLink: CounterpartyInvitationMessageFactsService['claimLink'] = (claim) =>
  templateFor(claim).pipe(
    Effect.flatMap((template) => Effect.fromOption(template).pipe(Effect.mapError(unavailable))),
    Effect.map((template) =>
      Redacted.make(
        template
          .replaceAll('{invitationId}', encodeURIComponent(claim.invitationId))
          .replaceAll('{proofReference}', encodeURIComponent(claim.proofReference))
          // last, and by a function, so no character of the secret is read as a replacement pattern or a placeholder
          .replace('{proof}', () => claim.proof.pipe(Redacted.value, encodeURIComponent)),
      ),
    ),
  );

/** How one Contact Point question reaches Party Registry's public Read, for one asking Read of this module. */
export type InvitationOriginalAddressTransport = (
  request: ContactPointOriginalEmailRequest,
  operation: OperationalScope,
) => Effect.Effect<ContactPointOriginalEmailResponse, CounterpartyAccessUnavailable>;

/** A composition's own transport (a native test seam); production calls the owner under the Read's own authority. */
export const InvitationOriginalAddressTransportOverride = Context.Reference<
  Option.Option<InvitationOriginalAddressTransport>
>('@app/commerce-customer-context/integrations/invitation-message-facts/InvitationOriginalAddressTransportOverride', {
  defaultValue: () => Option.none(),
});

const requirementOf = (operation: OperationalScope) => {
  const entrypointKey = readVerifiedGatewayWorkload(operation)?.entrypointKey;
  return Option.fromNullishOr(
    Object.entries(INVITATION_ORIGINAL_ADDRESS_REQUIREMENTS).find(([key]) => key === entrypointKey)?.[1],
  );
};

const askPartyRegistry = (crypto: SecureRandom.SecureRandom['Service']): InvitationOriginalAddressTransport =>
  Effect.fn('CounterpartyInvitationMessageFacts.askPartyRegistry')(function* ask(request, operation) {
    const requirement = yield* Effect.fromOption(requirementOf(operation)).pipe(Effect.mapError(unavailable));
    yield* requireModuleOperation(requirement.key).pipe(Effect.mapError(unavailable));
    const issued = yield* acquireDelegatedGatewayContext(
      {
        audience: 'party-registry',
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation: operation.correlationId,
        subject: {
          _tag: 'RegisteredAssertion',
          declarationKey: 'party.registry.contact-point-original-email.read',
          operationRequirementKey: requirement.key,
          scope: operation,
        },
      },
      crypto,
    ).pipe(Effect.mapError(unavailable));
    return yield* executeContactPointOriginalEmailWithAuthorization(
      request,
      issued.authorization,
      operation.correlationId,
      { baseUrl: new URL(issued.apiBaseUrl), compositionRevision: issued.compositionRevision },
      // a failed answer can repeat what it carried, so only its kind is kept
    ).pipe(Effect.mapError(unavailable));
  });

/** How one tie question reaches Party Registry's Read, for one asking Read of this module. */
export type InvitationContactTieTransport = (
  request: ContactPointCounterpartyLinkRequest,
  operation: OperationalScope,
) => Effect.Effect<ContactPointCounterpartyLinkResponse, CounterpartyAccessUnavailable>;

/** A composition's own transport (a native test seam); production calls the owner under the Read's own authority. */
export const InvitationContactTieTransportOverride = Context.Reference<Option.Option<InvitationContactTieTransport>>(
  '@app/commerce-customer-context/integrations/invitation-message-facts/InvitationContactTieTransportOverride',
  { defaultValue: () => Option.none() },
);

const tieRequirementOf = (operation: OperationalScope) => {
  const entrypointKey = readVerifiedGatewayWorkload(operation)?.entrypointKey;
  return Option.fromNullishOr(
    Object.entries(INVITATION_CONTACT_TIE_REQUIREMENTS).find(([key]) => key === entrypointKey)?.[1],
  );
};

type IssuedTieAuthority = Effect.Success<ReturnType<typeof acquireDelegatedGatewayContext>>;

/**
 * Party Registry's tie Read under an authority already issued for it. Every failed answer, Party Registry's own refusal of
 * the asking Read (403) included, proves nothing about the tie: it is unavailable and asked again, never "not tied". A
 * failed answer can repeat what it carried, so only its kind is kept.
 */
export const readContactTieUnder = (
  authority: Pick<IssuedTieAuthority, 'apiBaseUrl' | 'authorization' | 'compositionRevision'>,
  request: ContactPointCounterpartyLinkRequest,
  operation: OperationalScope,
): Effect.Effect<ContactPointCounterpartyLinkResponse, CounterpartyAccessUnavailable> =>
  executeContactPointCounterpartyLinkWithAuthorization(request, authority.authorization, operation.correlationId, {
    baseUrl: new URL(authority.apiBaseUrl),
    compositionRevision: authority.compositionRevision,
  }).pipe(Effect.mapError(unavailable));

const askPartyRegistryForTie = (crypto: SecureRandom.SecureRandom['Service']): InvitationContactTieTransport =>
  Effect.fn('CounterpartyInvitationMessageFacts.askPartyRegistryForTie')(function* ask(request, operation) {
    const requirement = yield* Effect.fromOption(tieRequirementOf(operation)).pipe(Effect.mapError(unavailable));
    yield* requireModuleOperation(requirement.key).pipe(Effect.mapError(unavailable));
    const issued = yield* acquireDelegatedGatewayContext(
      {
        audience: 'party-registry',
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation: operation.correlationId,
        subject: {
          _tag: 'RegisteredAssertion',
          declarationKey: 'party.registry.contact-point-counterparty-link.read',
          operationRequirementKey: requirement.key,
          scope: operation,
        },
      },
      crypto,
    ).pipe(Effect.mapError(unavailable));
    return yield* readContactTieUnder(issued, request, operation);
  });

const PARTY_REF = { moduleId: 'party.registry' } as const;
const decodeTieRequest = Schema.decodeUnknownOption(ContactPointCounterpartyLinkRequestSchema);

const contactTiedOver = (
  production: InvitationContactTieTransport,
): CounterpartyInvitationMessageFactsService['contactTied'] =>
  Effect.fn('CounterpartyInvitationMessageFacts.contactTied')(function* contactTied(binding) {
    const named = invitationContactPointOf(binding);
    const request = named.pipe(
      Option.flatMap(({ contactPointId }) =>
        decodeTieRequest({
          contactPointRef: {
            ...PARTY_REF,
            resourceId: contactPointId,
            resourceType: 'party.registry.party-contact-point',
            tenantId: binding.tenantId,
          },
          counterpartyRef: {
            ...PARTY_REF,
            resourceId: binding.counterpartyResourceId,
            resourceType: 'party.registry.counterparty',
            tenantId: binding.tenantId,
          },
        }),
      ),
    );
    // a binding or Counterparty that names nothing Party Registry could tie is tied to nothing, and no owner is asked
    if (Option.isNone(named) || Option.isNone(request)) {
      return false;
    }
    const transport = Option.getOrElse(yield* InvitationContactTieTransportOverride, () => production);
    const answer = yield* transport(request.value, binding.operation);
    return answer.outcome === 'TIED' && answer.revision === named.value.revision;
  });

const decodeAddressRequest = Schema.decodeUnknownEffect(ContactPointOriginalEmailRequestSchema);

const originalAddressOver = (
  production: InvitationOriginalAddressTransport,
): CounterpartyInvitationMessageFactsService['originalAddress'] =>
  Effect.fn('CounterpartyInvitationMessageFacts.originalAddress')(function* originalAddress(binding) {
    // a binding that names no Contact Point revision names no address, now or later, and no owner is asked about it
    const named = invitationContactPointOf(binding);
    if (Option.isNone(named)) {
      return Option.none();
    }
    const request = yield* decodeAddressRequest({
      contactPointRef: {
        moduleId: 'party.registry',
        resourceId: named.value.contactPointId,
        resourceType: 'party.registry.party-contact-point',
        tenantId: binding.tenantId,
      },
      revision: named.value.revision,
    }).pipe(Effect.mapError(unavailable));
    const transport = Option.getOrElse(yield* InvitationOriginalAddressTransportOverride, () => production);
    const answer = yield* transport(request, binding.operation);
    // Party's own answer that the revision is not Current: the original address is not to be had, and no other stands in
    if (answer.kind !== 'CURRENT') {
      return Option.none();
    }
    // an answer about another revision or Contact Point proves nothing
    if (
      answer.revision !== request.revision ||
      answer.contactPointRef.resourceId !== request.contactPointRef.resourceId ||
      answer.contactPointRef.tenantId !== binding.tenantId
    ) {
      return yield* notSupplied();
    }
    return Option.some(answer.email);
  });

/** The deployment's suppliers; each fact is read when it is asked, and an unsupplied one releases nothing. */
export const counterpartyInvitationMessageFactsLive = Layer.effect(
  CounterpartyInvitationMessageFacts,
  Effect.gen(function* invitationMessageFacts() {
    const crypto = yield* SecureRandom.SecureRandom;
    return {
      approvedCompanyName,
      claimLink,
      claimLinkConfigured,
      contactTied: contactTiedOver(askPartyRegistryForTie(crypto)),
      originalAddress: originalAddressOver(askPartyRegistry(crypto)),
    };
  }),
);
