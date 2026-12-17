/**
 * Catalog-owned exact conversion between a Tenant's measurement Units. A merchant records, on a
 * Unit revision, how many of one exact base Unit revision a single unit equals. Two Units convert
 * only when their base chains reach one common Current Unit revision of the same dimension; there is
 * no global table, no symbol lookup and no rounding.
 */

/** `1 unit = numerator / denominator` of the exact base Unit revision. */
export interface UnitBaseConversion {
  readonly denominator: string;
  readonly numerator: string;
  readonly revision: number;
  readonly unitId: string;
}

/** One recorded revision of a Unit: what it measures and its exact base, if any. */
export interface UnitRevisionFacts {
  readonly base?: UnitBaseConversion;
  readonly dimension: string;
  readonly revision: number;
}

/**
 * The one Current revision of a Unit, read by its owner. `stableSince` is the earliest revision
 * from which neither its dimension nor its base changed: a conversion recorded against any revision
 * in that run still holds, and only an explicit change or removal withdraws it.
 */
export interface CurrentUnitRevision extends UnitRevisionFacts {
  readonly stableSince: number;
  readonly unitId: string;
}

const sameBase = (left: UnitBaseConversion | undefined, right: UnitBaseConversion | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.unitId === right.unitId &&
      left.revision === right.revision &&
      left.numerator === right.numerator &&
      left.denominator === right.denominator;

/** The Current revision with the run of earlier revisions that kept its dimension and base. */
export const currentUnitFromHistory = (
  unitId: string,
  history: readonly UnitRevisionFacts[],
  current: number,
): CurrentUnitRevision | null => {
  const ordered = history.filter(({ revision }) => revision <= current).toSorted((a, b) => a.revision - b.revision);
  const last = ordered.at(-1);
  if (last?.revision !== current) {
    return null;
  }
  let stableSince = current;
  for (let index = ordered.length - 2; index >= 0; index -= 1) {
    const earlier = ordered[index];
    if (
      earlier === undefined ||
      earlier.revision !== stableSince - 1 ||
      earlier.dimension !== last.dimension ||
      !sameBase(earlier.base, last.base)
    ) {
      break;
    }
    stableSince = earlier.revision;
  }
  return { ...last, stableSince, unitId };
};

const holds = (unit: CurrentUnitRevision | undefined, revision: number): boolean =>
  unit !== undefined && revision >= unit.stableSince && revision <= unit.revision;

export interface UnitRevisionKey {
  readonly revision: number;
  readonly unitId: string;
}

export interface ExactRatio {
  readonly denominator: bigint;
  readonly numerator: bigint;
}

const positiveDecimal = /^(?:0|[1-9]\d{0,63})(?:\.\d{1,64})?$/u;
const signedDecimal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;
// A base chain longer than this is not a merchant's unit system; refuse it rather than walk it.
const maximumChain = 16;

const gcd = (left: bigint, right: bigint): bigint => {
  let [a, b] = [left < 0n ? -left : left, right < 0n ? -right : right];
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a;
};

const reduce = ({ denominator, numerator }: ExactRatio): ExactRatio => {
  const divisor = gcd(numerator, denominator);
  return divisor === 0n
    ? { denominator, numerator }
    : { denominator: denominator / divisor, numerator: numerator / divisor };
};

const decimalAsRatio = (text: string): ExactRatio => {
  const negative = text.startsWith('-');
  const [whole = '', fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const numerator = BigInt(`${whole}${fraction}`);
  return { denominator: 10n ** BigInt(fraction.length), numerator: negative ? -numerator : numerator };
};

/** An owner ratio is two positive exact decimals; anything else is no conversion at all. */
export const parseUnitRatio = (numerator: string, denominator: string): ExactRatio | null => {
  if (!positiveDecimal.test(numerator) || !positiveDecimal.test(denominator)) {
    return null;
  }
  const top = decimalAsRatio(numerator);
  const bottom = decimalAsRatio(denominator);
  if (top.numerator === 0n || bottom.numerator === 0n) {
    return null;
  }
  return reduce({
    denominator: top.denominator * bottom.numerator,
    numerator: top.numerator * bottom.denominator,
  });
};

const multiply = (left: ExactRatio, right: ExactRatio): ExactRatio =>
  reduce({ denominator: left.denominator * right.denominator, numerator: left.numerator * right.numerator });

const divide = (left: ExactRatio, right: ExactRatio): ExactRatio =>
  reduce({ denominator: left.denominator * right.numerator, numerator: left.numerator * right.denominator });

/** Each Unit on the chain with the exact factor from the start Unit to it. */
const chainOf = (units: ReadonlyMap<string, CurrentUnitRevision>, start: UnitRevisionKey) => {
  const chain = new Map<string, ExactRatio>();
  let node: CurrentUnitRevision | undefined = units.get(start.unitId);
  if (!holds(node, start.revision)) {
    return chain;
  }
  let factor: ExactRatio = { denominator: 1n, numerator: 1n };
  while (node !== undefined && !chain.has(node.unitId) && chain.size < maximumChain) {
    chain.set(node.unitId, factor);
    const { base, dimension }: CurrentUnitRevision = node;
    const next: CurrentUnitRevision | undefined = base === undefined ? undefined : units.get(base.unitId);
    const ratio = base === undefined ? null : parseUnitRatio(base.numerator, base.denominator);
    if (
      base === undefined ||
      next === undefined ||
      !holds(next, base.revision) ||
      next.dimension !== dimension ||
      ratio === null
    ) {
      break;
    }
    factor = multiply(factor, ratio);
    node = next;
  }
  return chain;
};

/** Index Current revisions; a Unit with more than one claimed Current revision converts nothing. */
export const currentUnitIndex = (
  revisions: readonly CurrentUnitRevision[],
): ReadonlyMap<string, CurrentUnitRevision> => {
  const counts = Map.groupBy(revisions, ({ unitId }) => unitId);
  return new Map(
    revisions.flatMap((revision) => (counts.get(revision.unitId)?.length === 1 ? [[revision.unitId, revision]] : [])),
  );
};

/**
 * The exact factor that turns an amount in `from` into the same quantity in `to`, or null when the
 * owner recorded no conversion path between these exact Current revisions.
 */
export const unitConversionFactor = (
  units: ReadonlyMap<string, CurrentUnitRevision>,
  from: UnitRevisionKey,
  to: UnitRevisionKey,
): ExactRatio | null => {
  const source = chainOf(units, from);
  const target = chainOf(units, to);
  if (source.size === 0 || target.size === 0 || units.get(from.unitId)?.dimension !== units.get(to.unitId)?.dimension) {
    return null;
  }
  for (const [unitId, toCommon] of target) {
    const fromCommon = source.get(unitId);
    if (fromCommon !== undefined) {
      return divide(fromCommon, toCommon);
    }
  }
  return null;
};

/** Every other Current Unit the owner can express this quantity in, with its exact factor. */
export const unitEquivalents = (
  units: ReadonlyMap<string, CurrentUnitRevision>,
  from: UnitRevisionKey,
): readonly { readonly factor: ExactRatio; readonly unit: CurrentUnitRevision }[] =>
  [...units.values()].flatMap((unit) => {
    if (unit.unitId === from.unitId) {
      return [];
    }
    const factor = unitConversionFactor(units, from, unit);
    return factor === null ? [] : [{ factor, unit }];
  });

const canonicalText = (negative: boolean, digits: string, scale: number): string => {
  const padded = digits.padStart(scale + 1, '0');
  const whole = padded.slice(0, padded.length - scale);
  const digitsAfterPoint = padded.slice(padded.length - scale);
  const fraction = digitsAfterPoint.slice(0, digitsAfterPoint.split('').findLastIndex((digit) => digit !== '0') + 1);
  const magnitude = fraction === '' ? whole : `${whole}.${fraction}`;
  return negative && magnitude !== '0' ? `-${magnitude}` : magnitude;
};

/**
 * Convert an exact decimal by an exact factor. Only a terminating result within `maximumScale`
 * fractional digits is a value; a quantity that cannot be written exactly is not rounded into one.
 */
export const convertExactDecimal = (amount: string, factor: ExactRatio, maximumScale = 12): string | null => {
  if (!signedDecimal.test(amount) || factor.numerator <= 0n || factor.denominator <= 0n) {
    return null;
  }
  const value = reduce(multiply(decimalAsRatio(amount), factor));
  for (let scale = 0; scale <= maximumScale; scale += 1) {
    const scaled = value.numerator * 10n ** BigInt(scale);
    if (scaled % value.denominator === 0n) {
      const integer = scaled / value.denominator;
      const negative = integer < 0n;
      return canonicalText(negative, (negative ? -integer : integer).toString(), scale);
    }
  }
  return null;
};
