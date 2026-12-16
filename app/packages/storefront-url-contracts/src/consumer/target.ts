import { ContentScopeSchema } from '@app/content-contracts/scope';
import { UseKeySchema } from '@app/content-contracts/use';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Match, Option, Schema } from 'effect';
import { isReadonlyArrayNonEmpty } from 'effect/Array';
import type { NonEmptyReadonlyArray } from 'effect/Array';

import type { StorefrontApplicationIdentity } from '../identity.ts';
import { DeepLinkSelectionSchema } from '../selection.ts';
import type { DeepLinkSelection } from '../selection.ts';
import { StorefrontRouteTargetSchema } from '../target.ts';
import type { StorefrontRouteTarget } from '../target.ts';

/** The most references one batch lookup takes: one Search page and a margin (open decision OD7). */
export const BATCH_TARGET_MAXIMUM = 50;

const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

/** Each owner identifier has a Schema of its own, so a Product's is never taken for a Variant's. */
export const ConsumerProductIdSchema = uuid.pipe(Schema.brand('ConsumerProductId'));
export const ConsumerVariantIdSchema = uuid.pipe(Schema.brand('ConsumerVariantId'));
export const ConsumerCategoryIdSchema = uuid.pipe(Schema.brand('ConsumerCategoryId'));
export const ConsumerContentIdSchema = uuid.pipe(Schema.brand('ConsumerContentId'));
const subjectId = uuid.pipe(Schema.brand('ConsumerSubjectId'));

const subjectKindSchema = Schema.Literals(['PRODUCT', 'VARIANT', 'PRODUCT_CATEGORY']);
type SubjectKind = typeof subjectKindSchema.Type;

/**
 * What a consumer asks an address of, on the wire: owner identifiers only. The Tenant is never stated, because it is the
 * application's own; a consumer cannot name another one. `VARIANT` is the exact deep link of one Variant of one Product.
 */
export const ConsumerTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('HOMEPAGE') }),
  Schema.Struct({ kind: Schema.Literal('PRODUCT'), productId: ConsumerProductIdSchema }),
  Schema.Struct({
    kind: Schema.Literal('VARIANT'),
    productId: ConsumerProductIdSchema,
    variantId: ConsumerVariantIdSchema,
  }),
  Schema.Struct({ categoryId: ConsumerCategoryIdSchema, kind: Schema.Literal('PRODUCT_CATEGORY') }),
  Schema.Struct({
    contentId: ConsumerContentIdSchema,
    kind: Schema.Literal('CONTENT'),
    scope: ContentScopeSchema,
    subject: Schema.optionalKey(Schema.Struct({ id: subjectId, kind: subjectKindSchema })),
    useKey: UseKeySchema,
  }),
]);
export type ConsumerTarget = typeof ConsumerTargetSchema.Type;
type ContentTarget = Extract<ConsumerTarget, { kind: 'CONTENT' }>;

/** A target as a route target of the application, and the exact Variant it names where it names one. */
export interface BuiltTarget {
  readonly selection?: DeepLinkSelection;
  readonly target: StorefrontRouteTarget;
}

const CATALOG = 'commerce.catalog';
const resourceTypes = {
  PRODUCT: 'commerce.catalog.product',
  PRODUCT_CATEGORY: 'commerce.catalog.product-category',
  VARIANT: 'commerce.catalog.variant',
} as const satisfies Record<SubjectKind, string>;

const catalogRef = (tenantId: string, kind: SubjectKind, resourceId: string) => ({
  moduleId: CATALOG,
  resourceId,
  resourceType: resourceTypes[kind],
  tenantId,
});

const decodeRouteTarget = Schema.decodeUnknownOption(StorefrontRouteTargetSchema);
const decodeSelection = Schema.decodeUnknownOption(DeepLinkSelectionSchema);

const contentTargetOf = (tenantId: string, content: ContentTarget): Option.Option<StorefrontRouteTarget> => {
  const { subject } = content;
  return decodeRouteTarget({
    contentRef: {
      moduleId: 'commerce.content',
      resourceId: content.contentId,
      resourceType: 'commerce.content.content',
      tenantId,
    },
    kind: 'CONTENT',
    pageUse:
      subject === undefined
        ? { useKey: content.useKey }
        : { subject: catalogRef(tenantId, subject.kind, subject.id), useKey: content.useKey },
    scope: content.scope,
  });
};

const productTargetOf = (tenantId: string, productId: string): Option.Option<StorefrontRouteTarget> =>
  decodeRouteTarget({ kind: 'PRODUCT', productRef: catalogRef(tenantId, 'PRODUCT', productId) });

/**
 * The target in the Tenant of the application, or none when it does not describe an address the application can own. A
 * Variant link has the Product as its target and the Variant as its selection: its canonical is the Product's.
 */
export const routeTargetOf = (
  application: StorefrontApplicationIdentity,
  target: ConsumerTarget,
): Option.Option<BuiltTarget> => {
  const { tenantId } = application;
  return Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: (content) => Option.map(contentTargetOf(tenantId, content), (built) => ({ target: built })),
      HOMEPAGE: () => Option.some({ target: { kind: 'HOMEPAGE' } as const }),
      PRODUCT: ({ productId }) => Option.map(productTargetOf(tenantId, productId), (built) => ({ target: built })),
      PRODUCT_CATEGORY: ({ categoryId }) =>
        Option.map(
          decodeRouteTarget({
            categoryRef: catalogRef(tenantId, 'PRODUCT_CATEGORY', categoryId),
            kind: 'PRODUCT_CATEGORY',
          }),
          (built) => ({ target: built }),
        ),
      VARIANT: ({ productId, variantId }) =>
        Option.all({
          selection: decodeSelection({
            kind: 'EXACT_VARIANT',
            variantRef: catalogRef(tenantId, 'VARIANT', variantId),
          }),
          target: productTargetOf(tenantId, productId),
        }),
    }),
  );
};

