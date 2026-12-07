import type { Metadata } from "next";
import { AccountLink } from "@/features/account/account-link";
import { AccountShell } from "@/components/account-shell";
import { FavoritesList } from "@/features/favorites/favorites-list";
import { AccountHeading } from "@/features/account/account-content";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { favorites } = await getDictionary();
  return { title: favorites.pageTitle };
};

/** Browser-saved favorite variants; their catalogue data is read live from OntOS by the list. */
const FavoritesPage = async () => {
  const cs = await getDictionary();
  return (
    <AccountShell active="favorites">
      <AccountHeading description={cs.favorites.pageDescription} title={cs.favorites.pageTitle}>
        <AccountLink
          appearance="outline"
          data-account-action
          href="/muj-ucet/prehled"
          severity="secondary"
          size="sm"
        >
          {cs.favorites.backToOverview}
        </AccountLink>
      </AccountHeading>
      <FavoritesList />
    </AccountShell>
  );
};

export default FavoritesPage;
