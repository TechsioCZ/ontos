import "server-only";
import { Effect, Match } from "effect";
import type {
  CustomerAddressCommand,
  CustomerAddressViewer,
  CustomerAddressesRead,
} from "./customer-addresses";
import { CustomerProfileFailure } from "./customer-profile-server";
import { readConfiguration } from "./config";
import type { StorefrontConfiguration } from "./config";
import {
  changePortalOwnAddressBook,
  readPortalOwnAddressBook,
  readPortalIdentityWithConfiguration,
} from "./portal-server";
import type { PortalOwnAddressBook, PortalRequestContext } from "./portal-server";
import type { StorefrontRouteRefusal } from "./storefront-route-refusal";

const unavailable = () => new CustomerProfileFailure({ state: "unavailable" });

/** The realm's references stay with the edge. Party-backed addresses without postal text stay explicitly unresolved. */
export const projectCustomerAddresses = Effect.fn("N1.projectCustomerAddresses")(function* project(
  book: PortalOwnAddressBook,
  viewer: CustomerAddressViewer,
) {
  for (const purpose of ["billing", "delivery"] as const) {
    const id = book.defaults[purpose];
    if (
      id !== undefined &&
      book.addresses.filter(
        (address) =>
          address.addressId === id &&
          address.purposes.includes(purpose === "billing" ? "BILLING" : "DELIVERY"),
      ).length !== 1
    ) {
      return yield* Effect.fail(unavailable());
    }
  }
  return {
    addresses: book.addresses.map((address) => ({
      id: address.addressId,
      isBillingDefault: book.defaults.billing === address.addressId,
      isDeliveryDefault: book.defaults.delivery === address.addressId,
      label: address.label,
      location:
        address.postalAddress === undefined
          ? { state: "unresolved" as const }
          : { address: address.postalAddress, state: "available" as const },
      purposes: address.purposes,
      revision: address.revision,
    })),
    state: "ready" as const,
    viewerEmail: viewer.viewerEmail,
  };
});

/** The customer's state an edge refusal of an address-book route means. */
const refusalState = ({ code }: StorefrontRouteRefusal, change: boolean) =>
  Match.value(code ?? "").pipe(
    Match.when(
      (value) => value === "CUSTOMER_SESSION_INVALID" || value === "CUSTOMER_SESSION_EXPIRED",
      () => "anonymous" as const,
    ),
    Match.when(
      (value) => value === "PROFILE_ACCESS_DENIED" || value === "PORTAL_ACCOUNT_DISABLED",
      () => "forbidden" as const,
    ),
    Match.when("ACTION_REVISION_CONFLICT", () => "conflict" as const),
    Match.when(
      (value) => value === "ACTION_INVALID_INPUT" || value === "REQUEST_INVALID",
      () => "invalid" as const,
    ),
    Match.orElse(() => (change ? ("unconfirmed" as const) : ("unavailable" as const))),
  );

const readFailure = (error: Effect.Error<ReturnType<typeof readPortalOwnAddressBook>>) =>
  Match.value(error).pipe(
    Match.tag(
      "StorefrontRouteRefusal",
      (refusal) => new CustomerProfileFailure({ state: refusalState(refusal, false) }),
    ),
    Match.tag(
      "PortalFailure",
      (failure) =>
        new CustomerProfileFailure({
          state: failure.reason === "refused" ? "forbidden" : "unavailable",
        }),
    ),
    Match.orElse(unavailable),
  );

export const readCustomerAddressesWithConfiguration = Effect.fn("N1.readCustomerAddresses")(
  function* readAddresses(config: StorefrontConfiguration, request: PortalRequestContext) {
    const identity = yield* readPortalIdentityWithConfiguration(config, request).pipe(
      Effect.mapError(readFailure),
    );
    if (identity.state === "anonymous") {
      return { state: "anonymous" as const };
    }
    const native = yield* readPortalOwnAddressBook(config, request).pipe(
      Effect.mapError(readFailure),
    );
    const current = yield* readPortalIdentityWithConfiguration(config, request).pipe(
      Effect.mapError(readFailure),
    );
    if (current.state === "anonymous") {
      return yield* Effect.fail(new CustomerProfileFailure({ state: "anonymous" }));
    }
    if (
      current.account.id !== identity.account.id ||
      current.account.partyId !== identity.account.partyId ||
      current.account.tenantId !== identity.account.tenantId ||
      current.account.email !== identity.account.email
    ) {
      return yield* Effect.fail(unavailable());
    }
    return yield* projectCustomerAddresses(native, {
      partyId: identity.account.partyId,
      tenantId: identity.account.tenantId,
      viewerEmail: identity.account.email,
    });
  },
);

export const readCustomerAddresses = (request: PortalRequestContext) =>
  readConfiguration(process.env).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap((config) => readCustomerAddressesWithConfiguration(config, request)),
    Effect.map((result): CustomerAddressesRead => result),
  );

const changeFailure = (error: Effect.Error<ReturnType<typeof changePortalOwnAddressBook>>) =>
  Match.value(error).pipe(
    Match.tag(
      "StorefrontRouteRefusal",
      (refusal) => new CustomerProfileFailure({ state: refusalState(refusal, true) }),
    ),
    Match.tag(
      "PortalFailure",
      (failure) =>
        new CustomerProfileFailure({
          state: failure.reason === "refused" ? "forbidden" : "unavailable",
        }),
    ),
    Match.orElse(() => new CustomerProfileFailure({ state: "unconfirmed" })),
  );

export const changeCustomerAddress = Effect.fn("N1.changeCustomerAddress")(function* changeAddress(
  command: CustomerAddressCommand,
  request: PortalRequestContext,
) {
  const config = yield* readConfiguration(process.env).pipe(Effect.mapError(unavailable));
  return yield* changePortalOwnAddressBook(config, command, request).pipe(
    Effect.mapError(changeFailure),
  );
});
