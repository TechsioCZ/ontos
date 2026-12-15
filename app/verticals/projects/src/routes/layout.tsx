import { FormRegistry } from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Outlet } from '@modern-js/plugin-tanstack/runtime';
import { UiMessagesProvider } from '@techsio/ui-kit/messages/ui-messages-provider';

import { ultramodernUiMarker } from '../../shared/ultramodern-build.ts';

const Layout = () => {
  const { language, t } = useModernI18n();
  const uiMessages = { label: { required: t('projects.uiKit.requiredLabel') }, locale: language };
  return (
    <div data-app-id="projects" data-build-marker={ultramodernUiMarker.build}>
      <UiMessagesProvider messages={uiMessages}>
        <FormRegistry>
          <Outlet />
        </FormRegistry>
      </UiMessagesProvider>
    </div>
  );
};

export default Layout;
