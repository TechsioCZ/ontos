import { Outlet } from '@modern-js/plugin-tanstack/runtime';
import type { ReactElement } from 'react';
import { ultramodernUiMarker } from '../../shared/ultramodern-build.ts';

const Layout = (): ReactElement => (
  <div data-app-id="delivery" data-build-marker={ultramodernUiMarker.build}>
    <Outlet />
  </div>
);

export default Layout;
