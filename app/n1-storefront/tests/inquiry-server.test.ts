import { afterEach, beforeEach, expect, rs } from "@rstest/core";
import { it } from "effect-rstest";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { StorefrontConfiguration } from "../src/ontos/config";
import { decodeInquiry } from "../src/ontos/inquiry";
import { persistInquiry } from "../src/ontos/inquiry-server";
import { TEST_ACCESS_TOKEN, ownerFetch, storefrontClient } from "./support/owner-relay";

const config = {
  ...storefrontClient,
  appId: "n1-storefront",
  legalEntityId: "71000000-0000-4000-8000-000000000099",
  shellUrl: "https://shell.example",
  tenantId: "71000000-0000-4000-8000-000000000098",
} satisfies StorefrontConfiguration;
const customer = {
  email: "shopper@example.test",
  locale: "en",
  message: "Please contact me about delivery.",
  name: "Shopper",
  phone: "",
  requestId: "71000000-0000-4000-8000-000000000097",
};
const actionPath = "/work-tasks/work-tasks/actions/submit-storefront-inquiry";
const firstKey = `n1-inquiry-${customer.requestId}`;
const accepted = (
  ref: { resourceId?: string; tenantId?: string } = {},
  requestId = customer.requestId,
) =>
  Response.json({
    requestId,
    taskRef: {
      moduleId: "work.tasks",
      resourceId: "confirmed-inquiry",
      resourceType: "work.tasks.task",
      tenantId: config.tenantId,
      ...ref,
    },
  });
const refused = (
  status: 403 | 409 | 503,
  problem: string,
  code: string,
  extra: Record<string, string | boolean> = {},
) =>
  Response.json(
    {
      _tag: `SubmitStorefrontInquiryAction${problem}Problem`,
      code,
      detail: "The Action was refused.",
      status,
      title: "Action refused",
      type: "https://ontos.dev/problems/action-refused",
      ...extra,
    },
    { status },
  );
const denied = () => refused(403, "Forbidden", "action_permission_denied");
const conflict = (code: string) => refused(409, "Conflict", code);
const alreadyCommitted = () =>
  refused(409, "AlreadyCommitted", "action_already_committed", {
    invocationId: "60000000-0000-4000-8000-000000000001",
    resolution: "REFRESH_GOVERNED_READS",
    retryCommand: false,
  });
const unavailable = () =>
  refused(503, "Unavailable", "work_persistence_unavailable", { retryable: true });

/** Work Tasks as the edge relays it: the one admitted inquiry Action. */
const backend = (...answers: readonly (() => Response)[]) => {
  const calls: Request[] = [];
  let writes = 0;
  const fetch = ownerFetch((request) => {
    const path = new URL(request.url).pathname;
    const answer = path === actionPath ? answers[writes] : undefined;
    if (answer === undefined) {
      throw new Error(`Unexpected inquiry transport call: ${path}`);
    }
    writes += 1;
    return answer();
  }, calls);
  return {
    fetch,
    paths: () => calls.map((call) => new URL(call.url).pathname),
    writes: () => calls.filter((call) => new URL(call.url).pathname === actionPath),
  };
};
const persist = (owner: ReturnType<typeof backend>, input: typeof customer = customer) =>
  decodeInquiry(input).pipe(
    Effect.flatMap(persistInquiry),
    Effect.provideService(FetchHttpClient.Fetch, owner.fetch),
  );

const wireBody = (call: Request | undefined) =>
  Effect.promise(async () => (call === undefined ? "" : await call.text()));

