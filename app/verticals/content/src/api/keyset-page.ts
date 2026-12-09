import { Option, Record } from 'effect';

/**
 * One keyset page of rows fetched with one row more than `limit`: that row only tells that more remain. The response
 * member `nextMember` holds the last row's key then, and is absent otherwise.
 */
export const keysetPage = <Row, Member extends string, Key>(
  rows: readonly Row[],
  limit: number,
  nextMember: Member,
  keyOf: (row: Row) => Key,
) => {
  const page = rows.slice(0, limit);
  const last = Option.fromUndefinedOr(rows.length > limit ? page.at(-1) : undefined);
  return { next: Record.getSomes(Record.singleton(nextMember, last.pipe(Option.map(keyOf)))), page };
};
