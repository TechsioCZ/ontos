import {
  CoreSearchStructuredProfileSchema,
  compareCoreSearchText,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredProfile } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import { EffectivePolicyInvalid, discoveryFieldAppliesToGroup } from './effective.ts';
import type { FieldKey, FieldOptions, SearchGroup, SearchOptions } from './schema.ts';

const PRODUCTS = 'PRODUCTS';
const CATEGORIES = 'CATEGORIES';
const CONTENT = 'CONTENT';
const PRODUCT_TITLE = 'PRODUCT_TITLE';
const CATEGORY_TITLE = 'CATEGORY_TITLE';
const CONTENT_TITLE = 'CONTENT_TITLE';
const DESCRIPTION_ROLE = 'd';
const TITLE_ROLE = 't';

const fixedRoles = {
  BRAND_NAME: 'b',
  CATEGORY_DESCRIPTION: DESCRIPTION_ROLE,
  CATEGORY_TITLE: 'c',
  CONTENT_TEXT: DESCRIPTION_ROLE,
  CONTENT_TITLE: TITLE_ROLE,
  PRODUCT_DESCRIPTION: DESCRIPTION_ROLE,
  PRODUCT_TITLE: TITLE_ROLE,
  VARIANT_AXIS_VALUE: 'v',
} satisfies Record<Exclude<FieldKey['kind'], 'ATTRIBUTE'>, string>;

/** The same typed key must be mapped through this function by the document producer. */
export const discoveryFieldRole = (key: FieldKey): string =>
  key.kind === 'ATTRIBUTE'
    ? `a.${key.definitionRef.resourceId.replaceAll('-', '').slice(0, 12)}`
    : fixedRoles[key.kind];
const titleKinds = { [CATEGORIES]: CATEGORY_TITLE, [CONTENT]: CONTENT_TITLE, [PRODUCTS]: PRODUCT_TITLE } as const;
const compareFields =
  (group: SearchGroup) =>
  (left: FieldOptions, right: FieldOptions): number => {
    const titleKind = titleKinds[group];
    if ((left.key.kind === titleKind) !== (right.key.kind === titleKind)) {
      return left.key.kind === titleKind ? -1 : 1;
    }
    return compareCoreSearchText(discoveryFieldRole(left.key), discoveryFieldRole(right.key));
  };

export interface DiscoveryProfileInput {
  /** Owner-attested analyzer identity, independent of the query-time morphology switch. */
  readonly analyzer: CoreSearchStructuredProfile['analyzer'];
  readonly group: SearchGroup;
  readonly language: CoreSearchStructuredProfile['language'];
  /** Fixed owner metric layout for this lane, not the current query's filters or sort. */
  readonly metrics: CoreSearchStructuredProfile['metrics'];
  readonly options: SearchOptions;
}

/**
 * Only field enablement, class and typo eligibility enter from options (R5). No query-time switches. A Category group
 * indexes each word of a connector-joined label token (`Mikiny/svetry`) as Catalog's own search did; a Category or Content
 * group ranks a title that begins with the query first inside its tier, as its owner search did, while its title
 * field is on. A Content group requires its pages' named Products in the reader's Product page (`requiresPageEntries`):
 * a page naming a Product the audience may not see is no candidate of that audience. The Product profile (which
 * indexes Category labels too) has none of these options, so its fingerprint is unchanged.
 */
export const discoveryStructuredProfile = Effect.fn('CommerceSearch.discoveryStructuredProfile')(
  function* discoveryStructuredProfile({ analyzer, group, language, metrics, options }: DiscoveryProfileInput) {
    const fields = options.fields
      .filter(({ enabled, key }) => enabled && discoveryFieldAppliesToGroup(key, group))
      .toSorted(compareFields(group));
    const titleOn = fields.some(({ key }) => key.kind === titleKinds[group]);
    const base = {
      analyzer,
      exactTitle: titleOn,
      formatVersion: 2,
      language,
      metrics,
      roles: fields.map(({ key, typo, weightClass }) => {
        const role = { key: discoveryFieldRole(key), typo, weightClass };
        return group === CATEGORIES && key.kind === CATEGORY_TITLE ? { ...role, connectorWords: true } : role;
      }),
    };
    const titled = group !== PRODUCTS && titleOn ? { ...base, leadingTitle: true } : base;
    // Core accepts an empty Product profile (every text field off, exact codes still match) and rejects
    // duplicate roles (including shortened UUID collisions) and excessive roles.
    return yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema, { onExcessProperty: 'error' })(
      group === CONTENT ? { ...titled, requiresPageEntries: true } : titled,
    ).pipe(Effect.mapError((cause) => new EffectivePolicyInvalid({ cause, reason: 'INVALID_EFFECTIVE_OPTIONS' })));
  },
);

/** Uses Core's canonical profile fingerprint, never a second Commerce encoding or hash implementation. */
export const discoveryProfileFingerprint = Effect.fn('CommerceSearch.discoveryProfileFingerprint')(
  (input: DiscoveryProfileInput) =>
    discoveryStructuredProfile(input).pipe(Effect.map(coreSearchStructuredProfileFingerprint)),
);
