// @rstest-environment happy-dom
import { setTimeout as nextTurn } from "node:timers/promises";
import "@app/shared-contracts/testing/http-double";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { Schema } from "effect";
import { act, Suspense } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { AccountView } from "../src/features/account-view";
import { CustomerOrderDetailView } from "../src/features/customer-order-detail";
import { PortalSessionProvider } from "../src/features/auth-view";
import { MiniLogin } from "../src/features/mini-login";
import { getDictionary } from "../src/i18n";
import type { CustomerProfilePageState } from "../src/ontos/customer-profile";
import { CustomerOrderSchema } from "../src/ontos/customer-orders";
import type { CustomerOrdersView } from "../src/ontos/customer-orders";
import { CustomerAddressCommandSchema } from "../src/ontos/customer-addresses";
import type {
  CustomerAddress,
  CustomerAddressCommand,
  CustomerAddressesRead,
} from "../src/ontos/customer-addresses";
import type { PortalOutcome } from "../src/ontos/portal";

const initial: CustomerProfilePageState = {
  profile: {
    contactEmail: "private-contact@example.test",
    displayName: "PRIVATE_PROFILE_NAME",
    phone: "+420777123456",
    version: "a".repeat(64),
  },
  state: "ready",
  viewerEmail: "owner@example.test",
};
const dictionary = getDictionary("cs");
const orderInitial: CustomerOrdersView = {
  data: {
    offset: 0,
    orders: [
      Schema.decodeSync(CustomerOrderSchema)({
        createdAt: "2026-11-04T12:00:00.000Z",
        currency: "CZK",
        detail: {
          billingAddress: null,
          contact: { email: "private-order-contact@example.test", name: "PRIVATE_ORDER_BUYER" },
          deliveryAddress: {
            city: "Praha",
            country: "CZ",
            postalCode: "11000",
            street: "PRIVATE_ORDER_STREET",
          },
          deliveryRecipient: null,
          lines: [],
          note: "PRIVATE_ORDER_NOTE",
        },
        id: "private-order-id",
        market: null,
        number: "PRIVATE_ORDER_NUMBER",
        preview: [
          {
            name: "PRIVATE_ORDER_RECORD",
            productId: "private-product-id",
            quantity: 1,
            sku: "PRIVATE-SKU",
            variantId: null,
            variantName: null,
          },
        ],
        pricesIncludeVat: true,
        shipping: null,
        status: "NEW",
        totalMinor: 100,
        totalVatMinor: 0,
        updatedAt: null,
      }),
    ],
    pageSize: 50,
    total: 1,
  },
  state: "ready",
  viewerEmail: "owner@example.test",
};

const addresses = {
  addresses: [
    {
      id: "private-address-id",
      isBillingDefault: false,
      isDeliveryDefault: true,
      label: "PRIVATE_ADDRESS_RECORD",
      location: {
        address: {
          addressLine1: "PRIVATE_ADDRESS_STREET",
          city: "Praha",
          countryCode: "CZ",
          postalCode: "11000",
        },
        state: "available",
      },
      purposes: ["DELIVERY"],
      revision: 1,
    },
  ],
  state: "ready",
  viewerEmail: "owner@example.test",
} satisfies CustomerAddressesRead;
const admission = {
  customerKey: "1".repeat(64),
  email: "owner@example.test",
  name: "PRIVATE_SESSION_NAME",
  state: "admitted",
} satisfies PortalOutcome;
const unexpectedNavigation = (): void => {
  throw new Error("Session guard must not navigate or refresh for its verified owner");
};
const router = {
  back: unexpectedNavigation,
  bfcacheId: "customer-account-session-guard",
  forward: unexpectedNavigation,
  prefetch: () => {},
  push: unexpectedNavigation,
  refresh: unexpectedNavigation,
  replace: unexpectedNavigation,
} satisfies AppRouterInstance;
const holdAccountRead = () => ({
  arrived: Promise.withResolvers<Request>(),
  response: Promise.withResolvers<Response>(),
});
let addressWriter: ((command: CustomerAddressCommand) => Response) | null;
let profileWriter: (() => Response) | null;
let addressRows: readonly CustomerAddress[];
let accountGate: ReturnType<typeof holdAccountRead> | null;
let addressReadGate: Promise<Response> | null;
let orderReadGate: Promise<Response> | null;
const ownerReads: string[] = [];
let container: HTMLDivElement;
let root: Root;
let previousInterceptor: typeof window.happyDOM.settings.fetch.interceptor;

