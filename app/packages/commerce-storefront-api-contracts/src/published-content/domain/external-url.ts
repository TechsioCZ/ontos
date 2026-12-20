import { Option, Schema } from 'effect';

const parseUrl = Option.liftThrowable((input: string) => new URL(input));

/** Published links are browser navigation, never server-side fetch targets. */
export const ExternalUrlSchema = Schema.String.check(
  Schema.makeFilter(
    (input: string) =>
      input.length <= 2048 &&
      input.isWellFormed() &&
      !/[\p{Cc}\\]/u.test(input) &&
      Option.exists(
        parseUrl(input),
        (url) =>
          ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) &&
          url.username === '' &&
          url.password === '' &&
          url.href === input,
      ),
  ),
).pipe(Schema.brand('ContentExternalUrl'));
