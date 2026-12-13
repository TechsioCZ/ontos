import {
  actionMayHaveDispatched,
  boundOwnerClient,
  recordActionDispatch,
  withActionDispatch,
  withOwnerOperation,
} from "./owner-operation";
import "server-only";
import { storefrontRoute } from "./edge";
import type { SubmitStorefrontInquiryPayload } from "@app/work-tasks/contracts/submit-storefront-inquiry";
import { Effect, Match, Schema } from "effect";
import type { StorefrontConfiguration } from "./config";
import { readConfiguration } from "./config";
import type { Inquiry, InquiryProduct } from "./inquiry";
import {
  confirmInquiryTask,
  InquiryFailure,
  resolveInquiryProduct,
  sendInquiry,
} from "./inquiry-model";
import { loadCatalog } from "./catalog";

const inquiryDispatchFailure = actionMayHaveDispatched.pipe(
  Effect.flatMap((dispatched) =>
    Effect.fail(
      new InquiryFailure({
        reason: dispatched ? "unconfirmed" : "unavailable",
      }),
    ),
  ),
);

/** The edge's acknowledgement of an inquiry: which task holds it. */
const InquiryReceiptSchema = Schema.Struct({ requestId: Schema.String, taskId: Schema.String });

/** The edge's refusal of a filed inquiry, by the problem it declares. */
const inquiryRefusal = (code: string | undefined) =>
  Match.value(code).pipe(
    Match.when("ACTION_ALREADY_COMMITTED", () =>
      Effect.fail(new InquiryFailure({ reason: "committed" })),
    ),
    Match.when("ACTION_PERMISSION_DENIED", () =>
      Effect.fail(new InquiryFailure({ reason: "forbidden" })),
    ),
    Match.when("ACTION_REVISION_CONFLICT", () =>
      Effect.fail(new InquiryFailure({ reason: "conflict" })),
    ),
    // Only an unconfirmed commit leaves the filing in doubt; every other refusal of the edge forwarded nothing.
    Match.when("ACTION_COMMIT_UNCONFIRMED", () =>
      Effect.fail(new InquiryFailure({ reason: "unconfirmed" })),
    ),
    Match.orElse(() => Effect.fail(new InquiryFailure({ reason: "unavailable" }))),
  );

/** One inquiry through the governed `POST /storefront/v1/inquiries` under the given idempotency key; never repeated here. */
const writeInquiry = (
  config: StorefrontConfiguration,
  payload: SubmitStorefrontInquiryPayload,
  idempotencyKey: string,
) =>
  Effect.gen(function* writeInquiryProgram() {
    const { storefrontInquiry, ...task } = payload;
    const receipt = yield* storefrontRoute(
      config,
      {
        body: { ...task, inquiry: storefrontInquiry },
        idempotencyKey,
        method: "POST",
        path: "/inquiries",
      },
      InquiryReceiptSchema,
      (client) => boundOwnerClient(client, recordActionDispatch),
    ).pipe(
      Effect.catch((error) =>
        Match.value(error).pipe(
          Match.tag("StorefrontRouteRefusal", (refusal) => inquiryRefusal(refusal.code)),
          Match.orElse(() => inquiryDispatchFailure),
        ),
      ),
    );
    return yield* confirmInquiryTask(receipt, storefrontInquiry.requestId);
  });

/** The same market-scoped public catalog backs prefill and fresh pre-write identity verification. */
export const readInquiryProduct = (locale: string, selector: InquiryProduct) =>
  loadCatalog(locale, { productId: selector.productId }).pipe(
    Effect.flatMap((catalog) =>
      catalog.configured
        ? resolveInquiryProduct(selector, catalog.details)
        : Effect.fail(new InquiryFailure({ reason: "unavailable" })),
    ),
    Effect.mapError((problem) =>
      Schema.is(InquiryFailure)(problem) ? problem : new InquiryFailure({ reason: "unavailable" }),
    ),
  );

export const persistInquiry = (inquiry: Inquiry) =>
  withActionDispatch(
    withOwnerOperation(
      Effect.gen(function* persistInquiryProgram() {
        const config = yield* readConfiguration(process.env).pipe(
          Effect.mapError(() => new InquiryFailure({ reason: "unavailable" })),
        );
        return yield* sendInquiry(inquiry, {
          product: (selector) => readInquiryProduct(inquiry.locale, selector),
          submit: (payload, idempotencyKey) => writeInquiry(config, payload, idempotencyKey),
        });
      }),
    ).pipe(
      Effect.catchTags({
        OperationError: () => inquiryDispatchFailure,
        SchemaError: () => Effect.fail(new InquiryFailure({ reason: "unavailable" })),
      }),
    ),
  );
