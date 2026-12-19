import { SearchBox } from '../search/search-box.tsx';
import type { SearchAudience } from '../search/search-wire.ts';

interface HeaderProps {
  readonly audience: SearchAudience;
  readonly language: string;
}
export const SiteHeader = ({ audience, language }: HeaderProps) => (
  <header>
    <SearchBox audience={audience} language={language} />
  </header>
);