const readOrderFixture = () =>
  Response.json({ ...orderInitial.data, viewerEmail: orderInitial.viewerEmail });

const fetchOwner = async (request: Request): Promise<Response> => {
  const path = new URL(request.url).pathname;
  if (request.method === "POST" && path === "/api/customer-profile" && profileWriter !== null) {
    return profileWriter();
  }
  if (request.method === "POST" && path === "/api/customer-addresses" && addressWriter !== null) {
    return addressWriter(
      Schema.decodeUnknownSync(CustomerAddressCommandSchema)(await request.json()),
    );
  }
  if (request.method !== "GET") {
    throw new Error(`Unexpected account write: ${request.method} ${request.url}`);
  }
  ownerReads.push(path);
  switch (path) {
    case "/api/account": {
      const gate = accountGate;
      if (gate !== null) {
        gate.arrived.resolve(request);
        return await gate.response.promise;
      }
      return Response.json(admission);
    }
    case "/api/customer-orders": {
      return await (orderReadGate ?? Promise.resolve(readOrderFixture()));
    }
    case "/api/customer-profile": {
      return Response.json(initial);
    }
    case "/api/customer-addresses": {
      return await (addressReadGate ??
        Promise.resolve(Response.json({ ...addresses, addresses: addressRows })));
    }
    default: {
      throw new Error(`Unexpected customer HTTP request: ${request.url}`);
    }
  }
};
const mount = async (view: ReactNode) => {
  await act(async () => {
    root.render(
      <AppRouterContext.Provider value={router}>
        <PortalSessionProvider>{view}</PortalSessionProvider>
      </AppRouterContext.Provider>,
    );
  });
};
const eventually = async (assertion: () => void) => {
  await rs.waitFor(
    async () => {
      await act(async () => {
        await nextTurn(0);
      });
      assertion();
    },
    { interval: 5, timeout: 3000 },
  );
};
const expectPanel = (tab: "profile" | "orders" | "addresses") => {
  expect(container.querySelector('[role="tablist"]')).not.toBeNull();
  expect(container.textContent).not.toContain(dictionary.accountPage.loading);
  if (tab === "profile") {
    expect(container.querySelector<HTMLInputElement>('input[name="contactEmail"]')?.value).toBe(
      "private-contact@example.test",
    );
    expect(container.querySelector<HTMLInputElement>('input[name="displayName"]')?.value).toBe(
      "PRIVATE_PROFILE_NAME",
    );
    expect(container.querySelector<HTMLInputElement>('input[name="phone"]')?.value).toBe(
      "+420777123456",
    );
  } else {
    expect(container.textContent).toContain(
      tab === "orders" ? "PRIVATE_ORDER_RECORD" : "PRIVATE_ADDRESS_RECORD",
    );
  }
};
const expectOrderDetail = () => {
  expect(container.textContent).not.toContain(dictionary.accountPage.loading);
  for (const privateValue of [
    "PRIVATE_ORDER_NUMBER",
    "PRIVATE_ORDER_STREET",
    "private-order-contact@example.test",
    "PRIVATE_ORDER_BUYER",
    "PRIVATE_ORDER_NOTE",
  ]) {
    expect(container.textContent).toContain(privateValue);
  }
  expect(container.textContent).toContain(dictionary.checkout.statuses.NEW);
};
const revalidate = async () => {
  const gate = holdAccountRead();
  accountGate = gate;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await gate.arrived.promise;
  });
  return gate;
};
const admit = async (gate: ReturnType<typeof holdAccountRead>) => {
  await act(async () => {
    gate.response.resolve(Response.json(admission));
  });
};

