import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { Badge } from '@techsio/ui-kit/atoms/badge';

import { listKey } from './article-copy.ts';
import type { ArticleStatus } from './article-model.ts';

const SEVERITY = { draft: 'neutral', published: 'success', withdrawn: 'warning' } as const;

export const ArticleStatusBadge = ({ status }: { readonly status: ArticleStatus }) => {
  const { t } = useModernI18n();
  return (
    <Badge severity={SEVERITY[status]} size="md">
      {t(listKey(`status.${status}`))}
    </Badge>
  );
};
