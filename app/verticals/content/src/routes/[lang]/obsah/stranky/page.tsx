import type { ModulePageProps } from '@app/shared-contracts/page-data';

import { EditorialList, prepareEditorialList } from '../clanky/page.tsx';

export const preloadPage = prepareEditorialList(true);

export const SystemPage = (props: Partial<ModulePageProps>) => <EditorialList {...props} pages />;
export default SystemPage;