beforeEach(() => {
  ownerReads.length = 0;
  accountGate = null;
  addressReadGate = null;
  orderReadGate = null;
  addressRows = addresses.addresses;
  addressWriter = null;
  profileWriter = null;
  previousInterceptor = window.happyDOM.settings.fetch.interceptor;
  // Use happy-dom's HTTP boundary; no hook, panel, module or global is replaced.
  window.happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ request, window }) => {
      const response = await fetchOwner(request);
      return new window.Response(await response.arrayBuffer(), {
        headers: [...response.headers],
        status: response.status,
        statusText: response.statusText,
      });
    },
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    accountGate?.response.resolve(Response.json(admission));
    await nextTurn(0);
  });
  container.remove();
  window.happyDOM.settings.fetch.interceptor = previousInterceptor;
});

it("replaces the header login popover with a localized profile link for an admitted customer", async () => {
  const gate = holdAccountRead();
  accountGate = gate;
  const onOpenChange = rs.fn((_open: boolean): void => {});
  await mount(<MiniLogin dictionary={dictionary} locale="en" onOpenChange={onOpenChange} open />);
  await gate.arrived.promise;
  expect(container.querySelector('[aria-haspopup="dialog"]')).not.toBeNull();
  expect(container.querySelector('a[href="/en/ucet"]')).toBeNull();
  await admit(gate);

  await eventually(() => {
    expect(container.querySelector('[aria-haspopup="dialog"]')).toBeNull();
    const link = container.querySelector('a[href="/en/ucet"]');
    expect(link?.getAttribute("aria-label")).toBe(dictionary.account);
    expect(document.activeElement).toBe(link);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

it("uses the page as the only sign-in surface on full-page auth routes", async () => {
  const gate = holdAccountRead();
  accountGate = gate;
  const onOpenChange = rs.fn((_open: boolean): void => {});
  await mount(
    <MiniLogin dictionary={dictionary} inlineAuth locale="en" onOpenChange={onOpenChange} open />,
  );
  await gate.arrived.promise;

  expect(container.querySelector('[aria-haspopup="dialog"]')).toBeNull();
  expect(container.querySelector('a[href="#main"]')).not.toBeNull();
  expect(onOpenChange).toHaveBeenCalledWith(false);

  await admit(gate);
  await eventually(() => {
    expect(container.querySelector('a[href="/en/ucet"]')).not.toBeNull();
  });
});

it.each(["profile", "orders", "addresses"] as const)(
  "hides all private account panels while session revalidation is pending on %s",
  async (tab) => {
    await mount(
      <AccountView dictionary={dictionary} initial={initial} initialTab={tab} locale="cs" />,
    );
    await eventually(() => expectPanel(tab));
    const gate = await revalidate();
    expect(container.textContent).toContain(dictionary.accountPage.loading);
    for (const privateValue of [
      "private-contact@example.test",
      "PRIVATE_PROFILE_NAME",
      "+420777123456",
      "PRIVATE_ORDER_RECORD",
      "PRIVATE_ADDRESS_RECORD",
      "PRIVATE_SESSION_NAME",
      "PRIVATE_ORDER_NUMBER",
      "PRIVATE_ADDRESS_STREET",
    ]) {
      expect(new XMLSerializer().serializeToString(container)).not.toContain(privateValue);
    }
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
    await admit(gate);
    await eventually(() => expectPanel(tab));
  },
);

it.each([
  { content: "private-contact@example.test", tab: "profile" as const },
  { content: "PRIVATE_ORDER_RECORD", tab: "orders" as const },
])("shows the verified own $tab panel after session revalidation", async (control) => {
  const gate = holdAccountRead();
  accountGate = gate;
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab={control.tab} locale="cs" />,
  );
  await gate.arrived.promise;
  expect(container.textContent).toContain(dictionary.accountPage.loading);
  expect(new XMLSerializer().serializeToString(container)).not.toContain(control.content);
  await admit(gate);
  await eventually(() => expectPanel(control.tab));
  expect(new XMLSerializer().serializeToString(container)).toContain(control.content);
  expect(container.textContent).not.toContain(dictionary.accountPage.loading);
});

it("hides the actual order detail and contact/address PII while session revalidation is pending", async () => {
  await mount(
    <CustomerOrderDetailView dictionary={dictionary} initial={orderInitial} locale="cs" />,
  );
  await eventually(expectOrderDetail);
  const gate = await revalidate();
  expect(container.textContent).toContain(dictionary.accountPage.loading);
  for (const privateValue of [
    "PRIVATE_ORDER_NUMBER",
    "PRIVATE_ORDER_STREET",
    "private-order-contact@example.test",
    "PRIVATE_ORDER_BUYER",
    "PRIVATE_ORDER_NOTE",
  ]) {
    expect(new XMLSerializer().serializeToString(container)).not.toContain(privateValue);
  }
  await admit(gate);
  await eventually(expectOrderDetail);
});

it("shows the actual verified own order detail after session revalidation", async () => {
  const gate = holdAccountRead();
  accountGate = gate;
  await mount(
    <CustomerOrderDetailView dictionary={dictionary} initial={orderInitial} locale="cs" />,
  );
  await gate.arrived.promise;
  expect(container.textContent).toContain(dictionary.accountPage.loading);
  await admit(gate);
  await eventually(expectOrderDetail);
});

const click = (label: string, scope: ParentNode = container) => {
  const button = [...scope.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  act(() => {
    button?.click();
  });
};
const selectAccountTab = async (label: string) => {
  const trigger = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (button) => button.textContent?.trim() === label,
  );
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger?.focus();
    trigger?.click();
  });
};

it("reuses the profile, address book, order list and a previously opened order across routes", async () => {
  const account = (initialTab: "profile" | "orders" | "addresses") => (
    <AccountView dictionary={dictionary} initial={null} initialTab={initialTab} locale="cs" />
  );
  const order = (
    <CustomerOrderDetailView
      dictionary={dictionary}
      initial={null}
      locale="cs"
      orderId="private-order-id"
    />
  );
  await mount(account("profile"));
  await eventually(() => expectPanel("profile"));
  await selectAccountTab(dictionary.accountPage.addresses);
  await eventually(() => expectPanel("addresses"));
  await selectAccountTab(dictionary.accountPage.orders);
  await eventually(() => expectPanel("orders"));
  await mount(order);
  await eventually(expectOrderDetail);
  const firstReads = [...ownerReads];

  const revisit = async () => {
    await mount(<main>Katalog</main>);
    await mount(account("orders"));
    expectPanel("orders");
    await selectAccountTab(dictionary.accountPage.addresses);
    expectPanel("addresses");
    await selectAccountTab(dictionary.accountPage.profile);
    expectPanel("profile");
    await mount(order);
    expectOrderDetail();
  };
  await revisit();
  await revisit();
  await revisit();
  expect(firstReads).toEqual([
    "/api/account",
    "/api/customer-profile",
    "/api/customer-addresses",
    "/api/customer-orders",
    "/api/customer-orders",
  ]);
  expect(ownerReads).toEqual(firstReads);
});

it.each([
  { refreshDuringRetry: false, state: "admitted" as const },
  { refreshDuringRetry: false, state: "anonymous" as const },
  { refreshDuringRetry: true, state: "anonymous" as const },
])(
  "rechecks a failed session on account reload before showing $state, activation during retry=$refreshDuringRetry",
  async ({ refreshDuringRetry, state }) => {
    const initialRead = holdAccountRead();
    accountGate = initialRead;
    const refresh = rs.spyOn(router, "refresh").mockImplementation(() => {});
    try {
      await mount(
        <AccountView
          dictionary={dictionary}
          initial={{ state: "unavailable" }}
          initialTab="addresses"
          locale="cs"
        />,
      );
      await initialRead.arrived.promise;
      await act(async () => {
        initialRead.response.resolve(
          Response.json(
            {
              _tag: "PortalUnavailableProblem",
              detail: "Portal account request could not be completed.",
              state: "unavailable",
              status: 503,
              title: "Portal account",
              type: "urn:n1:portal-account",
            },
            { headers: { "content-type": "application/problem+json" }, status: 503 },
          ),
        );
      });
      await eventually(() =>
        expect(container.textContent).toContain(dictionary.accountPage.unavailable),
      );
      const retry = holdAccountRead();
      accountGate = retry;
      click(dictionary.accountPage.reload);
      await eventually(() =>
        expect(ownerReads.filter((path) => path === "/api/account")).toHaveLength(2),
      );
      expect(container.textContent).not.toContain("PRIVATE_ADDRESS_RECORD");
      let latest = retry;
      if (refreshDuringRetry) {
        latest = holdAccountRead();
        accountGate = latest;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          retry.response.resolve(Response.json(admission));
        });
        await eventually(() =>
          expect(ownerReads.filter((path) => path === "/api/account")).toHaveLength(3),
        );
        expect(container.textContent).not.toContain("PRIVATE_ADDRESS_RECORD");
      }
      await act(async () => {
        latest.response.resolve(Response.json(state === "admitted" ? admission : { state }));
      });
      await eventually(() => {
        if (state === "admitted") {
          expectPanel("addresses");
        } else {
          expect(container.textContent).toContain(dictionary.accountPage.anonymous);
          expect(container.querySelector('[role="tablist"]')).toBeNull();
        }
        expect(refresh).toHaveBeenCalledTimes(1);
      });
    } finally {
      refresh.mockRestore();
    }
  },
);

