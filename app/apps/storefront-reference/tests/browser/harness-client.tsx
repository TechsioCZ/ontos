import type { PageView } from '@app/storefront-foundation/render/view';
import { hydrateRoot } from 'react-dom/client';

import { StorefrontPage } from '../../src/storefront/storefront-page.tsx';

const stated = document.querySelector('#view')?.textContent;
const root = document.querySelector('#root');
if (stated !== undefined && stated !== null && root !== null) {
  const view: PageView = JSON.parse(stated);
  hydrateRoot(root, <StorefrontPage view={view} />);
}
