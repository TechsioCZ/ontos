import type { PageView } from '@app/storefront-foundation/render/view';
import { Breadcrumb } from '@techsio/ui-kit/molecules/breadcrumb';
import { Fragment } from 'react';

import { SectionView } from './content-blocks.tsx';
import { keyed } from './keyed.ts';
import { labelsOf } from './labels.ts';
import { SessionBar } from '../session/session-bar.tsx';
import { PageHead } from './page-head.tsx';
import { ProductView } from './product-view.tsx';

const Trail = ({ label, view }: { readonly label: string; readonly view: PageView }) =>
  view.breadcrumb.length === 0 ? null : (
    <Breadcrumb aria-label={label}>
      <Breadcrumb.List>
        {keyed(view.breadcrumb, ({ name }) => name).map(({ item: { href, name }, key }, position) => (
          <Fragment key={key}>
            <Breadcrumb.Item>
              {href === undefined || position === view.breadcrumb.length - 1 ? (
                <Breadcrumb.CurrentLink>{name}</Breadcrumb.CurrentLink>
              ) : (
                <Breadcrumb.Link href={href}>{name}</Breadcrumb.Link>
              )}
            </Breadcrumb.Item>
            {position === view.breadcrumb.length - 1 ? null : <Breadcrumb.Separator />}
          </Fragment>
        ))}
      </Breadcrumb.List>
    </Breadcrumb>
  );

/**
 * A storefront page: every part of it is written from the one verified view, and every word of an owner is in the first
 * HTML, so a page that runs no script is complete. Only the choice of a Variant is interactive.
 */
export const StorefrontPage = ({ view }: { readonly view: PageView }) => {
  const labels = labelsOf(view.language);
  return (
    <>
      <PageHead head={view.head} />
      <SessionBar language={view.language} />
      <main>
        <Trail label={labels.page.breadcrumb} view={view} />
        <h1>{view.heading}</h1>
        {view.product === undefined ? null : (
          <ProductView labels={labels} language={view.language} product={view.product} />
        )}
        {keyed(view.contents, ({ title }) => title).map(({ item: section, key }) => (
          <SectionView key={key} labels={labels} section={section} titled={section.title !== view.heading} />
        ))}
      </main>
    </>
  );
};
