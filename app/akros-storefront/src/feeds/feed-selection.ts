import {
  FEED_RUN_BODY_BYTES,
  MAX_FEED_PROBLEMS,
} from "@app/merchandise-storefront-contracts/feed-settings";
import type {
  FeedProblemReason,
  FeedRunSchema,
  StorefrontFeedRunRequestSchema,
  FeedSettings,
} from "@app/merchandise-storefront-contracts/feed-settings";
import { Result } from "effect";
import type { FeedItem, FeedOffer } from "./catalog-walk";

/** The report of one run as it is sent to OntOS. */
export type FeedRunReport = typeof FeedRunSchema.Encoded;
type Problem = FeedRunReport["problems"][number];

type FeedRunRequest = typeof StorefrontFeedRunRequestSchema.Encoded;

/** Keep counts and diagnostics intact. Only the ordered sample of offers may be shortened. */
export const feedRunRequest = ({ feed, marketId, run }: FeedRunRequest): FeedRunRequest => {
  const problems: Problem[] = [];
  const request = { feed, marketId, run: { ...run, problems } };
  let remaining = FEED_RUN_BODY_BYTES - Buffer.byteLength(JSON.stringify(request));
  for (const problem of run.problems) {
    // The empty envelope already paid for both brackets, but not the commas.
    remaining -= Buffer.byteLength(JSON.stringify(problem)) + (problems.length === 0 ? 0 : 1);
    if (remaining < 0) {
      break;
    }
    problems.push(problem);
  }
  return request;
};

const problemOf = (offer: FeedOffer, reason: FeedProblemReason): Problem => {
  const problem = {
    // OntOS stores no half of a surrogate pair cut in two.
    name: offer.name.slice(0, 200).toWellFormed(),
    productId: offer.productId,
    reason,
    sku: offer.sku.slice(0, 120).toWellFormed(),
  };
  return offer.variantId === undefined ? problem : { ...problem, variantId: offer.variantId };
};

/** Whether these settings leave an item out, by itself or with its whole product. */
export const exclusionOf = ({ excludedItems }: Pick<FeedSettings, "excludedItems">) => {
  const excluded = new Set(
    excludedItems.map(({ productId, variantId }) => `${productId}\n${variantId ?? ""}`),
  );
  return ({ productId, variantId }: Pick<FeedOffer, "productId" | "variantId">) =>
    excluded.has(`${productId}\n`) || excluded.has(`${productId}\n${variantId ?? ""}`);
};

/** What one feed takes of the offers of a walk by its own settings, and what it has to say about the rest. */
export const feedSelection = ({
  categoryMapping,
  excludedItems,
}: Pick<FeedSettings, "categoryMapping" | "excludedItems">) => {
  const channelCategories = new Map<string, string>(
    categoryMapping.map(({ categoryId, channelCategory }) => [categoryId, channelCategory]),
  );
  const isExcluded = exclusionOf({ excludedItems });
  const counts = { excluded: 0, offers: 0, problems: 0 };
  // Listed apart: thousands of offers without a photo must not push a missing one off the list.
  const missing: Problem[] = [];
  const incomplete: Problem[] = [];
  const report = (list: Problem[], offer: FeedOffer, reason: FeedProblemReason) => {
    counts.problems += 1;
    if (list.length < MAX_FEED_PROBLEMS) {
      list.push(problemOf(offer, reason));
    }
  };
  /** The category's own mapping, or that of the nearest one above it. */
  const channelCategoryOf = ({ categoryIds }: FeedOffer) => {
    const mapped = categoryIds.findLast((id) => channelCategories.has(id));
    return mapped === undefined ? undefined : channelCategories.get(mapped);
  };
  return {
    counts,
    problems: () => [...missing, ...incomplete].slice(0, MAX_FEED_PROBLEMS),
    /** The item to write, or `undefined` for an offer that stays out of this feed. */
    select: (offer: FeedOffer): FeedItem | undefined => {
      const { content } = offer;
      if (isExcluded(offer)) {
        counts.excluded += 1;
        return undefined;
      }
      if (Result.isFailure(content)) {
        report(missing, offer, content.failure);
        return undefined;
      }
      const item = content.success;
      const channelCategory = channelCategoryOf(offer);
      if (item.imageSrc === undefined) {
        report(incomplete, offer, "NO_IMAGE");
      }
      if (channelCategory === undefined && item.categoryTrail.length === 0) {
        report(incomplete, offer, "NO_CATEGORY");
      }
      counts.offers += 1;
      return channelCategory === undefined ? item : { ...item, channelCategory };
    },
  };
};
