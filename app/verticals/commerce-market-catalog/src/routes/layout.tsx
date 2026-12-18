import { Outlet, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import { Schema } from 'effect';
import type { ReactElement } from 'react';

import FederatedRoute from '../federation-entry';
import { ultramodernUiMarker } from '../ultramodern-build';

const isRouteFragment = Schema.is(Schema.Struct({ __mf_expose: Schema.Literal('./Route') }));

const Layout = (): ReactElement => {
  const fragment = useRouterState({
    select: ({ location }) => isRouteFragment(location.search),
  });
  return (
    <div data-app-id="commerce-market-catalog" data-build-marker={ultramodernUiMarker.build}>
      {fragment ? <FederatedRoute /> : <Outlet />}
    </div>
  );
};

export default Layout;
