import "server-only";
import { StorefrontCounterpartyAccessListResponseSchema } from "@app/commerce-storefront-api-contracts/counterparty-access";
import { StorefrontCounterpartyAccessChangeGrantResponseSchema } from "@app/commerce-storefront-api-contracts/counterparty-access-change";
import { StorefrontCounterpartyProfileReadResponseSchema } from "@app/commerce-storefront-api-contracts/counterparty-profile";
import { StorefrontMeReadResponseSchema } from "@app/commerce-storefront-api-contracts/me";
import {
  StorefrontAddressDefaultsSchema,
  StorefrontAddressSchema,
} from "@app/commerce-storefront-api-contracts/retail-address";
import { Effect, flow, Option, Schema } from "effect";
import type {
  AddressBook,
  AddressBookCommand,
  AddressDefaults,
  SavedAddress,
} from "./address-book-model";
import { appendPortalCookies, portalCookie, portalSetCookies, requestPortal } from "./account";
import type { PortalRequestOptions } from "./account";
import { OntosError, portalRoute, storefrontAction, storefrontRead } from "./gateway";
import type { Shopper } from "./gateway";
import { CompanyInvitationDeliverySchema, CompanyInvitationSchema } from "./company-account-model";
import type {
  CompanyAccessCommand,
  CompanyAccessGrant,
  CompanyInvitationCommand,
  CompanyInvitationResult,
  CompanyPermission,
  CompanyProfile,
  CompanySummary,
} from "./company-account-model";

const decodeSubjects = Schema.decodeUnknownOption(StorefrontMeReadResponseSchema, {
  onExcessProperty: "error",
});

/** /me states current memberships, never a selected employer, even for one membership. */
const memberships = flow(decodeSubjects, Option.getOrNull, (subjects) =>
  subjects !== null && "counterparties" in subjects ? subjects.counterparties : null,
);

export const visibleCompanies = flow(
  memberships,
  (companies) =>
    companies?.filter(
      ({ permissions, state }) =>
        state === "ACTIVE" && permissions.includes("counterparty.profile.read"),
    ) ?? null,
);

const isGrants = Schema.is(StorefrontCounterpartyAccessListResponseSchema);
const isGrantChange = Schema.is(StorefrontCounterpartyAccessChangeGrantResponseSchema);
const decodeProfile = Schema.decodeUnknownOption(StorefrontCounterpartyProfileReadResponseSchema);
const decodeAddressList = Schema.decodeUnknownOption(
  Schema.Struct({ addresses: Schema.Array(StorefrontAddressSchema) }),
);
const decodeDefaults = Schema.decodeUnknownOption(
  Schema.Struct({ defaults: StorefrontAddressDefaultsSchema }),
);
const decodeInvitationCreate = Schema.decodeUnknownOption(
  Schema.Struct({
    delivery: CompanyInvitationDeliverySchema,
    invitation: CompanyInvitationSchema,
    outcome: Schema.Literals(["CREATED", "ALREADY_PENDING"]),
  }),
);
const decodeInvitationDelivery = Schema.decodeUnknownOption(
  Schema.Struct({
    delivery: CompanyInvitationDeliverySchema,
    invitation: CompanyInvitationSchema,
    outcome: Schema.Literals(["RESENT", "ALREADY_SENT"]),
  }),
);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const readJsonBody = async (response: Response): Promise<Schema.Json | undefined> => {
  const text = await response.text().catch(() => "");
  return text === "" ? undefined : Option.getOrUndefined(decodeJson(text));
};

const childPath = (base: `/${string}`, child: string): `/${string}` => `${base}/${child}`;

const shopperOf = (origin: string, cookie: string | null): Shopper => ({
  cookie: portalCookie(cookie),
  origin,
});

const portalBreakdown = (options: PortalRequestOptions) => {
  const { responseHeaders: _responseHeaders, ...operationOptions } = options;
  return operationOptions;
};

const portalOwnerOptions = (options: PortalRequestOptions) => {
  const { responseHeaders, ...operationOptions } = options;
  if (responseHeaders === undefined) {
    return operationOptions;
  }
  return {
    ...operationOptions,
    onResponse: (response: Response) =>
      Effect.sync(() => {
        appendPortalCookies(responseHeaders, portalSetCookies(response.headers.getSetCookie()));
      }),
  };
};

