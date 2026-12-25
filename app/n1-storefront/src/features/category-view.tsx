"use client";

import { Fragment, useContext, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import NextLink from "next/link";
import { Option, Schema, flow } from "effect";
import NextImage from "next/image";
import { Image } from "@techsio/ui-kit/atoms/image";
import { Breadcrumb } from "@techsio/ui-kit/molecules/breadcrumb";
import { TreeView } from "@techsio/ui-kit/molecules/tree-view";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import type { Dictionary } from "@/i18n";
import type { CatalogModel } from "@/ontos/catalog-model";
import { ShellCategories } from "./shell-categories";
import { categoryTree, listingCategories } from "@/ontos/catalog-navigation";
import { CatalogView } from "./catalog-view";
import { ListingCards } from "./listing-cards";
import { CatalogPagination } from "./catalog-pagination";
import { CategoryTreeNode } from "./category-tree-node";
import { CategoryProductCount } from "./category-product-count";

const categoryText = flow(
  Schema.decodeUnknownOption(Schema.String),
  Option.map((value) => value.trim()),
  Option.filter((value) => value.length > 0),
  Option.getOrUndefined,
);

const categoryPresentation = (
  catalog: CatalogModel,
  trail: CatalogModel["categories"],
  d: Dictionary,
) => {
  const current = trail.at(-1);
  const title = current?.name ?? d.catalog;
  // Staff edit the page heading, descriptions and image of a category in OntOS (Kategorie e-shopu).
  const heading = categoryText(current?.heading) ?? title;
  const description = categoryText(current?.description);
  const longDescription = categoryText(current?.longDescription);
  const imageSrc = categoryText(current?.imageSrc);
  const imageAlt = categoryText(current?.imageAlt) ?? title;
  const children = catalog.categories.filter((item) => item.parentId === current?.id);
  const childRows: (typeof children)[] = [];
  for (let offset = 0; offset < children.length; offset += 2) {
    childRows.push(children.slice(offset, offset + 2));
  }
  const nodes = categoryTree(catalog.categories);
  const treeRoot = nodes.find((node) => node.id === trail[0]?.id);
  const browseNodes =
    treeRoot !== undefined && treeRoot.children.length > 0 ? treeRoot.children : nodes;
  return {
    browseNodes,
    children,
    childRows,
    current,
    description,
    heading,
    imageAlt,
    imageSrc,
    longDescription,
    nodes,
    title,
    treeRoot,
  };
};

/** Category composition over the current owner page and its real navigation tree. */
export const CategoryView = ({
  catalog: listing,
  dictionary: d,
  locale,
  slug,
  subcategories,
  trail,
}: {
  catalog: Omit<CatalogModel, "categories">;
  dictionary: Dictionary;
  locale: string;
  slug: string;
  subcategories: CatalogModel["categories"];
  trail: CatalogModel["categories"];
}) => {
  const router = useRouter();
  const categories = listingCategories(useContext(ShellCategories), trail, subcategories);
  const catalog = { ...listing, categories };
  const [browseOpen, setBrowseOpen] = useState(false);
  const browseTree = useRef<HTMLElement>(null);
  useEffect(() => {
    if (browseOpen) {
      // Native tree branches focus their control, while leaves focus the treeitem.
      browseTree.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
    }
  }, [browseOpen]);
  const {
    browseNodes,
    children,
    childRows,
    current,
    description,
    heading,
    imageAlt,
    imageSrc,
    longDescription,
    nodes,
    title,
    treeRoot,
  } = categoryPresentation(catalog, trail, d);
  const pathname = `/${locale}/kategorie/${encodeURIComponent(slug)}`;
  return (
    <section className="p-4">
      <div className="flex items-center gap-1">
        <div className="hidden size-n1-breadcrumb-icon shrink-0 md:block">
          <Image alt="" as={NextImage} height={14} src="/brand/breadcrumb-home.svg" width={14} />
        </div>
        <Breadcrumb aria-label={d.catalog} size="md">
          <Breadcrumb.List>
            <Breadcrumb.Item>
              <Breadcrumb.Link as={NextLink} href={`/${locale}`}>
                {d.home}
              </Breadcrumb.Link>
            </Breadcrumb.Item>
            {trail.map((category, index) => (
              <Fragment key={category.id}>
                <Breadcrumb.Separator />
                <Breadcrumb.Item>
                  {index === trail.length - 1 ? (
                    <Breadcrumb.CurrentLink>{category.name}</Breadcrumb.CurrentLink>
                  ) : (
                    <Breadcrumb.Link
                      as={NextLink}
                      href={`/${locale}/kategorie/${encodeURIComponent(category.slug)}`}
                    >
                      {category.name}
                    </Breadcrumb.Link>
                  )}
                </Breadcrumb.Item>
              </Fragment>
            ))}
          </Breadcrumb.List>
        </Breadcrumb>
      </div>
      <div className="mt-6 flex flex-col items-start md:mt-4 md:flex-row">
        {catalog.configured && nodes.length > 0 && (
          <aside
            className={`${browseOpen ? "block" : "hidden"} w-full shrink-0 md:block md:w-n1-category-sidebar`}
            id="category-tree"
            ref={browseTree}
          >
            <div className="border-t-2 border-border-primary bg-fill-hover p-2">
              <TreeView
                className="md:n1-category-tree"
                data={browseNodes}
                defaultExpandedValue={trail.map((item) => item.id)}
                expandOnClick={false}
                onSelectionChange={({ selectedValue }) => {
                  const category = catalog.categories.find((item) => item.id === selectedValue[0]);
                  if (category) {
                    setBrowseOpen(false);
                    router.push(`/${locale}/kategorie/${encodeURIComponent(category.slug)}`);
                  }
                }}
                selectedValue={current ? [current.id] : []}
                selectionMode="single"
                size="md"
              >
                <TreeView.Label>{treeRoot?.name ?? d.menu}</TreeView.Label>
                <TreeView.Tree>
                  {browseNodes.map((node, index) => (
                    <CategoryTreeNode indexPath={[index]} key={node.id} node={node} />
                  ))}
                </TreeView.Tree>
              </TreeView>
            </div>
          </aside>
        )}
        <div className="w-full min-w-0 flex-1 md:px-3">
          <div className="relative mb-6 md:mb-3">
            <h1 className="text-2xl font-bold md:text-xl md:leading-8">{heading}</h1>
            <div
              aria-hidden="true"
              className="absolute bottom-0 hidden h-1 w-24 bg-primary md:block"
            />
          </div>
          {(description !== undefined || imageSrc !== undefined) && (
            <div className="mb-6 flex flex-col gap-4 md:mb-4 md:flex-row md:items-start">
              {imageSrc !== undefined && (
                <div className="relative size-32 shrink-0">
                  <Image
                    alt={imageAlt}
                    as={NextImage}
                    fill
                    objectFit="contain"
                    size="full"
                    sizes="128px"
                    src={imageSrc}
                  />
                </div>
              )}
              {description !== undefined && (
                <p className="whitespace-pre-line text-md leading-6">{description}</p>
              )}
            </div>
          )}
          {catalog.configured && nodes.length > 0 && (
            <div className="mb-6 md:hidden">
              <Button
                appearance="outline"
                aria-controls="category-tree"
                aria-expanded={browseOpen}
                block
                onClick={() => setBrowseOpen(!browseOpen)}
                severity="secondary"
                size="md"
              >
                {d.browseCategories}
              </Button>
            </div>
          )}
          {children.length > 0 && (
            <div className="mb-6 flex flex-col gap-6 md:n1-subcategories md:mb-3 md:grid md:grid-cols-4 md:gap-1">
              {childRows.map((row) => (
                <div
                  className="flex flex-wrap gap-x-2 gap-y-6 md:contents"
                  key={row.map(({ id }) => id).join("|")}
                >
                  {row.map((category) => (
                    <div className="max-w-full md:min-w-0" key={category.id}>
                      <LinkButton
                        appearance="outline"
                        as={NextLink}
                        block
                        href={`/${locale}/kategorie/${encodeURIComponent(category.slug)}`}
                        severity="secondary"
                        size="md"
                      >
                        {category.name}
                      </LinkButton>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {catalog.configured && (
            <CategoryProductCount dictionary={d} locale={locale} total={catalog.total} />
          )}
          {catalog.configured && catalog.products.length > 0 ? (
            <>
              <div className="md:hidden">
                <ListingCards catalog={catalog} dictionary={d} locale={locale} />
              </div>
              <div className="hidden md:block">
                <CatalogView
                  catalog={catalog}
                  dictionary={d}
                  locale={locale}
                  presentation="listing"
                  title={title}
                />
              </div>
            </>
          ) : (
            <CatalogView
              catalog={catalog}
              dictionary={d}
              locale={locale}
              presentation="listing"
              title={title}
            />
          )}
          {catalog.configured && (
            <CatalogPagination
              count={catalog.total}
              dictionary={d}
              mobileAlignment="start"
              page={catalog.page}
              pageSize={catalog.pageSize}
              pathname={pathname}
            />
          )}
          {longDescription !== undefined && (
            <div className="mt-8 whitespace-pre-line text-md leading-6">{longDescription}</div>
          )}
        </div>
      </div>
    </section>
  );
};
