import type { ReactNode } from "react";

export const AccountHeading = ({
  children,
  description,
  title,
}: {
  children?: ReactNode;
  description?: ReactNode;
  title: string;
}) => {
  const showDescription = Boolean(description);
  const showActions = Boolean(children);
  return (
    <header className="mb-(--dimension-32) flex flex-wrap items-start justify-between gap-(--dimension-24)">
      <div className="min-w-0">
        <h1 className="text-(length:--sf-account-section-size) font-bold leading-(--sf-account-heading-leading)">
          {title}
        </h1>
        {showDescription ? (
          <p className="mt-(--dimension-12) text-(--sf-account-muted)">{description}</p>
        ) : (
          description
        )}
      </div>
      {showActions ? (
        <div
          className="flex max-w-full flex-wrap gap-(--dimension-16) [&>a]:min-h-(--sf-account-action-height) [&>a]:max-w-full [&>a]:whitespace-normal [&>a]:leading-(--sf-account-heading-leading)"
          data-account-heading-actions
        >
          {children}
        </div>
      ) : (
        children
      )}
    </header>
  );
};

export const AccountPanel = ({ children, title }: { children: ReactNode; title: string }) => (
  <section className="min-w-0 rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-24) max-sm:p-(--dimension-16)">
    <h2 className="mb-(--dimension-24) text-(length:--sf-account-section-size) font-bold leading-(--sf-account-heading-leading)">
      {title}
    </h2>
    {children}
  </section>
);
