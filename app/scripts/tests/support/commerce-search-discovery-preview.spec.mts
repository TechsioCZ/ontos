import { DateTime, Effect, Redacted, Schema } from 'effect';
import type { DiscoveryPreviewAccess } from '../../integration/support/commerce-search-discovery-preview.mts';

const title = (mechanism: string) => ({ field: 'PRODUCT_TITLE', kind: 'text', mechanism });
type Input = Pick<
  DiscoveryPreviewAccess,
  'tenantId' | 'compositionRevision' | 'storefrontAppId' | 'rankingProductIds' | 'productId' | 'hiddenProductId'
>;
export const previewResults = (input: Input) => {
  const side = (...indexes: number[]) => ({
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    productRefs: indexes.map((index) => ({
      moduleId: 'commerce.catalog',
      resourceId: index === 7 ? input.productId : (input.rankingProductIds[index] ?? input.hiddenProductId),
      resourceType: 'commerce.catalog.product',
      tenantId: input.tenantId,
    })),
    total: indexes.length,
  });
  const [first, second] = input.rankingProductIds.slice(1, 3).toSorted();
  const ties = first === input.rankingProductIds[1] && second === input.rankingProductIds[2] ? [1, 2] : [2, 1];
  const comparison = { kind: 'comparison', live: side(0, ...ties, 3, 5), proposed: side(0, ...ties, 3, 4, 5) };
  const visible = { kind: 'comparison', live: side(7), proposed: side(7) };
  const absent = { kind: 'not_in_answer' };
  const explained = {
    kind: 'explanation',
    live: absent,
    proposed: {
      kind: 'in_answer',
      matches: [
        { queryTerms: ['Potah'], reason: title('direct') },
        { queryTerms: ['stolu'], reason: title('synonym') },
      ],
      // The preview staff member may also manage the merchandising rules; none applied to this hit.
      merchandising: { boosts: [], buries: [], clamped: false },
      pinned: false,
      position: 5,
    },
  };
  const unseen = { kind: 'explanation', live: absent, proposed: absent };
  return { comparison, explained, side, unseen, visible };
};
const denied = (operation: string) =>
  Response.json(
    { _tag: `${operation}ForbiddenProblem`, detail: 'Denied', status: 403, title: 'Denied', type: 'about:blank' },
    { headers: { 'content-type': 'application/problem+json' }, status: 403 },
  );
export const previewFixture = (
  input: Input,
  options: {
    readonly answer?: Schema.JsonObject;
    readonly explanations?: readonly [Schema.JsonObject, Schema.JsonObject, Schema.JsonObject] | undefined;
    readonly mode?: string;
    readonly visibility?: Schema.JsonObject;
  } = {},
) => {
  const { mode } = options;
  const { comparison, explained, unseen, visible } = previewResults(input);
  const explanations = options.explanations ?? [explained, unseen, unseen];
  const preview = {
    bearer: Redacted.make('source'),
    hiddenProductId: input.hiddenProductId,
    moduleApiKey: Redacted.make('module'),
    productId: input.productId,
    rankingProductIds: input.rankingProductIds,
    shellBaseUrl: 'https://fixture.invalid/shell-super-app-api',
    signPreviewStaff: () => Effect.succeed(Redacted.make('Bearer staff')),
  };
  const calls: { body: Schema.JsonObject; headers: Headers; path: string }[] = [];
  const delegation = (index: number) =>
    Response.json({
      apiBaseUrl: '/commerce-search-api',
      compositionRevision: input.compositionRevision,
      expiresAt:
        mode === 'expiredGuest' && index === 4
          ? 1
          : DateTime.toEpochSeconds(DateTime.addDuration(DateTime.nowUnsafe(), '5 minutes')),
      token: mode === 'reuse' ? 'same' : `guest-${index}`,
    });
  // Three Explain exchanges follow the eleven comparison calls: staff proof, delegation, Guest answer.
  const explainExchange = (call: number) => {
    const step = (call - 12) % 3;
    const answer = explanations[Math.floor((call - 12) / 3)];
    if (step === 0) {
      return Response.json(`proof-${call}`);
    }
    if (step === 1) {
      return delegation(call);
    }
    if (answer === undefined) {
      throw new Error('Unexpected request');
    }
    return Response.json(answer);
  };
  const reply = (call: number) => {
    switch (call) {
      case 1: {
        return mode === 'denied' ? denied('StaffPreviewAuthorize') : Response.json('proof');
      }
      case 6:
      case 9: {
        return mode === 'secondDenied'
          ? denied('StaffPreviewAuthorize')
          : Response.json(mode === 'sameProof' ? 'proof' : `proof-${call}`);
      }
      case 7:
      case 10:
      case 2:
      case 4: {
        return delegation(call);
      }
      case 3: {
        return Response.json(options.answer ?? comparison);
      }
      case 8: {
        return mode === 'stillDenied' ? denied('GuestPreview') : Response.json(comparison);
      }
      case 11: {
        return Response.json(options.visibility ?? visible);
      }
      case 5: {
        if (mode === 'wrongProblem') {
          return denied('StaffPreviewAuthorize');
        }
        return mode === 'accepted' ? Response.json(comparison) : denied('GuestPreview');
      }
      default: {
        throw new Error('Unexpected request');
      }
    }
  };
  const respond = (request: Request, text: string) => {
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(text);
    calls.push({ body, headers: request.headers, path: new URL(request.url).pathname });
    return calls.length > 11 ? explainExchange(calls.length) : reply(calls.length);
  };
  return { calls, preview, respond };
};