const companySubject = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  permission: CompanyPermission,
) => {
  const subjects: unknown = await storefrontRead("/me", undefined, {
    shopper: shopperOf(origin, cookie),
  });
  const companies = memberships(subjects);
  if (companies === null) {
    throw new OntosError("Company account is unavailable", 503);
  }
  const subject = companies.find((entry) => entry.counterpartyId === counterpartyId);
  if (subject === undefined || subject.state !== "ACTIVE") {
    throw new OntosError("Company access was not found", 403);
  }
  if (!subject.permissions.includes(permission)) {
    throw new OntosError("Company permission was refused", 403);
  }
  return { ...subject, shopper: shopperOf(origin, cookie) };
};

export const readCompanies = async (): Promise<readonly CompanySummary[] | null> => {
  const { cookie, origin } = await requestPortal();
  const subjects: unknown = await storefrontRead("/me", undefined, {
    shopper: shopperOf(origin, cookie),
  });
  return visibleCompanies(subjects);
};

export const readCompanyProfile = async (
  counterpartyId: string,
  profileId: string,
): Promise<CompanyProfile> => {
  const { cookie, origin } = await requestPortal();
  const result: unknown = await storefrontRead(
    `/counterparties/${encodeURIComponent(counterpartyId)}/profiles/${encodeURIComponent(profileId)}`,
    undefined,
    { shopper: shopperOf(origin, cookie) },
  );
  const profile = Option.getOrNull(decodeProfile(result));
  if (profile === null) {
    throw new Error("Company profile response is malformed");
  }
  return profile;
};

const fetchCompanyGrants = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  options: PortalRequestOptions = {},
): Promise<readonly CompanyAccessGrant[]> => {
  const result: unknown = await storefrontRead(
    `/counterparties/${encodeURIComponent(counterpartyId)}/access-grants`,
    undefined,
    {
      ...portalBreakdown(options),
      shopper: shopperOf(origin, cookie),
    },
  );
  if (!isGrants(result)) {
    throw new Error("Company access list response is malformed");
  }
  return result.grants;
};

export const readCompanyGrants = async (
  counterpartyId: string,
): Promise<readonly CompanyAccessGrant[]> => {
  const { cookie, origin } = await requestPortal();
  return await fetchCompanyGrants(origin, cookie, counterpartyId);
};

export const listCompanyGrants = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  options: PortalRequestOptions = {},
): Promise<readonly CompanyAccessGrant[]> => {
  await companySubject(origin, cookie, counterpartyId, "counterparty.access.read");
  return await fetchCompanyGrants(origin, cookie, counterpartyId, options);
};

const modernAddressBook = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  profileId: string,
  options: PortalRequestOptions = {},
): Promise<AddressBook> => {
  const base = `/counterparties/${encodeURIComponent(counterpartyId)}/profiles/${encodeURIComponent(profileId)}`;
  const shopper = shopperOf(origin, cookie);
  const [addressList, defaultsAnswer] = await Promise.all([
    storefrontRead(`${base}/addresses`, undefined, {
      ...portalBreakdown(options),
      shopper,
    }),
    storefrontRead(`${base}/default-addresses`, undefined, {
      ...portalBreakdown(options),
      shopper,
    }),
  ]);
  const addressesDecoded = Option.getOrNull(decodeAddressList(addressList));
  const defaultsDecoded = Option.getOrNull(decodeDefaults(defaultsAnswer));
  if (addressesDecoded === null || defaultsDecoded === null) {
    throw new Error("Company address book response is malformed");
  }
  const { defaults } = defaultsDecoded;
  type Writable<Value> = { -readonly [Key in keyof Value]: Value[Key] };
  const mappedDefaults: Writable<AddressDefaults> = { revision: defaults.revision };
  if (defaults.billingAddressId !== undefined) {
    mappedDefaults.billing = defaults.billingAddressId;
  }
  if (defaults.deliveryAddressId !== undefined) {
    mappedDefaults.delivery = defaults.deliveryAddressId;
  }
  const { addresses } = addressesDecoded;
  return {
    addresses: addresses.map((address) => {
      const mapped: Writable<SavedAddress> = {
        addressId: address.addressId,
        purposes: address.purposes,
        revision: address.revision,
        source: address.source === "COMMERCE" ? "STOREFRONT" : "PARTY",
      };
      if (address.label !== undefined) {
        mapped.label = address.label;
      }
      if (address.postalAddress !== undefined) {
        mapped.postalAddress = address.postalAddress;
      }
      return mapped;
    }),
    defaults: mappedDefaults,
  };
};

