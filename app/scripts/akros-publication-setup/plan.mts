import { Effect, Option, Record, Schema } from 'effect';
import type { AkrosManifest } from '../akros-catalog-import/manifest.mts';
import type { ListingGroup } from '../../verticals/catalog/shared/domain/listing-group-contract.ts';
import type { ListingGroupsResponse } from '../../verticals/catalog/shared/apis/listing-groups.ts';
import type { ProductPageItem } from '../../verticals/catalog/shared/apis/product-page.ts';
import type { ListProductCategoriesResponseSchema } from '../../verticals/catalog/shared/apis/list-product-categories.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import type { GovernDiscoveryAuthorityPayload } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';

export class PublicationFailure extends Schema.TaggedError<PublicationFailure>()('PublicationFailure', {
  reason: Schema.String,
}) {}
export const failure = (reason: string) => new PublicationFailure({ reason });
export const reason = 'Approve the imported storefront listing manifest for guest display';
export interface Selection {
  readonly catalogLocale: string;
  readonly effectiveFrom: string;
  readonly language: string;
  readonly productAddresses: boolean;
}
export interface Address {
  readonly kind: 'PRODUCT' | 'PRODUCT_CATEGORY';
  readonly resourceId: string;
  readonly slug: string;
}
export interface Snapshot {
  readonly branches: ReadonlyMap<string, ListingGroupsResponse['branches'][number]>;
  readonly categories: ReadonlyMap<string, (typeof ListProductCategoriesResponseSchema.Type.categories)[number]>;
  readonly groups: ReadonlyMap<string, ListingGroup>;
  readonly knownIdentities: ReadonlySet<string>;
  readonly products: ReadonlyMap<string, ProductPageItem>;
}

type Change = (typeof GovernDiscoveryAuthorityPayloadSchema.Encoded.changes)[number];
export interface Step {
  alreadySet: number;
  blocked: number;
  readonly examples: string[];
  readonly reasons: Map<string, number>;
  toSet: number;
  unverified: number;
}
export const step = (): Step => ({
  alreadySet: 0,
  blocked: 0,
  examples: [],
  reasons: new Map<string, number>(),
  toSet: 0,
  unverified: 0,
});
export const record = (
  report: Step,
  state: 'alreadySet' | 'toSet' | 'blocked' | 'unverified',
  id: string,
  why?: string,
) => {
  report[state] += 1;
  if (why !== undefined) {
    report.reasons.set(why, (report.reasons.get(why) ?? 0) + 1);
  }
  if (report[state] <= 3) {
    const suffix = why === undefined ? '' : ` (${why})`;
    report.examples.push(`${state}: ${id}${suffix}`);
  }
};

export const validateManifest = (manifest: AkrosManifest, apply: boolean) => {
  if (manifest.dryRun && apply) {
    return Effect.fail(failure('Import the listings first; a dry-run manifest contains provisional IDs'));
  }
  const ids = manifest.groups.map(({ groupId }) => groupId);
  const categories = manifest.categories.map(({ categoryId }) => categoryId);
  const variants = manifest.groups.flatMap(({ members }) => members.map(({ variantId }) => variantId));
  const unresolved = new Set(manifest.unresolved.map(({ groupId }) => groupId));
  if (
    [ids, categories, variants].some((values) => new Set(values).size !== values.length) ||
    ids.some((id) => unresolved.has(id))
  ) {
    return Effect.fail(failure('Manifest contains duplicate or unresolved targets'));
  }
  return Effect.void;
};

const matches = (group: AkrosManifest['groups'][number], current: ListingGroup | undefined, locale: string) => {
  const text = group.localized.find((row) => row.locale === locale);
  return (
    current !== undefined &&
    !current.retired &&
    text !== undefined &&
    current.localized.some((row) => row.locale === locale && row.name === text.name && row.slug === text.slug) &&
    current.members.length === group.members.length &&
    current.members.every((member, index) => {
      const target = group.members[index];
      return (
        target?.memberId === member.memberId &&
        target.productId === member.productId &&
        target.variantId === member.variantId
      );
    }) &&
    current.categoryIds.length === group.categoryIds.length &&
    current.categoryIds.every((id, index) => id === group.categoryIds[index])
  );
};

