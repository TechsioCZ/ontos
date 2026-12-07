"use client";

import type { ComponentProps } from "react";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { VerticalNavigation } from "@techsio/ui-kit/molecules/vertical-navigation";
import StoreLink from "@/components/store-link";

import { useBrand } from "@/brand/brand-context";
import { useDictionary } from "@/ontos/market-context";
import type { CatalogCategory } from "@/ontos/catalog-types";

interface CategoryNavigationItemProps {
  activeIds: ReadonlySet<string>;
  categories: CatalogCategory[];
  category: CatalogCategory;
  currentCategoryId?: string;
  depth?: number;
  expandRoots: boolean;
  navigationId: string;
}

/** Keep the kit's navigation behavior, but ship its repeated link utilities once in CSS, not per link. */
const CatalogLink = ({ className, ...props }: ComponentProps<typeof StoreLink>) => (
  <StoreLink
    {...props}
    className={`sf-catalog-link${className?.includes("justify-between") === true ? " sf-catalog-link--branch" : ""}`}
  />
);

const SpecialCategoriesNavigation = ({
  expandRoots,
  navigationId,
}: {
  expandRoots: boolean;
  navigationId: string;
}) => {
  const cs = useDictionary();
  // The brand's own manufacturing site; a brand without one has no special categories.
  const { production } = useBrand();
  if (!production) {
    return null;
  }
  return (
    <VerticalNavigation.Branch defaultOpen={expandRoots} id={`${navigationId}-special-categories`}>
      <VerticalNavigation.Row data-sf-depth={0}>
        <VerticalNavigation.Link as="span">{cs.catalog.specialCategories}</VerticalNavigation.Link>
        <VerticalNavigation.BranchTrigger aria-label={cs.catalog.specialCategories}>
          <VerticalNavigation.BranchIndicator />
        </VerticalNavigation.BranchTrigger>
      </VerticalNavigation.Row>
      <VerticalNavigation.BranchContent indent>
        <VerticalNavigation.List>
          <VerticalNavigation.Item>
            <VerticalNavigation.Link href={production.externalUrl}>
              {production.sidebarLabel}
            </VerticalNavigation.Link>
          </VerticalNavigation.Item>
        </VerticalNavigation.List>
      </VerticalNavigation.BranchContent>
    </VerticalNavigation.Branch>
  );
};

const CategoryNavigationItem = ({
  activeIds,
  categories,
  category,
  currentCategoryId,
  depth = 0,
  expandRoots,
  navigationId,
}: CategoryNavigationItemProps) => {
  const children = categories.filter((candidate) => candidate.parentId === category.id);
  const href = `/kategorie/${category.slug}`;
  const isCurrent = currentCategoryId === category.id;
  const isOnCurrentPath = activeIds.has(category.id);
  const visualDepth = Math.min(depth, 4);

  if (children.length === 0) {
    if (category.hasChildren) {
      return (
        <VerticalNavigation.Item>
          <VerticalNavigation.Row data-sf-depth={visualDepth}>
            <VerticalNavigation.Link
              as={CatalogLink}
              className="justify-between"
              current={isCurrent}
              href={href}
            >
              {category.name}
              <Icon
                data-sf-branch-indicator=""
                icon="token-icon-vertical-navigation-chevron"
                size="current"
              />
            </VerticalNavigation.Link>
          </VerticalNavigation.Row>
        </VerticalNavigation.Item>
      );
    }

    return (
      <VerticalNavigation.Item>
        <VerticalNavigation.Link
          as={CatalogLink}
          current={isCurrent}
          data-sf-depth={visualDepth}
          href={href}
        >
          {category.name}
        </VerticalNavigation.Link>
      </VerticalNavigation.Item>
    );
  }

  return (
    <VerticalNavigation.Branch
      containsCurrent={isOnCurrentPath}
      defaultOpen={(expandRoots && depth === 0) || isOnCurrentPath}
      id={`${navigationId}-${category.id}`}
    >
      <VerticalNavigation.Row data-sf-depth={visualDepth}>
        <VerticalNavigation.Link as={CatalogLink} current={isCurrent} href={href}>
          {category.name}
        </VerticalNavigation.Link>
        <VerticalNavigation.BranchTrigger aria-label={category.name}>
          <VerticalNavigation.BranchIndicator />
        </VerticalNavigation.BranchTrigger>
      </VerticalNavigation.Row>
      <VerticalNavigation.BranchContent indent>
        <VerticalNavigation.List>
          {children.map((child) => (
            <CategoryNavigationItem
              activeIds={activeIds}
              categories={categories}
              category={child}
              currentCategoryId={currentCategoryId}
              depth={depth + 1}
              expandRoots={expandRoots}
              key={child.id}
              navigationId={navigationId}
            />
          ))}
        </VerticalNavigation.List>
      </VerticalNavigation.BranchContent>
    </VerticalNavigation.Branch>
  );
};