export const readCompanyAddressBook = async (
  counterpartyId: string,
  profileId: string,
): Promise<AddressBook> => {
  const { cookie, origin } = await requestPortal();
  return await modernAddressBook(origin, cookie, counterpartyId, profileId);
};

export const listCompanyAddressBook = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  options: PortalRequestOptions = {},
): Promise<AddressBook> => {
  const subject = await companySubject(
    origin,
    cookie,
    counterpartyId,
    "counterparty.address_book.use",
  );
  return await modernAddressBook(origin, cookie, counterpartyId, subject.profileId, options);
};

type CompanyAddressMutation = Extract<
  AddressBookCommand,
  { readonly operation: "add" | "update" | "remove" }
>;

const addressProfile = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  options: PortalRequestOptions = {},
) => {
  const subject = await companySubject(
    origin,
    cookie,
    counterpartyId,
    "counterparty.address_book.manage",
  );
  return { options, profileId: subject.profileId, shopper: subject.shopper };
};

export const changeCompanyAddressBook = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  command: CompanyAddressMutation,
  options: PortalRequestOptions = {},
): Promise<void> => {
  const { profileId } = await addressProfile(origin, cookie, counterpartyId, options);
  let body: Schema.JsonObject | null = null;
  if (command.operation !== "remove") {
    const { postalAddress: address, purposes } = command;
    body =
      command.label === undefined
        ? { postalAddress: address, purposes }
        : { label: command.label, postalAddress: address, purposes };
  }
  const base: `/${string}` = `/counterparties/${encodeURIComponent(counterpartyId)}/profiles/${encodeURIComponent(profileId)}/addresses`;
  const request =
    command.operation === "add"
      ? {
          body,
          cookie: portalCookie(cookie),
          idempotencyKey: command.operationId,
          method: "POST" as const,
          origin,
          path: base,
        }
      : {
          body,
          cookie: portalCookie(cookie),
          headers: { "if-match": `"${command.revision}"` },
          idempotencyKey: command.operationId,
          method: command.operation === "update" ? ("PATCH" as const) : ("DELETE" as const),
          origin,
          path: childPath(base, encodeURIComponent(command.addressId)),
        };
  const response = await portalRoute(request, portalOwnerOptions(options));
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Company address change was refused", response.status);
  }
  await response.body?.cancel();
};

type CompanyDefaultCommand = Extract<
  AddressBookCommand,
  {
    readonly operation:
      | "setDefaultBilling"
      | "setDefaultDelivery"
      | "clearDefaultBilling"
      | "clearDefaultDelivery";
  }
>;

export const changeCompanyAddressDefault = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  command: CompanyDefaultCommand,
  options: PortalRequestOptions = {},
): Promise<void> => {
  const { profileId } = await addressProfile(origin, cookie, counterpartyId, options);
  const target = command.operation.endsWith("Billing") ? "billing" : "delivery";
  const setsDefault =
    command.operation === "setDefaultBilling" || command.operation === "setDefaultDelivery";
  const response = await portalRoute(
    {
      body: setsDefault ? { addressId: command.addressId } : null,
      cookie: portalCookie(cookie),
      headers: { "if-match": `"${command.defaultsRevision}"` },
      idempotencyKey: command.operationId,
      method: setsDefault ? "PUT" : "DELETE",
      origin,
      path: `/counterparties/${encodeURIComponent(counterpartyId)}/profiles/${encodeURIComponent(profileId)}/default-addresses/${target}`,
    },
    portalOwnerOptions(options),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Company address default change was refused", response.status);
  }
  await response.body?.cancel();
};

