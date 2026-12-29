import { Effect, Layer, Option, Ref } from 'effect';
import type { HttpClient } from 'effect/http';

import { cartBffPortLayer, CartPortEnvironment } from '../../src/cart/cart-bff-port.ts';
import { memoryLabelStore } from '../../src/cart/cart-line-labels.ts';
import type { LineLabelStore } from '../../src/cart/cart-line-labels.ts';

/** What a test states of the page the Cart port runs in; what it states not is as a page that has just loaded. */
export interface PagePorts {
  readonly labels?: LineLabelStore;
  readonly subject?: string;
  /** The anti-forgery token the page already holds; none makes the port ask the backend for one. */
  readonly token?: string;
}

/** The Cart port over a scripted network, in a page as `ports` states it. */
export const portLayerOver = (network: Layer.Layer<HttpClient.HttpClient>, ports: PagePorts = {}) =>
  cartBffPortLayer.pipe(
    Layer.provide(
      Layer.merge(
        network,
        Layer.effect(
          CartPortEnvironment,
          Effect.gen(function* makeEnvironment() {
            return {
              labels: ports.labels ?? memoryLabelStore(),
              origin: 'https://shop.example.test',
              subject: yield* Ref.make(Option.fromUndefinedOr(ports.subject)),
              token: yield* Ref.make(Option.fromUndefinedOr(ports.token)),
            };
          }),
        ),
      ),
    ),
  );
