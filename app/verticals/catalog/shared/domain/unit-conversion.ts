/**
 * Catalog-owned exact conversion between a Tenant's measurement Units. A merchant records, on a
 * Unit revision, how many of one exact base Unit revision a single unit equals. Two Units convert
 * only when their base chains reach one common Current Unit revision of the same dimension, and
 * only through Units whose meaning no binding or Catalog's standard symbol facts contradict. There
 * is no rounding and no table in code: Catalog's standard symbol facts are recorded data.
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

interface ChainMeeting {
  /** Units each chain passes strictly before the meeting Unit. */
  readonly before: readonly string[];
  readonly factor: ExactRatio;
  readonly meeting: string;
}

const meetingOf = (
  units: ReadonlyMap<string, CurrentUnitRevision>,
  from: UnitRevisionKey,
  to: UnitRevisionKey,
): ChainMeeting | null => {
  const source = chainOf(units, from);
  const target = chainOf(units, to);
  if (source.size === 0 || target.size === 0 || units.get(from.unitId)?.dimension !== units.get(to.unitId)?.dimension) {
    return null;
  }
  const targetIds = [...target.keys()];
  const sourceIds = [...source.keys()];
  const meeting = targetIds.find((unitId) => source.has(unitId));
  const fromCommon = meeting === undefined ? undefined : source.get(meeting);
  const toCommon = meeting === undefined ? undefined : target.get(meeting);
  if (meeting === undefined || fromCommon === undefined || toCommon === undefined) {
    return null;
  }
  return {
    before: [...sourceIds.slice(0, sourceIds.indexOf(meeting)), ...targetIds.slice(0, targetIds.indexOf(meeting))],
    factor: divide(fromCommon, toCommon),
    meeting,
  };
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
): ExactRatio | null => meetingOf(units, from, to)?.factor ?? null;

/** Catalog's recorded standard fact: `1 fromSymbol = numerator / denominator toSymbol` of one quantity. */
export interface StandardSymbolConversion {
  readonly denominator: string;
  readonly fromSymbol: string;
  readonly measuredQuantity: string;
  readonly numerator: string;
  readonly toSymbol: string;
}

/** The exact ratio Catalog's standard facts record from one symbol to another of a quantity, if any. */
export const standardSymbolRatio = (
  standard: readonly StandardSymbolConversion[],
  quantity: string,
  from: string,
  to: string,
): ExactRatio | null => {
  const row = standard.find(
    ({ fromSymbol, measuredQuantity, toSymbol }) =>
      measuredQuantity === quantity && fromSymbol === from && toSymbol === to,
  );
  return row === undefined ? null : parseUnitRatio(row.numerator, row.denominator);
};

/** A BOUND symbol binding of the Tenant: on an attribute measuring `quantity`, `symbol` names `unitId`. */
export interface BoundUnitSymbol {
  readonly quantity: string | null;
  readonly symbol: string;
  readonly unitId: string;
}

const sameRatio = (left: ExactRatio, right: ExactRatio): boolean =>
  left.numerator === right.numerator && left.denominator === right.denominator;

/**
 * The Tenant's Units whose merchant conversions Catalog may use. A Unit the BOUND bindings tie to
 * more than one symbol, or to one symbol under two quantities, means more than one thing and is
 * dropped. Two Units bound to standard symbols of one quantity whose merchant chains meet at a
 * factor other than Catalog's standard fact contradict it: both are dropped with every Unit strictly
 * between them and the Unit their chains meet at, so the contradicting path is cut and nothing
 * else is. A custom symbol is never judged against another binding. Dropping only removes paths.
 */
export const consistentUnitIndex = (
  units: ReadonlyMap<string, CurrentUnitRevision>,
  bound: readonly BoundUnitSymbol[],
  standard: readonly StandardSymbolConversion[],
): ReadonlyMap<string, CurrentUnitRevision> => {
  const dropped = new Set<string>();
  for (const [unitId, claims] of Map.groupBy(bound, (claim) => claim.unitId)) {
    if (
      new Set(claims.map(({ symbol }) => symbol)).size > 1 ||
      new Set(claims.map(({ quantity }) => quantity)).size > 1
    ) {
      dropped.add(unitId);
    }
  }
  const standardSymbols = new Set(
    standard.flatMap(({ fromSymbol, measuredQuantity, toSymbol }) => [
      `${measuredQuantity}\u0000${fromSymbol}`,
      `${measuredQuantity}\u0000${toSymbol}`,
    ]),
  );
  const judged = new Map<string, { readonly quantity: string; readonly symbol: string; readonly unitId: string }>();
  for (const { quantity, symbol, unitId } of bound) {
    if (quantity !== null && units.has(unitId) && standardSymbols.has(`${quantity}\u0000${symbol}`)) {
      judged.set(`${unitId}\u0000${quantity}\u0000${symbol}`, { quantity, symbol, unitId });
    }
  }
  const claims = [...judged.values()];
  for (const [index, left] of claims.entries()) {
    for (const right of claims.slice(index + 1)) {
      const first = units.get(left.unitId);
      const second = units.get(right.unitId);
      const expected =
        left.symbol === right.symbol
          ? { denominator: 1n, numerator: 1n }
          : standardSymbolRatio(standard, left.quantity, left.symbol, right.symbol);
      const met =
        first === undefined || second === undefined || left.unitId === right.unitId || left.quantity !== right.quantity
          ? null
          : meetingOf(units, first, second);
      if (met !== null && expected !== null && !sameRatio(met.factor, expected)) {
        for (const unitId of [left.unitId, right.unitId, ...met.before]) {
          dropped.add(unitId);
        }
      }
    }
  }
  return new Map([...units].filter(([unitId]) => !dropped.has(unitId)));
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
