import type { PublishedPage, PublishedState } from '../addresses.ts';
import type { RunContext } from './context.ts';

/** An address the run published for a deployment: by default the shown Product's, in the deployment's first language. */
export const publishedPage = (
  context: RunContext,
  deployment: string,
  wanted: { readonly host?: string; readonly language?: string; readonly state?: PublishedState } = {},
): PublishedPage => {
  const found = context.pages.find(
    (page) =>
      page.deployment === deployment &&
      page.state === (wanted.state ?? 'SHOWN') &&
      (wanted.host === undefined || page.host === wanted.host) &&
      (wanted.language === undefined || page.language === wanted.language),
  );
  // A runner that asks for an address the run did not publish is a defect of the harness, not a result.
  return found ?? { formerPaths: [], host: '', language: 'cs', path: '/not-published', productId: '', state: 'SHOWN' };
};
