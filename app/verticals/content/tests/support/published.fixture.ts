import { ContentChangesResponseSchema } from '@app/content-contracts/content-changes';
import type { ContentKind } from '@app/content-contracts/content';
import { PublishedContentResponseSchema } from '@app/content-contracts/published-content';
import { PublishedContentSetResponseSchema } from '@app/content-contracts/published-content-set';
import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../shared/action-contracts.ts';
import { acceptedBody, mountContent } from './production-http.fixture.ts';
import type { ContentTenant } from './production-http.fixture.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities } from './roles.fixture.ts';

type Principal = ContentTenant['manager'];
export type Target =
  | { readonly kind: 'TENANT' }
  | { readonly channel: 'B2B' | 'B2C'; readonly kind: 'CHANNEL' }
  | { readonly channel: 'B2B' | 'B2C'; readonly kind: 'STOREFRONT'; readonly storefrontAppId: string };

export interface Variant {
  readonly contentId: string;
  readonly variantId: string;
}

export interface VariantOptions {
  readonly contentId?: string;
  readonly language?: string;
  readonly scope?: Target;
  readonly subject?: Schema.Json;
}

export interface UseOptions {
  readonly language?: string;
  readonly subject?: Schema.Json;
  readonly target?: Target;
  readonly useKey?: string;
}

export const asJson = <Value>(value: Value) => Schema.decodeUnknownSync(Schema.Json)(value);

const reference = (tenantId: string, resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.content',
  resourceId,
  resourceType,
  tenantId,
});

/**
 * One Tenant over the production HTTP assembly, with real SpiceDB decisions and native PostgreSQL: an editor holding
 * every Content capability, and a storefront client that holds nothing but Core's workload binding. Everything is
 * written through the public Actions, except an external host decision, whose Action does not exist yet.
 */
