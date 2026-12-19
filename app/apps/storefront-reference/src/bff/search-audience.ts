/**
 * Who is asking a search question: the signed-in state of the request, the company its cookie names and the Market it
 * chose (#1647 #1646). The company is the one the account area selected: that area writes the cookie and this
 * application only reads it, and the API proves on every ask that the signed-in representative acts for it.
 */
import { readCookie, selectionOfCookie, sessionOfCookie } from '@app/storefront-foundation/bff';
import type { SearchAudience } from '../search/search-wire.ts';
import { Option, Redacted, Schema } from 'effect';

/** The cookie the account area writes: the company whose discovery the visitor chose, as a lower-case UUID. */
export const SEARCH_COMPANY_COOKIE = 'ontos-company';

const COMPANY_ID = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const isCompanyId = Schema.is(COMPANY_ID);

/** The audience of a request: a company cookie is read only when present and shaped as a company id. */
export const audienceOf = (headers: Headers): SearchAudience => {
  const cookie = headers.get('cookie');
  const companyRead = readCookie(cookie, SEARCH_COMPANY_COOKIE);
  const stated = companyRead.outcome === 'PRESENT' ? companyRead.value.pipe(Redacted.value) : undefined;
  const company = stated !== undefined && isCompanyId(stated) ? Option.some(stated) : Option.none<string>();
  return {
    company,
    market: Option.fromNullishOr(selectionOfCookie(cookie)?.marketId).pipe(
      Option.filter(
        (id) => id.length > 0 && id.length <= 300 && id.trim() === id && id.isWellFormed() && !id.includes('\u0000'),
      ),
    ),
    signedIn: Option.isSome(sessionOfCookie(cookie)),
  };
};
