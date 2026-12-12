import type {
  CoreSearchStructuredCodeMatch,
  CoreSearchStructuredMetricMembers,
  CoreSearchStructuredSlotEvidence,
  CoreSearchTierMechanism,
} from '../../src/search/structured/contracts.ts';

export interface BusinessMember {
  readonly available: boolean;
  readonly color: string;
  readonly id: string;
  readonly price: number | null;
  readonly size: string;
  readonly width?: { readonly unit: string; readonly value: number };
}

export interface BusinessFact {
  readonly categories?: readonly [string, ...string[]];
  readonly codes?: readonly (CoreSearchStructuredCodeMatch & { readonly value: string })[];
  readonly id: string;
  readonly members?: readonly BusinessMember[];
  readonly price?: number | null;
  readonly title: string;
}

export interface BusinessSelection {
  readonly available?: boolean;
  readonly categories?: readonly string[];
  readonly colors?: readonly string[];
  readonly sizes?: readonly string[];
  readonly width?: { readonly min: number; readonly unit: string };
}

interface TextJudgment {
  readonly exactTitle: boolean;
  readonly id: string;
  readonly lexical: Exclude<CoreSearchTierMechanism, 'exact_title' | 'historical_code'>;
  readonly slots: readonly CoreSearchStructuredSlotEvidence[];
}

export interface BusinessCase {
  readonly codes?: { readonly compatibility: 'strict' | 'broad'; readonly prefix?: boolean; readonly probe: string };
  readonly countSizes?: readonly [string, ...string[]];
  readonly matchedMembers?: number;
  readonly order?: 'asc' | 'desc' | 'relevance';
  readonly pin?: string;
  readonly policy?: CoreSearchStructuredMetricMembers;
  readonly priorities?: readonly CoreSearchTierMechanism[];
  readonly range?: { readonly max?: number; readonly min?: number };
  readonly selection?: BusinessSelection;
  readonly text?: readonly TextJudgment[];
}

const exactTitle = 'exact_title';
const historicalCode = 'historical_code';
const ordinaryOrder: readonly CoreSearchTierMechanism[] = [
  exactTitle,
  historicalCode,
  'direct',
  'morphology',
  'synonym',
  'typo',
];
const unrestricted = (choices?: readonly string[]) => (choices?.length ?? 0) === 0;
const includes = (choices: readonly string[] | undefined, value: string) =>
  choices === undefined || choices.length === 0 || choices.includes(value);
const compare = (left: string, right: string) => {
  const a = Array.from(left, (point) => point.codePointAt(0) ?? 0);
  const b = Array.from(right, (point) => point.codePointAt(0) ?? 0);
  const difference = a.findIndex((point, index) => point !== b[index]);
  return difference === -1 ? a.length - b.length : (a[difference] ?? 0) - (b[difference] ?? 0);
};
const titleWords = (chunk: string) => {
  const separator = chunk.indexOf('://');
  const scheme =
    separator === -1
      ? undefined
      : chunk
          .slice(0, separator)
          .split(/[^a-z0-9+.-]/iu)
          .at(-1);
  const schemeStart = scheme !== undefined && /^[a-z]/iu.test(scheme) ? separator - scheme.length : -1;
  const words = chunk.matchAll(/[\p{L}\p{N}\p{M}]+(?:[-_@./:][\p{L}\p{N}\p{M}]+)*/gu);
  const tokens: string[] = [];
  for (const match of words) {
    const [word] = match;
    if (match.index === schemeStart || /^www\./iu.test(chunk.slice(match.index))) {
      tokens.push(chunk.slice(match.index));
      break;
    }
    tokens.push(word);
  }
  return tokens;
};
const nameKey = (title: string) =>
  title
    .split(/\s+/u)
    .flatMap(titleWords)
    .map((word) =>
      word
        .normalize('NFKD')
        .replaceAll(/\p{M}+/gu, '')
        .toLocaleLowerCase('und')
        .normalize('NFC'),
    )
    .filter((word) => word.length > 0)
    .join(' ');
const minimum = (prices: readonly (number | null)[]) =>
  prices.length === 0 || prices.some((price) => price === null)
    ? null
    : Math.min(...prices.flatMap((price) => (price === null ? [] : [price])));

const admitsProduct = (fact: BusinessFact, test: BusinessCase, { available, categories }: BusinessSelection) =>
  (unrestricted(categories) || categories?.some((category) => fact.categories?.includes(category) === true) === true) &&
  (available !== true || test.policy !== 'all' || fact.members?.some((member) => member.available) === true);

const within = (value: number | null, range: BusinessCase['range']) =>
  range === undefined || (value !== null && value >= (range.min ?? -Infinity) && value <= (range.max ?? Infinity));

const matchesWidth = (member: BusinessMember, width: BusinessSelection['width']) =>
  width === undefined || (member.width?.unit === width.unit && member.width.value >= width.min);
