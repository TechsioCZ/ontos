import {
  actionMayHaveDispatched,
  boundOwnerClient,
  recordActionDispatch,
  withActionDispatch,
  withOwnerOperation,
} from "./owner-operation";
import "server-only";
import { edgeOwnerAccess } from "./edge";
import { randomUUID } from "node:crypto";
import { executeSubmitStorefrontInquiryWithAuthorization } from "@app/work-tasks/clients/submit-storefront-inquiry";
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

/** The storefront's access to Work Tasks through the edge; the client is admitted on no Work Tasks read. */
const inquiryAccess = (config: StorefrontConfiguration) =>
  edgeOwnerAccess(config, "work-tasks").pipe(
    Effect.mapError(() => new InquiryFailure({ reason: "unavailable" })),
  );

const inquiryDispatchFailure = actionMayHaveDispatched.pipe(
  Effect.flatMap((dispatched) =>
    Effect.fail(
      new InquiryFailure({
        reason: dispatched ? "unconfirmed" : "unavailable",
      }),
    ),
  ),
);

/** One `work.tasks.submit-storefront-inquiry` write under the given idempotency key; never repeated here. */
const writeInquiry = (
  config: StorefrontConfiguration,
  payload: SubmitStorefrontInquiryPayload,
  idempotencyKey: string,
) =>
  Effect.gen(function* writeInquiryProgram() {
    const access = yield* inquiryAccess(config);
    const result = yield* executeSubmitStorefrontInquiryWithAuthorization(
      payload,
      access.authorization,
      randomUUID(),
      {
        baseUrl: access.baseUrl,
        idempotencyKey,
        transformClient: (client) => boundOwnerClient(access.relay(client), recordActionDispatch),
      },
    ).pipe(
      Effect.catchTags({
        SubmitStorefrontInquiryActionAlreadyCommittedProblem: () =>
          Effect.fail(new InquiryFailure({ reason: "committed" })),
        // A request id owned by another submission, a reused key with other content: terminal, never resent.
        SubmitStorefrontInquiryActionConflictProblem: (problem) =>
          Effect.fail(
            new InquiryFailure({
              reason: problem.code === "work_revision_conflict" ? "conflict" : "unconfirmed",
            }),
          ),
        SubmitStorefrontInquiryActionForbiddenProblem: () =>
          Effect.fail(new InquiryFailure({ reason: "forbidden" })),
      }),
      Effect.catch((error) =>
        Match.value(error).pipe(
          Match.tag("InquiryFailure", (failure) => Effect.fail(failure)),
          Match.orElse(() => inquiryDispatchFailure),
        ),
      ),
    );
    return yield* confirmInquiryTask(result, config.tenantId, payload.storefrontInquiry.requestId);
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
