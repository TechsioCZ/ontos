"use client";

import StoreLink from "@/components/store-link";
import { Breadcrumb } from "@techsio/ui-kit/molecules/breadcrumb";
import { Fragment } from "react";
import { useDictionary } from "@/ontos/market-context";

interface BreadcrumbItem {
  href?: string;
  label: string;
}

export const StorefrontBreadcrumbs = ({
  className,
  items,
}: {
  className?: string;
  items: BreadcrumbItem[];
}) => {
  const { breadcrumbs } = useDictionary().header;
  return (
    <Breadcrumb aria-label={breadcrumbs} className={className} size="sm">
      <Breadcrumb.List>
        {items.map((item, index) => {
          const isCurrent = index === items.length - 1;

          return (
            <Fragment key={`${item.href ?? "current"}-${item.label}`}>
              <Breadcrumb.Item>
                {isCurrent || item.href === undefined || item.href === "" ? (
                  <Breadcrumb.CurrentLink>{item.label}</Breadcrumb.CurrentLink>
                ) : (
                  <Breadcrumb.Link as={StoreLink} href={item.href}>
                    {item.label}
                  </Breadcrumb.Link>
                )}
              </Breadcrumb.Item>
              {!isCurrent && <Breadcrumb.Separator />}
            </Fragment>
          );
        })}
      </Breadcrumb.List>
    </Breadcrumb>
  );
};
