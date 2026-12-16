import { Outlet, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import { Schema } from 'effect';

import FederatedRoute from '../federation-entry';
import { ultramodernUiMarker } from '../ultramodern-build';

const isRouteFragment = Schema.is(Schema.Struct({ __mf_expose: Schema.Literal('./Route') }));

const Layout = () => {
  const fragment = useRouterState({
    select: ({ location, matches }) =>
      matches.some((match) => match.routeId === '/$lang/') && isRouteFragment(location.search),
  });
  return (
    <div data-app-id="inventory" data-build-marker={ultramodernUiMarker.build}>
      {fragment ? <FederatedRoute /> : <Outlet />}
    </div>
  );
};

export default Layout;