/** A code prefix compares ASCII letters case-insensitively and needs at least two characters. */
const folded = (value: string) => value.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
const evidenceFor = (fact: BusinessFact, test: BusinessCase, selection: BusinessSelection, text?: TextJudgment) => {
  const { available, colors, sizes, width } = selection;
  const members = fact.members ?? [];
  const witnesses = members.filter(
    (member) =>
      includes(colors, member.color) &&
      includes(sizes, member.size) &&
      matchesWidth(member, width) &&
      (available !== true || test.policy === 'all' || member.available),
  );
  const probe = test.codes?.probe;
  const exactCodes = (fact.codes ?? []).filter(({ value }) => value === probe);
  const prefixCodes = (fact.codes ?? []).filter(
    ({ value }) =>
      test.codes?.prefix === true &&
      probe !== undefined &&
      (probe.match(/./gsu)?.length ?? 0) >= 2 &&
      folded(value).startsWith(folded(probe)),
  );
  const incidentOn = (member?: string) => (code: { readonly member?: string }) =>
    test.codes?.compatibility === 'broad' || code.member === undefined || code.member === member;
  const compatible = (member?: string) => [...exactCodes, ...prefixCodes].some(incidentOn(member));
  const browse = test.text === undefined && test.codes === undefined;
  const matching = witnesses.filter(({ id }) => browse || text !== undefined || compatible(id));
  const productOnly =
    members.length === 0 && unrestricted(colors) && unrestricted(sizes) && available !== true && width === undefined;
  const admitted = matching.length > 0 || (productOnly && (browse || text !== undefined || compatible()));
  const memberIds = matching.map(({ id }) => id);
  const onHit = ({ member }: { readonly member?: string }) =>
    test.codes?.compatibility === 'broad' || member === undefined || memberIds.includes(member);
  const exact = exactCodes.filter(onHit);
  // A hit lists its exact codes; one without any lists the least code the probe starts.
  const [least] = prefixCodes
    .filter(onHit)
    .toSorted(
      (left, right) =>
        compare(left.kind, right.kind) ||
        compare(left.value, right.value) ||
        compare(left.state, right.state) ||
        compare(left.target, right.target),
    );
  const listed = exact.length > 0 || least === undefined ? exact : [least];
  const codePrefix = exact.length === 0 && listed.length > 0;
  const codeMatches = listed.map(({ value: _value, ...evidence }) => evidence);
  return { admitted, codeMatches, codePrefix, exact, matching, memberIds, text };
};

const qualify = (fact: BusinessFact, test: BusinessCase, selection: BusinessSelection, judgment?: TextJudgment) => {
  if (!admitsProduct(fact, test, selection)) {
    return [];
  }
  const { admitted, codeMatches, codePrefix, exact, matching, memberIds, text } = evidenceFor(
    fact,
    test,
    selection,
    judgment,
  );
  const members = fact.members ?? [];
  const price =
    members.length === 0
      ? (fact.price ?? null)
      : minimum((test.policy === 'all' ? members : matching).map((member) => member.price));
  if (!admitted || !within(price, test.range)) {
    return [];
  }
  const metric = test.order === 'asc' || test.order === 'desc' || test.range !== undefined;
  const historical = exact.some(({ state }) => state === 'historical');
  const tier = (test.priorities ?? ordinaryOrder).find(
    (candidate) =>
      candidate === text?.lexical ||
      (text?.exactTitle === true && candidate === exactTitle) ||
      (historical && candidate === historicalCode),
  );
  const hit = {
    codeMatches,
    id: fact.id,
    matchedMembers: memberIds.slice(0, test.matchedMembers),
    price: metric ? price : undefined,
    protected: test.order === 'relevance' && exact.some(({ state }) => state === 'current'),
    // All judged scoring slots in this fixture match the class-A title field.
    score: (text?.slots.length ?? 0) * 1000,
    slots: text?.slots,
    tier,
    title: fact.title,
  };
  return [codePrefix ? { ...hit, codePrefix: true as const } : hit];
};

/** Issue judgments supply only lexical evidence; membership, witnesses, minima and counts come from raw facts. */
export const evaluateBusinessCase = (facts: readonly BusinessFact[], test: BusinessCase) => {
  const judgments = new Map(test.text?.map((text) => [text.id, text]));
  const select = (selection: BusinessSelection) =>
    facts.flatMap((fact) => qualify(fact, test, selection, judgments.get(fact.id)));
  const selection = test.selection ?? {};
  const priorities = test.priorities ?? ordinaryOrder;
  const tier = (value: CoreSearchTierMechanism | undefined) =>
    value === undefined ? priorities.length : priorities.indexOf(value);
  const hits = select(selection).toSorted((left, right) => {
    if (test.order === 'relevance') {
      return (
        Number(right.protected) - Number(left.protected) ||
        (left.protected ? 0 : Number(right.id === test.pin) - Number(left.id === test.pin)) ||
        (left.protected ? 0 : tier(left.tier) - tier(right.tier)) ||
        right.score - left.score ||
        compare(left.title, right.title) ||
        compare(left.id, right.id)
      );
    }
    if (test.order === 'asc' || test.order === 'desc') {
      const a = left.price ?? null;
      const b = right.price ?? null;
      return (
        Number(a === null) - Number(b === null) ||
        (a === null || b === null ? 0 : (a - b) * (test.order === 'asc' ? 1 : -1)) ||
        compare(left.id, right.id)
      );
    }
    return (
      compare(nameKey(left.title), nameKey(right.title)) ||
      compare(left.title, right.title) ||
      compare(left.id, right.id)
    );
  });
  const counts = test.countSizes?.map((value) => ({
    count: select({ ...selection, sizes: [...new Set([...(selection.sizes ?? []), value])] }).length,
    value,
  }));
  return { counts, hits: hits.map(({ score: _score, title: _title, ...hit }) => hit), total: hits.length };
};