export const applyCompanyAccess = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  command: CompanyAccessCommand,
  options: PortalRequestOptions = {},
): Promise<{ readonly grant?: CompanyAccessGrant; readonly outcome: string }> => {
  const subject = await companySubject(
    origin,
    cookie,
    counterpartyId,
    "counterparty.access.manage",
  );
  if (command.operation === "grant") {
    const result: unknown = await storefrontAction(
      `/counterparties/${encodeURIComponent(counterpartyId)}/access-grants`,
      {
        permission: command.permission,
        principalId: command.principalId,
        scope: command.scope,
      },
      command.operationId,
      { ...portalBreakdown(options), shopper: subject.shopper },
    );
    if (!isGrantChange(result)) {
      throw new Error("Company access grant response is malformed");
    }
    return { grant: result.grant, outcome: result.outcome };
  }
  const response = await portalRoute(
    {
      body: null,
      cookie: portalCookie(cookie),
      idempotencyKey: command.operationId,
      method: "DELETE",
      origin,
      path: `/counterparties/${encodeURIComponent(counterpartyId)}/access-grants/${encodeURIComponent(command.grantId)}`,
    },
    portalOwnerOptions(options),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Company access revoke was refused", response.status);
  }
  await response.body?.cancel();
  return { outcome: "REVOKED" };
};

export const applyCompanyInvitation = async (
  origin: string,
  cookie: string | null,
  counterpartyId: string,
  command: CompanyInvitationCommand,
  options: PortalRequestOptions = {},
): Promise<CompanyInvitationResult> => {
  await companySubject(origin, cookie, counterpartyId, "counterparty.access.manage");
  const base: `/${string}` = `/counterparties/${encodeURIComponent(counterpartyId)}/invitations`;
  if (command.operation === "create") {
    const create = command;
    const response = await portalRoute(
      {
        body: {
          contactPoint: {
            contactPointId: create.contactPointId,
            revision: create.contactPointRevision,
          },
          expiresAt: create.expiresAt,
          permissions: create.permissions,
          scope: create.scope,
        },
        cookie: portalCookie(cookie),
        idempotencyKey: create.operationId,
        method: "POST",
        origin,
        path: base,
      },
      portalOwnerOptions(options),
    );
    const payload = await readJsonBody(response);
    if (!response.ok) {
      throw new OntosError(
        "Company invitation create was refused",
        response.status,
        undefined,
        undefined,
        payload,
      );
    }
    const decoded = Option.getOrNull(decodeInvitationCreate(payload));
    if (decoded === null) {
      throw new Error("Company invitation create response is malformed");
    }
    return decoded;
  }
  if (command.operation === "resend") {
    const resendPath = childPath(
      base,
      `${encodeURIComponent(command.invitationId)}/deliveries?scope=${command.scope}`,
    );
    const response = await portalRoute(
      {
        body: null,
        cookie: portalCookie(cookie),
        headers: { "if-match": `"${command.revision}"` },
        idempotencyKey: command.operationId,
        method: "POST",
        origin,
        path: resendPath,
      },
      portalOwnerOptions(options),
    );
    const payload = await readJsonBody(response);
    if (!response.ok) {
      throw new OntosError(
        "Company invitation resend was refused",
        response.status,
        undefined,
        undefined,
        payload,
      );
    }
    const decoded = Option.getOrNull(decodeInvitationDelivery(payload));
    if (decoded === null) {
      throw new Error("Company invitation resend response is malformed");
    }
    return decoded;
  }
  const revokePath = childPath(
    base,
    `${encodeURIComponent(command.invitationId)}?scope=${command.scope}`,
  );
  const response = await portalRoute(
    {
      body: null,
      cookie: portalCookie(cookie),
      headers: { "if-match": `"${command.revision}"` },
      idempotencyKey: command.operationId,
      method: "DELETE",
      origin,
      path: revokePath,
    },
    portalOwnerOptions(options),
  );
  if (!response.ok) {
    const payload = await readJsonBody(response);
    throw new OntosError(
      "Company invitation revoke was refused",
      response.status,
      undefined,
      undefined,
      payload,
    );
  }
  await response.body?.cancel();
  return { outcome: "REVOKED" };
};