export const publishedTenant = Effect.fnUntraced(function* publishedTenant(
  makeRuntime: Parameters<typeof mountContent>[0],
) {
  const content = yield* mountContent(makeRuntime);
  const { administrator, fixture, makeWorkload, post, read } = content;
  const { manager: editor, reader: storefront, tenantId } = fixture;
  yield* grantContentCapabilities(fixture, [{ capabilityKeys: CONTENT_CAPABILITIES, principalId: editor.principalId }]);
  yield* makeWorkload(storefront, 'commerce.storefront-client');

  const newVariant = Effect.fnUntraced(function* newVariant(kind: ContentKind, options: VariantOptions = {}) {
    const { language = 'cs', scope = { kind: 'TENANT' }, subject } = options;
    const named = { internalName: `${kind} ${randomUUID()}`, kind };
    const contentId =
      options.contentId ??
      (yield* acceptedBody(
        CreateContentResultSchema,
        yield* post(editor, 'create-content', asJson(subject === undefined ? named : { ...named, subject })),
      )).contentId;
    const created = yield* post(editor, 'create-variant', asJson({ contentId, language, scope }));
    return { contentId, variantId: (yield* acceptedBody(CreateVariantResultSchema, created)).variantId };
  });

  const save = Effect.fnUntraced(function* save<Document>(
    variant: Variant,
    document: Document,
    expectedHeadRevisionId?: string,
    editorialNote?: string,
  ) {
    const { contentId, variantId } = variant;
    const first = { contentId, document, variantId };
    const based = expectedHeadRevisionId === undefined ? first : { ...first, expectedHeadRevisionId };
    const payload = editorialNote === undefined ? based : { ...based, editorialNote };
    const saved = yield* post(editor, 'save-revision', asJson(payload));
    return (yield* acceptedBody(SaveRevisionResultSchema, saved)).revisionId;
  });

  const publish = Effect.fnUntraced(function* publish(
    { contentId, variantId }: Variant,
    revisionId: string,
    expectedPublicationVersion = 0,
  ) {
    const response = yield* post(editor, 'publish-revision', {
      contentId,
      expectedPublicationVersion,
      revisionId,
      variantId,
    });
    return yield* acceptedBody(PublishRevisionResultSchema, response);
  });

  const withdraw = Effect.fnUntraced(function* withdraw(
    { contentId, variantId }: Variant,
    expectedPublicationVersion = 1,
  ) {
    const response = yield* post(editor, 'withdraw-publication', { contentId, expectedPublicationVersion, variantId });
    expect(response.status, response.text).toBe(200);
  });

  /** A variant with one saved and published revision of this document. */
  const publishedVariant = Effect.fnUntraced(function* publishedVariant<Document>(
    kind: ContentKind,
    document: Document,
    options: VariantOptions = {},
  ) {
    const variant = yield* newVariant(kind, options);
    const revisionId = yield* save(variant, document);
    yield* publish(variant, revisionId);
    return { ...variant, revisionId };
  });

  /** Determines `choice` for a use; the variant to show, or `NONE` or `UNSET`. */
  const select = Effect.fnUntraced(function* select(
    choice: Variant | 'NONE' | 'UNSET',
    options: UseOptions & { readonly expectedVersion?: number } = {},
  ) {
    const { expectedVersion = 0, language = 'cs', subject, target = { kind: 'TENANT' }, useKey = 'about-us' } = options;
    const stated = {
      expectedVersion,
      language,
      target,
      use: subject === undefined ? { useKey } : { subject, useKey },
    };
    const payload =
      choice === 'NONE' || choice === 'UNSET'
        ? { ...stated, choice }
        : { ...stated, choice: 'VARIANT', variantId: choice.variantId };
    const response = yield* post(editor, 'change-selection', asJson(payload));
    return (yield* acceptedBody(ChangeSelectionResultSchema, response)).version;
  });

  const askPublished = <Input>(input: Input, principal: Principal = storefront) =>
    read(principal, 'published-content', asJson(input));
  const published = <Input>(input: Input, principal?: Principal) =>
    askPublished(input, principal).pipe(
      Effect.flatMap((response) => acceptedBody(PublishedContentResponseSchema, response)),
    );
  /** What the Tenant context shows for one use, as the storefront client reads it. */
  const shown = ({ language = 'cs', subject, useKey = 'about-us' }: UseOptions = {}) =>
    published({ context: {}, language, use: subject === undefined ? { useKey } : { subject, useKey } });

  const askSet = <Input>(input: Input, principal: Principal = storefront) =>
    read(principal, 'published-content-set', asJson(input));
  const set = <Input>(input: Input, principal?: Principal) =>
    askSet(input, principal).pipe(
      Effect.flatMap((response) => acceptedBody(PublishedContentSetResponseSchema, response)),
    );
  const askChanges = <Input>(input: Input, principal: Principal = storefront) =>
    read(principal, 'content-changes', asJson(input));
  const changes = <Input>(input: Input, principal?: Principal) =>
    askChanges(input, principal).pipe(
      Effect.flatMap((response) => acceptedBody(ContentChangesResponseSchema, response)),
    );

  /**
   * One host decision with its feed entry, written as the administrator in one statement: the Action that decides
   * hosts is not built yet, so this stands in for it and proves nothing about its permission or signal.
   */
  const decideHost = (host: string, allowed: boolean) =>
    administrator`with decided as (
        insert into content.external_host (tenant_id, host, allowed) values (${tenantId}, ${host}, ${allowed})
        on conflict (tenant_id, host)
        do update set allowed = excluded.allowed, version = content.external_host.version + 1
        returning host
      ), counted as (
        insert into content.change_position (tenant_id, position) values (${tenantId}, 1)
        on conflict (tenant_id) do update set position = content.change_position.position + 1
        returning position
      )
      insert into content.content_change (tenant_id, position, kind, host)
      select ${tenantId}, counted.position, 'EXTERNAL_DOMAIN_CHANGED', decided.host from counted, decided`.pipe(
      Effect.asVoid,
      Effect.orDie,
    );

  /** Ends the storefront client's workload binding, as an operator revoking the client does. */
  const endStorefrontClient = administrator`update core.access_workload_bindings
      set status = 'revoked', revoked_at = now()
      where tenant_id = ${tenantId} and principal_id = ${storefront.principalId}`.pipe(Effect.asVoid, Effect.orDie);

  return {
    ...content,
    askChanges,
    askPublished,
    askSet,
    changes,
    contentRef: (contentId: string) => reference(tenantId, 'commerce.content.content', contentId),
    decideHost,
    editor,
    endStorefrontClient,
    newVariant,
    publish,
    published,
    publishedVariant,
    save,
    select,
    set,
    shown,
    storefront,
    tenantId,
    variantRef: (variantId: string) => reference(tenantId, 'commerce.content.content-variant', variantId),
    withdraw,
  };
});

export type PublishedTenant = Effect.Success<ReturnType<typeof publishedTenant>>;
