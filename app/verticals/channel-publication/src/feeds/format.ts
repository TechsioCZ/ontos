import type { Result } from 'effect';

import type { FeedContext } from '../domain/context.ts';
import type { RecipientRegistration } from '../domain/registration.ts';
import type { FieldNote } from '../offers/descriptive.ts';
import type { OfferNeeds, ProjectedOffer } from '../offers/offer.ts';
import type { FormatRefusal } from './fields.ts';
import type { XmlElement } from './xml.ts';

/*
 * What one recipient format is, as code (#1732). The three formats share the owner-sourced offer projection and nothing
 * else: each has its own field rules, its own validators and its own document. There is no universal availability or
 * category enum that satisfies every recipient. A format is a value of this type, so a fourth one is not implied.
 */

/** Where a field gets its value and whether the recipient needs it. One row per field of the recipient's specification that D27 maps or deliberately does not. */
export interface FieldMatrixRow {
  readonly note: string;
  readonly requirement: 'CONDITIONAL' | 'NOT_MAPPED' | 'OPTIONAL' | 'REQUIRED';
  /** The Channel Publication input that fills it, and the owner behind it. */
  readonly source: string;
  readonly tag: string;
}

export interface MappedOffer {
  readonly element: XmlElement;
  readonly notes: readonly FieldNote[];
}

export interface DocumentMeta {
  /** A real public page of the shop, taken from an offer address. A document is only built from at least one item. */
  readonly channelLink: string;
  readonly registration: RecipientRegistration;
}

export interface RecipientFormat {
  readonly document: (items: readonly XmlElement[], meta: DocumentMeta) => XmlElement;
  /** The unique stable URL of each page read and the first day of reading; the mapper dates a page read later. */
  readonly documentation: { readonly readOn: string; readonly urls: readonly string[] };
  readonly fieldMatrix: readonly FieldMatrixRow[];
  readonly mapOffer: (
    offer: ProjectedOffer,
    categories: readonly string[],
  ) => Result.Result<MappedOffer, FormatRefusal>;
  /** A recipient limit on the item count of one source, when its specification states one. */
  readonly maxItems?: number;
  readonly needs: OfferNeeds;
  readonly output: FeedContext['output'];
  /** Why the recipient cannot take this whole context (its language), or nothing. The country is the registration's. */
  readonly refuseContext: (context: FeedContext) => string | undefined;
  /** The recipient advertises none of the offers of one file that share a name. */
  readonly uniqueNames?: boolean;
}