const scopeText = ({ scope }: ContentTarget): string =>
  Match.value(scope).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANNEL: ({ channel }) => `channel:${channel}`,
      STOREFRONT: ({ channel, storefrontAppId }) => `storefront:${channel}:${storefrontAppId}`,
      TENANT: () => 'tenant',
    }),
  );

const contentText = (content: ContentTarget): string => {
  const page = [`content:${content.contentId}`, content.useKey, scopeText(content)];
  const { subject } = content;
  return (subject === undefined ? page : [...page, `${subject.kind.toLowerCase()}:${subject.id}`]).join('/');
};

/**
 * The one text of a target, as a batch states it: `product:<id>`, `variant:<productId>:<variantId>`, `category:<id>`,
 * `homepage` and `content:<id>/<useKey>/<scope>[/<kind>:<id>]`. Equal targets have equal text and no two targets share one.
 */
export const encodeTargetReference = (target: ConsumerTarget): string =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: contentText,
      HOMEPAGE: () => 'homepage',
      PRODUCT: ({ productId }) => `product:${productId}`,
      PRODUCT_CATEGORY: ({ categoryId }) => `category:${categoryId}`,
      VARIANT: ({ productId, variantId }) => `variant:${productId}:${variantId}`,
    }),
  );

const id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const patterns = {
  category: new RegExp(`^category:(?<categoryId>${id})$`, 'u'),
  content: new RegExp(
    `^content:(?<contentId>${id})/(?<useKey>[^/]+)/(?<scope>[^/]+)(?:/(?<kind>[a-z_]+):(?<subjectId>${id}))?$`,
    'u',
  ),
  product: new RegExp(`^product:(?<productId>${id})$`, 'u'),
  variant: new RegExp(`^variant:(?<productId>${id}):(?<variantId>${id})$`, 'u'),
} as const;

const decodeTarget = Schema.decodeUnknownOption(ConsumerTargetSchema);
const decodeAppId = Schema.decodeUnknownOption(StorefrontApplicationIdSchema);

const scopeOf = (text: string): Option.Option<ContentTarget['scope']> => {
  const [kind, channel, ...rest] = text.split(':');
  if (text === 'tenant') {
    return Option.some({ kind: 'TENANT' });
  }
  if (kind === 'channel' && rest.length === 0 && (channel === 'B2C' || channel === 'B2B')) {
    return Option.some({ channel, kind: 'CHANNEL' });
  }
  const [appId] = rest;
  if (kind === 'storefront' && rest.length === 1 && (channel === 'B2C' || channel === 'B2B')) {
    return Option.map(decodeAppId(appId), (storefrontAppId) => ({ channel, kind: 'STOREFRONT', storefrontAppId }));
  }
  return Option.none();
};

const subjectKindOf = (text: string): Option.Option<SubjectKind> => {
  if (text === 'product') {
    return Option.some('PRODUCT');
  }
  if (text === 'variant') {
    return Option.some('VARIANT');
  }
  return text === 'product_category' ? Option.some('PRODUCT_CATEGORY') : Option.none();
};

interface ContentGroups {
  readonly contentId?: string;
  readonly kind?: string;
  readonly scope?: string;
  readonly subjectId?: string;
  readonly useKey?: string;
}

const contentOfReference = (page: ContentGroups): Option.Option<ConsumerTarget> => {
  const scope = scopeOf(page.scope ?? '');
  if (Option.isNone(scope)) {
    return Option.none();
  }
  const base = { contentId: page.contentId, kind: 'CONTENT', scope: scope.value, useKey: page.useKey };
  if (page.kind === undefined) {
    return decodeTarget(base);
  }
  const kind = subjectKindOf(page.kind);
  return Option.isNone(kind)
    ? Option.none()
    : decodeTarget({ ...base, subject: { id: page.subjectId, kind: kind.value } });
};

/** The target one reference text names, or none: anything but exactly one canonical spelling names none. */
export const decodeTargetReference = (text: string): Option.Option<ConsumerTarget> => {
  if (text === 'homepage') {
    return decodeTarget({ kind: 'HOMEPAGE' });
  }
  const product = patterns.product.exec(text)?.groups;
  if (product !== undefined) {
    return decodeTarget({ kind: 'PRODUCT', productId: product['productId'] });
  }
  const variantLink = patterns.variant.exec(text)?.groups;
  if (variantLink !== undefined) {
    return decodeTarget({ kind: 'VARIANT', productId: variantLink['productId'], variantId: variantLink['variantId'] });
  }
  const category = patterns.category.exec(text)?.groups;
  if (category !== undefined) {
    return decodeTarget({ categoryId: category['categoryId'], kind: 'PRODUCT_CATEGORY' });
  }
  const page = patterns.content.exec(text)?.groups;
  return page === undefined
    ? Option.none()
    : contentOfReference(page).pipe(Option.filter((target) => encodeTargetReference(target) === text));
};

/** The targets of a batch in the order given: at least one, no more than the bound, none twice. */
export const decodeBatchReferences = (
  texts: readonly string[],
): Option.Option<NonEmptyReadonlyArray<ConsumerTarget>> => {
  if (texts.length > BATCH_TARGET_MAXIMUM || new Set(texts).size !== texts.length) {
    return Option.none();
  }
  return Option.flatMap(Option.all(texts.map(decodeTargetReference)), (targets) =>
    isReadonlyArrayNonEmpty(targets) ? Option.some(targets) : Option.none(),
  );
};