beforeEach(() => {
  rs.stubEnv("ONTOS_STOREFRONT_CLIENT_ID", config.clientId);
  rs.stubEnv("ONTOS_STOREFRONT_CLIENT_SECRET", config.clientSecret);
  rs.stubEnv("ONTOS_STOREFRONT_TENANT_ID", config.tenantId);
  rs.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", config.legalEntityId);
  rs.stubEnv("ONTOS_SHELL_URL", config.shellUrl);
});
afterEach(() => {
  rs.unstubAllEnvs();
});

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect("files the inquiry through the one admitted action with exactly its payload", () =>
    Effect.gen(function* committedInquiry() {
      const owner = backend(accepted);
      const result = yield* persist(owner, { ...customer, name: "  Shopper ", phone: " +420 1 " });
      expect(result).toEqual({ taskId: "confirmed-inquiry" });
      // No Work Tasks read precedes the write: the client is admitted on this action only.
      expect(owner.paths()).toEqual([actionPath]);
      const [write] = owner.writes();
      expect(write?.method).toBe("POST");
      expect(write?.headers.get("authorization")).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
      expect(write?.headers.get("idempotency-key")).toBe(firstKey);
      expect(write?.headers.get("x-correlation-id")).toMatch(/^[\da-f-]{36}$/u);
      const sent: unknown = JSON.parse(yield* wireBody(write));
      // The owner refuses any other field (_tag, priority, command, expectedRevision) with a 400.
      expect(sent).toEqual({
        description: expect.stringContaining("+420 1"),
        storefrontInquiry: {
          email: customer.email,
          kind: "CONTACT",
          message: customer.message,
          name: "Shopper",
          requestId: customer.requestId,
          subject: expect.stringMatching(/\S/u),
        },
        title: expect.stringMatching(/\S/u),
      });
    }),
  );

  suite.effect("reports a refused key as forbidden without another attempt", () =>
    Effect.gen(function* deniedInquiry() {
      const owner = backend(denied);
      const failure = yield* persist(owner).pipe(Effect.flip);
      expect(failure.reason).toBe("forbidden");
      expect(owner.paths()).toEqual([actionPath]);
    }),
  );

  suite.effect("does not resend a request id that already belongs to another submission", () =>
    Effect.gen(function* foreignRequestId() {
      const owner = backend(() => conflict("work_lifecycle_conflict"), accepted);
      const failure = yield* persist(owner).pipe(Effect.flip);
      expect(failure.reason).toBe("unconfirmed");
      expect(owner.writes()).toHaveLength(1);
    }),
  );

  for (const [name, first] of [
    ["an already committed key", alreadyCommitted],
    ["a first-task revision race", () => conflict("work_revision_conflict")],
  ] as const) {
    suite.effect(`resends ${name} once under a new key with the same request id`, () =>
      Effect.gen(function* resentInquiry() {
        const owner = backend(first, () => accepted({ resourceId: "existing-inquiry" }));
        expect(yield* persist(owner)).toEqual({ taskId: "existing-inquiry" });
        // The resend is a second relayed request under its own key.
        expect(owner.paths()).toEqual([actionPath, actionPath]);
        const [original, resent] = owner.writes();
        expect(original?.headers.get("idempotency-key")).toBe(firstKey);
        expect(resent?.headers.get("idempotency-key")).toMatch(
          new RegExp(`^${firstKey}-[\\da-f-]{36}$`, "u"),
        );
        expect(resent?.headers.get("authorization")).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
        const sent = yield* wireBody(original);
        expect(yield* wireBody(resent)).toBe(sent);
        expect(sent).toContain(`"requestId":"${customer.requestId}"`);
      }),
    );
  }

  for (const [name, answer, reason] of [
    // The owner refused both writes, so nothing was saved and the customer may send again.
    ["a repeated revision race", () => conflict("work_revision_conflict"), "unavailable"],
    // A task exists for this key but its reference could not be read back.
    ["a repeated already-committed answer", alreadyCommitted, "unconfirmed"],
  ] as const) {
    suite.effect(`stops after the one resend of ${name}`, () =>
      Effect.gen(function* boundedResend() {
        const owner = backend(answer, answer, accepted);
        const failure = yield* persist(owner).pipe(Effect.flip);
        expect(failure.reason).toBe(reason);
        expect(owner.writes()).toHaveLength(2);
      }),
    );
  }

  suite.effect("never claims non-delivery when the resend of a committed key fails", () =>
    Effect.gen(function* committedThenDenied() {
      const owner = backend(alreadyCommitted, denied);
      const failure = yield* persist(owner).pipe(Effect.flip);
      expect(failure.reason).toBe("unconfirmed");
      expect(owner.writes()).toHaveLength(2);
    }),
  );

  for (const [name, answer] of [
    ["an unavailable owner", unavailable],
    ["a receipt for another tenant", () => accepted({ tenantId: config.legalEntityId })],
    ["a receipt for another request", () => accepted({}, "71000000-0000-4000-8000-000000000001")],
    ["a receipt without a task id", () => accepted({ resourceId: "" })],
    [
      "an approval proposal instead of a saved task",
      () =>
        Response.json(
          {
            _tag: "ActionProposalAccepted",
            expiresAt: "2026-11-08T12:00:00.000Z",
            proposalId: "60000000-0000-4000-8000-000000000001",
          },
          { status: 202 },
        ),
    ],
  ] as const) {
    suite.effect(`keeps ${name} unconfirmed without retrying or inventing a saved task`, () =>
      Effect.gen(function* unconfirmedInquiry() {
        const owner = backend(answer, accepted);
        const failure = yield* persist(owner).pipe(Effect.flip);
        expect(failure.reason).toBe("unconfirmed");
        expect(failure).not.toHaveProperty("taskId");
        expect(owner.writes()).toHaveLength(1);
      }),
    );
  }
});