const collectActiveIds = (
  categories: CatalogCategory[],
  activeCategory: CatalogCategory | undefined,
) => {
  const activeIds = new Set<string>();
  if (activeCategory === undefined) {
    return activeIds;
  }
  const byId = new Map<string, CatalogCategory>();
  for (const category of categories) {
    if (!byId.has(category.id)) {
      byId.set(category.id, category);
    }
  }
  let current: CatalogCategory | undefined = activeCategory;
  while (current !== undefined) {
    activeIds.add(current.id);
    const parentId: string | null = current.parentId;
    current = parentId === null || parentId === "" ? undefined : byId.get(parentId);
  }
  return activeIds;
};

export const CatalogNavigation = ({
  activeSlug,
  categories,
  expandRoots = true,
  navigationId,
}: {
  activeSlug?: string;
  categories: CatalogCategory[];
  expandRoots?: boolean;
  navigationId: string;
}) => {
  const cs = useDictionary();
  const activeCategory =
    activeSlug === undefined || activeSlug === ""
      ? undefined
      : categories.find((category) => category.slug === activeSlug);
  const activeIds = collectActiveIds(categories, activeCategory);
  const topCategories = categories.filter((category) => category.parentId === null);

  return (
    <VerticalNavigation
      aria-label={cs.catalog.title}
      data-sf-catalog=""
      key={`${navigationId}-${activeSlug ?? "catalog"}`}
      maxIndentDepth={3}
      size="sm"
    >
      <VerticalNavigation.Group appearance="subtle">
        <VerticalNavigation.List>
          <SpecialCategoriesNavigation expandRoots={expandRoots} navigationId={navigationId} />
          {topCategories.map((category) => (
            <CategoryNavigationItem
              activeIds={activeIds}
              categories={categories}
              category={category}
              currentCategoryId={activeCategory?.id}
              expandRoots={expandRoots}
              key={category.id}
              navigationId={navigationId}
            />
          ))}
        </VerticalNavigation.List>
      </VerticalNavigation.Group>
    </VerticalNavigation>
  );
};

export const CatalogHelpNavigation = () => {
  const cs = useDictionary();
  return (
    <VerticalNavigation
      aria-label={cs.catalog.recommendations}
      className="shrink-0"
      data-sf-catalog-help=""
      size="sm"
    >
      <VerticalNavigation.Group>
        <VerticalNavigation.GroupLabel>{cs.catalog.recommendations}</VerticalNavigation.GroupLabel>
        <VerticalNavigation.Separator />
        <StoreLink
          className="flex min-h-(--dimension-44) items-center self-start text-xs font-normal underline"
          href="/faq"
        >
          {cs.catalog.firstSteps}
        </StoreLink>
      </VerticalNavigation.Group>
    </VerticalNavigation>
  );
};

export const CatalogSidebar = ({
  activeSlug,
  categories,
}: {
  activeSlug?: string;
  categories: CatalogCategory[];
}) => {
  const cs = useDictionary();
  return (
    <aside
      aria-label={cs.catalog.title}
      className="sf-sidebar flex max-h-(--sf-sidebar-max-height) flex-col gap-(--dimension-24)"
    >
      <div className="sf-sidebar__desktop min-h-0 shrink">
        <CatalogNavigation
          activeSlug={activeSlug}
          categories={categories}
          navigationId="catalog-desktop"
        />
      </div>
      <CatalogHelpNavigation />
    </aside>
  );
};
