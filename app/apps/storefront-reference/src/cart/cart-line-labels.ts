import { Option, Schema } from 'effect';

/** What the storefront itself knows of a Variant it sent to the Cart: the Cart read states ids, never names. */
const LineLabelSchema = Schema.Struct({
  title: Schema.String,
  unitLabel: Schema.optionalKey(Schema.String),
  variantLabel: Schema.optionalKey(Schema.String),
});
export type LineLabel = typeof LineLabelSchema.Type;

/** Where those names are kept between a Product page and the Cart. They are display text only and grant nothing. */
export interface LineLabelStore {
  readonly get: (variantId: string) => LineLabel | undefined;
  readonly remember: (variantId: string, label: LineLabel) => void;
}

const STORAGE_KEY = 'ontos-cart-line-labels';
const MOST_REMEMBERED = 100;
const StoredSchema = Schema.Record(Schema.String, LineLabelSchema);
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredSchema));
const encodeStored = Schema.encodeUnknownOption(Schema.fromJsonString(StoredSchema));

/** Names held for the life of one port, for a test and for a browser without session storage. */
export const memoryLabelStore = (): LineLabelStore => {
  const held = new Map<string, LineLabel>();
  return {
    get: (variantId) => held.get(variantId),
    remember: (variantId, label) => {
      held.set(variantId, label);
    },
  };
};

const read = (storage: Storage): Record<string, LineLabel> =>
  Option.fromNullishOr(storage.getItem(STORAGE_KEY)).pipe(
    Option.flatMap(decodeStored),
    Option.getOrElse((): Record<string, LineLabel> => ({})),
  );

/** Names held in the browser's session storage, so the Cart page, opened later, can name what a Product page added. */
export const sessionLabelStore = (storage: Storage): LineLabelStore => ({
  get: (variantId) => read(storage)[variantId],
  remember: (variantId, label) => {
    const kept = Object.entries({ ...read(storage), [variantId]: label }).slice(-MOST_REMEMBERED);
    Option.map(encodeStored(Object.fromEntries(kept)), (text) => {
      storage.setItem(STORAGE_KEY, text);
    });
  },
});
