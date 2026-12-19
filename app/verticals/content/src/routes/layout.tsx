import { Outlet } from '@modern-js/plugin-tanstack/runtime';

const Layout = () => (
  <div data-app-id="content">
    <Outlet />
  </div>
);

export default Layout;