const selectedTab = () =>
  container.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();

it("follows a changed route tab while preserving a user selection on a same-route refresh", async () => {
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab="orders" locale="cs" />,
  );
  await eventually(() => expectPanel("orders"));
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab="profile" locale="cs" />,
  );
  await eventually(() => expectPanel("profile"));
  await eventually(() => expect(selectedTab()).toBe(dictionary.accountPage.profile));
  await selectAccountTab(dictionary.accountPage.addresses);
  await eventually(() => expectPanel("addresses"));
  await mount(
    <AccountView
      dictionary={dictionary}
      initial={{ ...initial }}
      initialTab="profile"
      locale="cs"
    />,
  );
  expectPanel("addresses");
  expect(selectedTab()).toBe(dictionary.accountPage.addresses);
});

const editProfileDraft = async (edited: Record<string, string>) => {
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    for (const [name, value] of Object.entries(edited)) {
      const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`);
      descriptor?.set?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
};

it("retains unsaved profile edits through verification of the same customer without exposing them while pending", async () => {
  await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
  await eventually(() => expectPanel("profile"));
  const edited = { displayName: "EDITED_PROFILE_DRAFT", phone: "+420777987654" };
  await editProfileDraft(edited);
  const gate = await revalidate();
  expect(container.querySelector('input[name="displayName"]')).toBeNull();
  expect(container.textContent).not.toContain(edited.displayName);
  await admit(gate);
  await eventually(() => {
    for (const [name, value] of Object.entries(edited)) {
      expect(container.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value).toBe(value);
    }
  });
});

it("discards unsaved profile edits after admission is lost even if the same customer returns", async () => {
  const refresh = rs.spyOn(router, "refresh").mockImplementation(() => {});
  try {
    await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
    await eventually(() => expectPanel("profile"));
    await editProfileDraft({ displayName: "DRAFT_BEFORE_LOGOUT" });
    const logout = await revalidate();
    await act(async () => logout.response.resolve(Response.json({ state: "anonymous" })));
    await eventually(() => expect(container.querySelector('input[name="displayName"]')).toBeNull());
    const login = await revalidate();
    await admit(login);
    await eventually(() => expectPanel("profile"));
  } finally {
    refresh.mockRestore();
  }
});

it("discards unsaved profile edits when a fresh authoritative profile revision arrives", async () => {
  await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
  await eventually(() => expectPanel("profile"));
  await editProfileDraft({ displayName: "DRAFT_OLD_REVISION" });
  if (initial.state !== "ready") {
    throw new Error("Expected ready profile fixture");
  }
  const updated = {
    ...initial,
    profile: { ...initial.profile, displayName: "NEW_SERVER_REVISION", version: "b".repeat(64) },
  };
  await mount(<AccountView dictionary={dictionary} initial={updated} locale="cs" />);
  await eventually(() =>
    expect(container.querySelector<HTMLInputElement>('input[name="displayName"]')?.value).toBe(
      "NEW_SERVER_REVISION",
    ),
  );
});

it("keeps an unsaved profile draft visible through an unavailable read and the same revision", async () => {
  await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
  await eventually(() => expectPanel("profile"));
  await editProfileDraft({ displayName: "DRAFT_BEFORE_READ_FAILURE" });
  await mount(
    <AccountView dictionary={dictionary} initial={{ state: "unavailable" }} locale="cs" />,
  );
  await act(async () => {
    await nextTurn(0);
  });
  expect(container.querySelector<HTMLInputElement>('input[name="displayName"]')?.value).toBe(
    "DRAFT_BEFORE_READ_FAILURE",
  );
  expect(container.textContent).not.toContain(dictionary.accountPage.unavailable);
  await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
  await eventually(() =>
    expect(container.querySelector<HTMLInputElement>('input[name="displayName"]')?.value).toBe(
      "DRAFT_BEFORE_READ_FAILURE",
    ),
  );
});

it("unlocks profile editing after a successful reload of the same revision following a failed save", async () => {
  profileWriter = () =>
    Response.json(
      {
        _tag: "CustomerProfileUnavailableProblem",
        detail: "Profile write could not be completed.",
        state: "unavailable",
        status: 503,
        title: "Customer profile",
        type: "urn:n1:customer-profile",
      },
      { headers: { "content-type": "application/problem+json" }, status: 503 },
    );
  await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
  await eventually(() => expectPanel("profile"));
  await editProfileDraft({ displayName: "DRAFT_AFTER_FAILED_SAVE" });
  await act(async () => container.querySelector("form")?.requestSubmit());
  await eventually(() => {
    expect(container.textContent).toContain(dictionary.accountPage.saveUnavailable);
    expect(container.querySelector<HTMLInputElement>('input[name="displayName"]')?.disabled).toBe(
      true,
    );
  });
  click(dictionary.accountPage.reload);
  await eventually(() => {
    expect(ownerReads.filter((path) => path === "/api/customer-profile")).toHaveLength(1);
    const name = container.querySelector<HTMLInputElement>('input[name="displayName"]');
    expect(name?.disabled).toBe(false);
    expect(name?.value).toBe("DRAFT_AFTER_FAILED_SAVE");
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
      false,
    );
    expect(container.textContent).not.toContain(dictionary.accountPage.saveUnavailable);
  });
});

it("reuses already loaded address and order reads while navigating tabs in the same session", async () => {
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
  );
  await eventually(() => expectPanel("addresses"));
  await selectAccountTab(dictionary.accountPage.orders);
  await eventually(() => expectPanel("orders"));
  await selectAccountTab(dictionary.accountPage.addresses);
  expectPanel("addresses");
  await selectAccountTab(dictionary.accountPage.orders);
  expectPanel("orders");
  await act(async () => {
    await nextTurn(0);
  });

  expect(ownerReads).toEqual(["/api/account", "/api/customer-addresses", "/api/customer-orders"]);
});

it.each([
  { keep: true, problem: "CustomerOrdersUnavailableProblem", state: "unavailable", status: 503 },
  { keep: false, problem: "CustomerOrdersForbiddenProblem", state: "forbidden", status: 403 },
])(
  "handles a failed background read with HTTP $status",
  async ({ keep, problem, state, status }) => {
    const account = (
      <AccountView dictionary={dictionary} initial={null} initialTab="orders" locale="cs" />
    );
    await mount(account);
    await eventually(() => expectPanel("orders"));
    await mount(<main>Katalog</main>);
    const clock = rs.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    orderReadGate = Promise.resolve(
      Response.json(
        {
          _tag: problem,
          detail: "Read failed",
          state,
          status,
          title: "Orders",
          type: "urn:n1:orders",
        },
        { headers: { "content-type": "application/problem+json" }, status },
      ),
    );
    try {
      await mount(account);
      await eventually(() => {
        expect(ownerReads.filter((path) => path === "/api/customer-orders")).toHaveLength(2);
        if (keep) {
          expectPanel("orders");
        } else {
          expect(container.textContent).toContain(dictionary.accountPage.forbidden);
          expect(container.textContent).not.toContain("PRIVATE_ORDER_RECORD");
        }
      });
    } finally {
      clock.mockRestore();
    }
  },
);

it("starts checking the session while the server profile is still loading", async () => {
  const profile = Promise.withResolvers<CustomerProfilePageState>();
  const gate = holdAccountRead();
  accountGate = gate;
  await mount(
    <Suspense fallback={<output>{dictionary.accountPage.loading}</output>}>
      <AccountView dictionary={dictionary} initial={profile.promise} locale="cs" />
    </Suspense>,
  );
  await eventually(() => expect(ownerReads).toEqual(["/api/account"]));
  expect(container.textContent).toContain(dictionary.accountPage.loading);
  expect(container.querySelector('input[name="displayName"]')).toBeNull();
  await admit(gate);
  await act(async () => profile.resolve(initial));
  await eventually(() => expectPanel("profile"));
});

it.each(["addresses", "orders"] as const)(
  "prefetches %s on pointer intent and reuses the result",
  async (tab) => {
    await mount(<AccountView dictionary={dictionary} initial={initial} locale="cs" />);
    await eventually(() => expectPanel("profile"));
    expect(ownerReads).toEqual(["/api/account"]);
    const label = dictionary.accountPage[tab];
    const trigger = [...container.querySelectorAll('[role="tab"]')].find(
      (element) => element.textContent === label,
    );
    await act(async () => {
      trigger?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    const path = `/api/customer-${tab}`;
    await eventually(() => expect(ownerReads).toContain(path));
    expect(selectedTab()).toBe(dictionary.accountPage.profile);
    await selectAccountTab(label);
    await eventually(() => expectPanel(tab));
    expect(ownerReads).toEqual(["/api/account", path]);
  },
);

it("keeps the selected account tab and loaded reads across verification of the same session", async () => {
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
  );
  await eventually(() => expectPanel("addresses"));
  await eventually(() => expect(selectedTab()).toBe(dictionary.accountPage.addresses));
  await selectAccountTab(dictionary.accountPage.orders);
  await eventually(() => {
    expectPanel("orders");
    expect(selectedTab()).toBe(dictionary.accountPage.orders);
  });
  const readsBefore = ownerReads.filter((path) => path !== "/api/account");
  const gate = await revalidate();
  expect(container.textContent).not.toContain("PRIVATE_ORDER_RECORD");
  await selectAccountTab(dictionary.accountPage.addresses);
  expect(container.textContent).not.toContain("PRIVATE_ADDRESS_RECORD");
  await admit(gate);
  await eventually(() => {
    expectPanel("addresses");
    expect(selectedTab()).toBe(dictionary.accountPage.addresses);
  });
  await selectAccountTab(dictionary.accountPage.orders);
  await eventually(() => {
    expectPanel("orders");
    expect(selectedTab()).toBe(dictionary.accountPage.orders);
  });
  expect(ownerReads.filter((path) => path !== "/api/account")).toEqual(readsBefore);
});

it("finishes an address read into the cache after leaving and returning to its tab", async () => {
  const response = Promise.withResolvers<Response>();
  addressReadGate = response.promise;
  try {
    await mount(
      <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
    );
    await eventually(() =>
      expect(ownerReads.filter((path) => path === "/api/customer-addresses")).toHaveLength(1),
    );
    await selectAccountTab(dictionary.accountPage.orders);
    await eventually(() => expectPanel("orders"));
    await selectAccountTab(dictionary.accountPage.addresses);
    await act(async () => {
      await nextTurn(0);
    });
    expect(ownerReads.filter((path) => path === "/api/customer-addresses")).toHaveLength(1);
    await act(async () => response.resolve(Response.json(addresses)));
    await eventually(() => expectPanel("addresses"));
  } finally {
    response.resolve(Response.json(addresses));
  }
});

it("finishes an order read into the cache after leaving and returning to its tab", async () => {
  const response = Promise.withResolvers<Response>();
  orderReadGate = response.promise;
  try {
    await mount(
      <AccountView dictionary={dictionary} initial={initial} initialTab="orders" locale="cs" />,
    );
    await eventually(() =>
      expect(ownerReads.filter((path) => path === "/api/customer-orders")).toHaveLength(1),
    );
    await selectAccountTab(dictionary.accountPage.addresses);
    await eventually(() => expectPanel("addresses"));
    await selectAccountTab(dictionary.accountPage.orders);
    await act(async () => {
      await nextTurn(0);
    });
    expect(ownerReads.filter((path) => path === "/api/customer-orders")).toHaveLength(1);
    await act(async () => response.resolve(readOrderFixture()));
    await eventually(() => expectPanel("orders"));
  } finally {
    response.resolve(readOrderFixture());
  }
});

it("keeps tab selection aligned after focus leaves a tab without lifecycle flush warnings", async () => {
  const errors = rs.spyOn(console, "error");
  try {
    await mount(
      <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
    );
    await eventually(() => expectPanel("addresses"));
    await selectAccountTab(dictionary.accountPage.profile);
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="displayName"]')?.focus();
    });
    await selectAccountTab(dictionary.accountPage.orders);
    await eventually(() => {
      expectPanel("orders");
      expect(
        container.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim(),
      ).toBe(dictionary.accountPage.orders);
    });
    expect(
      errors.mock.calls.filter((args) => args.some((arg) => String(arg).includes("flushSync"))),
    ).toHaveLength(0);
  } finally {
    errors.mockRestore();
  }
});

it("makes one admission read for a focus and visibility pair without reloading the same customer's data", async () => {
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
  );
  await eventually(() => expectPanel("addresses"));
  const gate = holdAccountRead();
  accountGate = gate;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await gate.arrived.promise;
  });
  expect(container.textContent).not.toContain("PRIVATE_ADDRESS_RECORD");
  await admit(gate);
  await eventually(() => expectPanel("addresses"));
  expect(ownerReads).toEqual(["/api/account", "/api/customer-addresses", "/api/account"]);
});

it.each(["2".repeat(64), undefined])(
  "does not reuse private reads when the verified customer key changes to %s",
  async (customerKey) => {
    await mount(
      <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
    );
    await eventually(() => expectPanel("addresses"));
    const gate = await revalidate();
    expect(container.textContent).not.toContain("PRIVATE_ADDRESS_RECORD");
    await act(async () => {
      gate.response.resolve(Response.json({ ...admission, customerKey }));
    });
    await eventually(() => {
      expectPanel("addresses");
      expect(ownerReads.filter((path) => path === "/api/customer-addresses")).toHaveLength(2);
    });
  },
);

const field = (name: string) => {
  const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (input === null) {
    throw new Error(`Expected an address form with the ${name} field`);
  }
  return input;
};

it("adds an address, edits the latest revision and removes it after confirmation", async () => {
  addressRows = [];
  const commands: CustomerAddressCommand[] = [];
  const addressId = "new-address";
  addressWriter = (command) => {
    commands.push(command);
    addressRows =
      command.operation === "remove"
        ? []
        : [
            {
              id: addressId,
              isBillingDefault: false,
              isDeliveryDefault: false,
              location: { address: command.postalAddress, state: "available" },
              purposes: command.purposes,
              revision: command.operation === "add" ? 1 : command.revision + 1,
            },
          ];
    return Response.json({ outcome: "SAVED" });
  };
  await mount(
    <AccountView dictionary={dictionary} initial={initial} initialTab="addresses" locale="cs" />,
  );
  await eventually(() =>
    expect(container.textContent).toContain(dictionary.accountPage.emptyAddresses),
  );
  const labels = dictionary.accountPage.addressEditor;
  click(labels.add);
  field("addressLine1").value = "Testovací 10";
  field("city").value = "Praha";
  field("postalCode").value = "11000";
  act(() => {
    field("addressLine1").form?.requestSubmit();
  });
  await eventually(() => expect(container.textContent).toContain("Testovací 10"));

  click(labels.editAction);
  expect(field("addressLine1").value).toBe("Testovací 10");
  field("addressLine1").value = "Testovací 20";
  act(() => {
    field("addressLine1").form?.requestSubmit();
  });
  await eventually(() => expect(container.textContent).toContain("Testovací 20"));

  click(labels.removeAction);
  expect(commands).toHaveLength(2);
  await eventually(() => expect(document.querySelector('[role="alertdialog"]')).not.toBeNull());
  const dialog = document.querySelector('[role="alertdialog"]');
  if (dialog === null) {
    throw new Error("Expected a confirmation dialog before deleting the address");
  }
  click(labels.remove, dialog);
  await eventually(() =>
    expect(container.textContent).toContain(dictionary.accountPage.emptyAddresses),
  );
  expect(commands).toMatchObject([
    { operation: "add", postalAddress: { addressLine1: "Testovací 10", countryCode: "CZ" } },
    {
      addressId,
      operation: "update",
      postalAddress: { addressLine1: "Testovací 20", countryCode: "CZ" },
      revision: 1,
    },
    { addressId, operation: "remove", revision: 2 },
  ]);
  expect(new Set(commands.map((command) => command.operationId)).size).toBe(3);
});