/** A missing DISPLAY projection is not proof of an absent head. Only revision-zero creates are attempted. */
export const planCatalog = Effect.fn('Publication.planCatalog')(function* plan(
  manifest: AkrosManifest,
  selection: Selection,
  current: Snapshot,
) {
  const { tenantId } = manifest;
  const { catalogLocale: locale, effectiveFrom, language } = selection;
  const steps = {
    category: step(),
    description: step(),
    groups: step(),
    members: step(),
    productAddress: step(),
    sku: step(),
  };
  const addresses: Address[] = [];
  const readyVariants = new Set<string>();
  const categories = new Map(manifest.categories.map((row) => [row.categoryId, row]));
  const selected = new Set<string>();
  const paths: string[][] = [];
  const productGroups = new Map<string, Set<string>>();
  for (const { groupId, members } of manifest.groups) {
    for (const { productId } of members) {
      const groups = productGroups.get(productId) ?? new Set<string>();
      groups.add(groupId);
      productGroups.set(productId, groups);
    }
  }
  const grants: Change[][] = [];
  const grant = (
    field: 'SKU' | 'VARIANT_DESCRIPTION' | 'CATEGORY_IDENTITY' | 'CATEGORY_LABEL',
    resourceId: string,
  ): Change => {
    const variant = field === 'SKU' || field === 'VARIANT_DESCRIPTION';
    return {
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          field,
          resourceId,
          resourceType: variant ? 'commerce.catalog.variant' : 'commerce.catalog.product-category',
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
          ...Record.getSomes({
            language:
              field === 'CATEGORY_LABEL' || field === 'VARIANT_DESCRIPTION' ? Option.some(locale) : Option.none(),
            memberVariantId: variant ? Option.some(resourceId) : Option.none(),
          }),
        },
        use: 'DISPLAY',
      },
      evidenceRefs: [`listing-manifest:${resourceId}`],
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    };
  };
  for (const row of manifest.unresolved) {
    record(steps.groups, 'blocked', row.groupId, 'Unresolved import selection');
  }
  type Group = AkrosManifest['groups'][number];
  const showVariant = (variantId: string, variant: ProductPageItem['variants'][number]) => {
    if (variant.sku !== undefined) {
      record(steps.sku, variant.displaySku === variant.sku ? 'alreadySet' : 'toSet', variantId);
      if (variant.displaySku !== variant.sku) {
        grants.push([grant('SKU', variantId)]);
      }
    }
    if (
      variant.localized.kind === 'PRESENT' &&
      variant.localized.locale === locale &&
      variant.localized.description !== undefined
    ) {
      const displayed = variant.displayDescription === variant.localized.description;
      record(steps.description, displayed ? 'alreadySet' : 'toSet', variantId);
      if (!displayed) {
        grants.push([grant('VARIANT_DESCRIPTION', variantId)]);
      }
    }
  };
  const planMember = ({ productId, variantId }: Group['members'][number], ready: Set<string>) => {
    const product = current.products.get(productId);
    const variant = product?.variants.find((row) => row.variantRef.resourceId === variantId);
    if (
      product === undefined ||
      product.productRef.tenantId !== tenantId ||
      product.lifecycle !== 'ACTIVE' ||
      variant?.lifecycle !== 'ACTIVE' ||
      variant.variantRef.tenantId !== tenantId
    ) {
      record(steps.members, 'blocked', variantId, 'Missing or inactive Product or Variant');
      return;
    }
    if (product.localized.kind !== 'PRESENT' || product.localized.locale !== locale) {
      record(steps.members, 'blocked', variantId, 'Missing localized Product name');
      return;
    }
    if (product.catalogReady !== true) {
      record(steps.members, 'blocked', variantId, 'Product not Catalog ready');
      return;
    }
    ready.add(productId);
    readyVariants.add(variantId);
    record(steps.members, 'alreadySet', variantId);
    showVariant(variantId, variant);
  };
  const planPaths = (group: Group) => {
    for (const direct of group.categoryIds) {
      const path = new Set<string>();
      let id: string | undefined = direct;
      while (id !== undefined && !selected.has(id)) {
        const source = categories.get(id);
        const owner = current.categories.get(id);
        const label = source?.labels.find((row) => row.language === language && row.locale === locale);
        const shown = current.branches.get(id);
        if (
          path.has(id) ||
          source === undefined ||
          label === undefined ||
          owner?.lifecycleState !== 'ACTIVE' ||
          Option.getOrUndefined(owner.parentCategoryId) !== source.parentId ||
          (shown !== undefined && (shown.name !== label.name || shown.parentId !== source.parentId))
        ) {
          record(steps.category, 'blocked', direct, 'Missing, stale or unapproved ancestor or conflicting label');
          path.clear();
          break;
        }
        path.add(id);
        id = source.parentId;
      }
      if (path.size > 0) {
        paths.push([...path]);
      }
      for (const member of path) {
        selected.add(member);
      }
    }
  };
  const planGroup = (group: Group) => {
    const text = group.localized.find((row) => row.language === language && row.locale === locale);
    if (text === undefined || !matches(group, current.groups.get(group.groupId), locale)) {
      record(steps.groups, 'blocked', group.groupId, 'Missing translation or stale listing; re-import');
      return;
    }
    record(steps.groups, 'alreadySet', group.groupId);
    const ready = new Set<string>();
    for (const member of group.members) {
      planMember(member, ready);
    }
    if (ready.size === 0) {
      return;
    }
    if (selection.productAddresses) {
      const [id] = ready;
      if (id !== undefined && group.members.every((row) => row.productId === id) && productGroups.get(id)?.size === 1) {
        addresses.push({ kind: 'PRODUCT', resourceId: id, slug: text.slug });
      } else {
        record(steps.productAddress, 'blocked', group.groupId, 'No one-to-one Product address');
      }
    }
    planPaths(group);
  };
  for (const group of manifest.groups) {
    planGroup(group);
  }
  // A partial path is invisible to the published read. Commit every new leg together, so
  // a rerun after an interruption can observe the entire path and won't try to create it twice.
  for (const path of paths) {
    const decisions: Change[] = [];
    for (const resourceId of path) {
      const label = categories
        .get(resourceId)
        ?.labels.find((row) => row.language === language && row.locale === locale);
      if (label === undefined) {
        return yield* failure('Missing selected category label');
      }
      addresses.push({ kind: 'PRODUCT_CATEGORY', resourceId, slug: label.slug });
      const shown = current.branches.has(resourceId);
      record(steps.category, shown ? 'alreadySet' : 'toSet', resourceId);
      if (!shown) {
        decisions.push(
          ...(current.knownIdentities.has(resourceId) ? [] : [grant('CATEGORY_IDENTITY', resourceId)]),
          grant('CATEGORY_LABEL', resourceId),
          {
            decision: {
              label: label.name,
              locale,
              resourceId,
              resourceType: 'commerce.catalog.product-category',
              revision: 1,
              state: 'APPROVED',
              tenantId,
            },
            expectedRevision: 0,
            kind: 'LOCALIZED_LABEL',
          },
        );
      }
    }
    if (decisions.length > 50) {
      return yield* failure('A category branch exceeds one atomic owner batch');
    }
    if (decisions.length > 0) {
      grants.push(decisions);
    }
  }
  const batches: GovernDiscoveryAuthorityPayload[] = [];
  let changes: Change[] = [];
  const batch = () =>
    Schema.decodeUnknownEffect(GovernDiscoveryAuthorityPayloadSchema)({ changes, reason }).pipe(
      Effect.mapError(() => failure('Invalid locale, label or approval effective instant')),
    );
  for (const change of grants) {
    if (changes.length + change.length > 50) {
      batches.push(yield* batch());
      changes = [];
    }
    changes.push(...change);
  }
  if (changes.length > 0) {
    batches.push(yield* batch());
  }
  return { addresses, batches, readyVariants, steps };
});
