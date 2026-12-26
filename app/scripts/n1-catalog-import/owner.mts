import { Effect, Schema } from 'effect';
import { v5 } from 'uuid';
import type { SeedClient } from '../demo/seed-client.mts';

export const catalogModule = 'commerce.catalog';
export interface Shop {
  readonly currency: string;
  readonly legalEntityId: string;
  readonly namespace: string;
  readonly tenantId: string;
}
export const identity = ({ currency, legalEntityId, namespace, tenantId }: Shop) => {
  const source = { issuerId: 'demo.merchandise', recordNamespace: namespace, routeScope: legalEntityId };
  const correlation = (recordId: string) => ({ ...source, mappingRevision: '1', recordId });
  const id = (key: string) => v5(`${namespace}-merchandise:${key}`, tenantId);
  const reason = `${namespace}: migration from Merchandise`;
  const ref = <const M extends string, const T extends string>(moduleId: M, resourceType: T, resourceId: string) => ({
    moduleId,
    resourceId,
    resourceType,
    tenantId,
  });
  const variant = (key: string) => ref(catalogModule, 'commerce.catalog.variant', id(`variant:${key}`));
  const product = (resourceId: string) => ref(catalogModule, 'commerce.catalog.product', resourceId);
  const unit = (resourceId: string) => ref(catalogModule, 'commerce.catalog.product-unit', resourceId);
  return { correlation, currency, id, legalEntityId, namespace, product, reason, ref, source, tenantId, unit, variant };
};
export interface Selection {
  readonly productRef: ReturnType<Owners['product']>;
  readonly variantRef: ReturnType<Owners['variant']>;
}
export class ImportError extends Schema.TaggedError<ImportError>()('CatalogImportError', { reason: Schema.String }) {}
export const fail = (message: string) => new ImportError({ reason: message });

type Caller = Pick<SeedClient, 'call'>;
export const owners = (tenant: Caller, company: Caller, apply: boolean, shop: Shop) => {
  const actions = new Map<string, number>();
  // Serial owner calls, including preflight and category writes, share the same admission budget.
  const calls = { pauses: 0, reads: 0, sent: 0 };
  const admit = Effect.suspend(() => {
    calls.sent += 1;
    if (calls.sent > 1 && (calls.sent - 1) % 100 === 0) {
      calls.pauses += 1;
      return Effect.sleep('1 second');
    }
    return Effect.void;
  });
  const read = <P extends Schema.Top, R extends Schema.Top>(
    audience: string,
    slug: string,
    request: P,
    input: P['Encoded'],
    response: R,
  ) =>
    Effect.gen(function* readOwner() {
      const client =
        audience === 'merchandise' ||
        (audience === 'pricing' && slug !== 'current-supported-currencies') ||
        slug === 'sku-lookup' ||
        slug === 'catalog-media-current' ||
        slug === 'catalog-variant-on-hand-page'
          ? company
          : tenant;
      const wire = Schema.toEncoded(request);
      const payload = yield* Schema.decodeUnknownEffect(wire)(input);
      calls.reads += 1;
      yield* admit;
      return yield* client.call(audience, `/reads/${slug}`, wire, payload, Schema.toEncoded(response));
    }).pipe(Effect.mapError((problem) => fail(`${audience}/${slug}: ${problem._tag}`)));
  const write = <P extends Schema.Top, R extends Schema.Top>(
    audience: string,
    slug: string,
    request: P,
    input: P['Encoded'],
    response: R,
  ) =>
    Effect.gen(function* ownerAction() {
      const wire = Schema.toEncoded(request);
      const payload = yield* Schema.decodeUnknownEffect(wire)(input);
      const path = `/${audience}/actions/${slug}`;
      actions.set(path, (actions.get(path) ?? 0) + 1);
      if (!apply) {
        return yield* Effect.void;
      }
      yield* admit;
      const client = audience === 'pricing' ? company : tenant;
      return yield* client.call(audience, path, wire, payload, Schema.toEncoded(response), true);
    }).pipe(Effect.mapError((problem) => fail(`${audience}/${slug}: ${problem._tag}`)));
  return { ...identity(shop), actions, apply, calls, read, write };
};
export type Owners = ReturnType<typeof owners>;
