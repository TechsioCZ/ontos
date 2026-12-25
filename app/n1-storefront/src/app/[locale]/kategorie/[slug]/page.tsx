import { notFound } from "next/navigation";
import { getDictionary } from "@/i18n";
import { getCatalog } from "@/ontos/catalog";
import { CategoryView } from "@/features/category-view";
import { catalogPage, categoryTrail } from "@/ontos/catalog-navigation";
import { CatalogState } from "@/features/catalog-state";

const CategoryPage = async ({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}) => {
  const { locale, slug } = await params;
  const d = getDictionary(locale);
  const search = await searchParams;
  const result = await getCatalog(
    locale,
    JSON.stringify({ categorySlug: slug, page: catalogPage(search.page) }),
  );
  if (result.state === "unavailable") {
    return <CatalogState kind="category" />;
  }
  const { categories, ...catalog } = result.catalog;
  const trail = categoryTrail(categories, slug);
  const category = trail.at(-1);
  if (!category && result.catalog.configured) {
    notFound();
  }
  // The layout can predate this listing on a soft navigation.
  const subcategories = [];
  for (const item of categories) {
    if (item.parentId === category?.id) {
      subcategories.push({
        id: item.id,
        name: item.name,
        parentId: item.parentId,
        slug: item.slug,
      });
    }
  }
  return (
    <CategoryView
      catalog={catalog}
      dictionary={d}
      locale={locale}
      slug={slug}
      subcategories={subcategories}
      trail={trail}
    />
  );
};

export default CategoryPage;
