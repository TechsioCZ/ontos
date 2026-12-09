import { Context, Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { HttpApi, HttpApiBuilder } from 'effect/http-api';
import { expect, it } from 'effect-rstest';

import { createRuleActionProblem, createRuleActionSchemaErrorLive } from '../../api/create-rule-action-problems.ts';
import { assortmentApi } from '../../shared/api.ts';
import { CreateRuleActionApi } from '../../shared/apis/create-rule-action.ts';

it.effect('admits transport headers to the action handler but rejects unknown payload fields', () =>
  Effect.gen(function* createRuleRequest() {
    const api = HttpApi.make('AssortmentCreateRuleTransport')
      .addHttpApi(CreateRuleActionApi)
      .annotateMerge(assortmentApi.annotations);
    const handlers = HttpApiBuilder.group(api, 'createRuleAction', (group) =>
      group.handle('execute', () => Effect.fail(createRuleActionProblem.authentication())),
    ).pipe(Layer.provide(createRuleActionSchemaErrorLive));
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(api).pipe(Layer.provide(handlers), Layer.provide(HttpServer.layerServices)),
          { disableLogger: true },
        ),
      ),
      (handler) => Effect.promise(() => handler.dispose()),
    );
    const payload = {
      effect: 'ALLOW',
      provenanceRef: 'local-demo',
      purpose: 'PURCHASE',
      reason: 'Create a sample rule',
      selector: {
        kind: 'PRODUCT',
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: '10000000-0000-4000-8000-000000000001',
          resourceType: 'commerce.catalog.product',
          tenantId: '10000000-0000-4000-8000-000000000002',
        },
      },
      stableCode: 'local-demo-rule',
    };
    const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
    const send = (body: string) =>
      Effect.promise(() =>
        server.handler(
          new Request('http://localhost/assortment/actions/create-rule', {
            body,
            headers: {
              authorization: 'Bearer fixture',
              'content-type': 'application/json',
              'idempotency-key': 'local-demo-rule',
            },
            method: 'POST',
          }),
          Context.empty(),
        ),
      );
    expect((yield* send(yield* encode(payload))).status).toBe(401);
    expect((yield* send(yield* encode({ ...payload, unknownField: true }))).status).toBe(400);
  }),
);
