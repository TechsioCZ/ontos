import type { Link as LocalizedLink } from '@modern-js/plugin-i18n/runtime';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Icon } from '@techsio/ui-kit/atoms/icon';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { SearchForm } from '@techsio/ui-kit/molecules/search-form';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  ComponentProps,
  ComponentType,
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import { recordLink } from './record-link.ts';
import { searchResourceTypeLabel } from './search-resource-type-labels.ts';
import type { ShellSearchSuggestionsState } from './shell-search-suggestions.ts';

type SuggestionLinkProps = ComponentProps<typeof LocalizedLink>;

export interface ShellSearchBarProps {
  /** The module's navigation label in the reader's language; a module the navigation does not name shows its id. */
  readonly moduleLabel: (moduleId: string) => string | undefined;
  readonly onDismissSuggestions: () => void;
  readonly onSearch: (query: string) => void;
  readonly onValueChange: (value: string) => void;
  /** The Shell's route link, so a suggestion opens like any other Shell destination. */
  readonly SuggestionLink: ComponentType<SuggestionLinkProps>;
  readonly suggestions: ShellSearchSuggestionsState;
  readonly value: string;
}

interface SuggestionTargetProps extends Pick<SuggestionLinkProps, 'onBlur' | 'onClick' | 'onKeyDown' | 'onMouseDown'> {
  readonly label: string;
  readonly link: ReturnType<typeof recordLink>;
  readonly SuggestionLink: ComponentType<SuggestionLinkProps>;
}

/** A suggestion opens where its owner declared; a record kind no page opens is named without a link. */
const SuggestionTarget = ({ label, link, SuggestionLink, ...handlers }: SuggestionTargetProps) =>
  link === undefined ? (
    <span>{label}</span>
  ) : (
    <SuggestionLink data-search-suggestion="" {...handlers} {...link}>
      {label}
    </SuggestionLink>
  );

/** "/" or Ctrl/⌘+K focuses the search unless the person is already typing into a field. */
const isFocusShortcut = (event: KeyboardEvent): boolean => {
  if (event.defaultPrevented || event.altKey) {
    return false;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    return true;
  }
  if (event.key !== '/' || event.ctrlKey || event.metaKey) {
    return false;
  }
  const active = document.activeElement;
  return active === null || active.closest('input, textarea, select, [contenteditable]') === null;
};

/** A press keeps focus in the field (Safari never focuses a clicked link), so the list stays until the click lands. */
const keepFieldFocus = (event: { readonly preventDefault: () => void }) => {
  event.preventDefault();
};

const suggestionStatus = (
  suggestions: ShellSearchSuggestionsState,
): 'empty' | 'forbidden' | 'loading' | 'none' | 'unavailable' => {
  if (suggestions.status === 'loading' || suggestions.status === 'unavailable' || suggestions.status === 'forbidden') {
    return suggestions.status;
  }
  return suggestions.status === 'ready' && suggestions.groups.length === 0 ? 'empty' : 'none';
};

/**
 * The Shell's global search: one wide controlled field centred in the top bar with the first matches below it as
 * ordinary links. Arrow keys move between the field and the matches, Escape closes them, and Enter in the field
 * opens the full results page.
 */
export const ShellSearchBar = ({
  moduleLabel,
  onDismissSuggestions,
  onSearch,
  onValueChange,
  SuggestionLink,
  suggestions,
  value,
}: ShellSearchBarProps) => {
  const { language, t } = useModernI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (isFocusShortcut(event)) {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, []);

  const open = focused && suggestions.status !== 'idle';
  const status = suggestionStatus(suggestions);
  const suggestionLinks = (): HTMLElement[] => [
    ...(rootRef.current?.querySelectorAll<HTMLElement>('[data-search-suggestion]') ?? []),
  ];

  const handleBlur = (event: ReactFocusEvent<HTMLElement>) => {
    if (rootRef.current?.contains(event.relatedTarget) !== true) {
      setFocused(false);
    }
  };

  const handleSubmit = () => {
    const query = value.trim();
    if (query.length > 0) {
      onDismissSuggestions();
      onSearch(query);
    }
  };

  const returnToField = () => {
    inputRef.current?.focus();
  };

  const handleFieldKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && open) {
      const [first] = suggestionLinks();
      if (first !== undefined) {
        event.preventDefault();
        first.focus();
      }
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      onDismissSuggestions();
    }
  };

  const handleSuggestionKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const links = suggestionLinks();
    const index = links.indexOf(event.currentTarget);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = links[index + (event.key === 'ArrowDown' ? 1 : -1)];
      if (next === undefined) {
        returnToField();
      } else {
        next.focus();
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      returnToField();
      onDismissSuggestions();
    }
  };

  return (
    <div className="relative w-full" ref={rootRef}>
      <SearchForm className="w-full" gapped onSubmit={handleSubmit} onValueChange={onValueChange} value={value}>
        <SearchForm.Control className="relative">
          <Icon
            aria-hidden
            className="pointer-events-none absolute start-150 top-1/2 z-20 -translate-y-1/2 text-fg-secondary"
            icon="token-icon-search"
            size="sm"
          />
          <SearchForm.Input
            aria-controls={panelId}
            aria-expanded={open}
            aria-keyshortcuts="/ Control+K Meta+K"
            aria-label={t('shell.search.label')}
            autoComplete="off"
            className="ps-500"
            enterKeyHint="search"
            onBlur={handleBlur}
            onFocus={() => setFocused(true)}
            onKeyDown={handleFieldKeyDown}
            placeholder={t('shell.search.placeholder')}
            ref={inputRef}
          />
          <SearchForm.ClearButton aria-label={t('shell.search.clear')} onBlur={handleBlur} />
        </SearchForm.Control>
      </SearchForm>
      <section
        aria-label={t('shell.search.suggestions.label')}
        className={`popup-surface-base absolute inset-x-0 top-full z-30 mt-100 grid max-h-96 gap-100 overflow-y-auto p-150 ${open ? '' : 'hidden'}`}
        id={panelId}
      >
        <div aria-live="polite">
          {status === 'loading' ? (
            <StatusText status="default">{t('shell.search.suggestions.loading')}</StatusText>
          ) : null}
          {status === 'unavailable' ? (
            <StatusText showIcon status="error">
              {t('shell.search.unavailable')}
            </StatusText>
          ) : null}
          {status === 'forbidden' ? <StatusText status="default">{t('shell.search.notGranted')}</StatusText> : null}
          {status === 'empty' && suggestions.status === 'ready' ? (
            <StatusText status="default">
              {t('shell.search.suggestions.empty', { query: suggestions.query })}
            </StatusText>
          ) : null}
        </div>
        {suggestions.status === 'ready'
          ? suggestions.groups.map((group) => (
              <div className="grid gap-50" key={group.moduleId}>
                <h2
                  className="px-200 font-medium text-fg-secondary text-xs uppercase"
                  id={`${panelId}-${group.moduleId}`}
                >
                  {moduleLabel(group.moduleId) ?? group.moduleId}
                </h2>
                <ul aria-labelledby={`${panelId}-${group.moduleId}`} className="grid gap-50">
                  {group.suggestions.map((suggestion) => (
                    <li
                      className="flex items-center justify-between gap-100 px-200 py-50"
                      key={`${suggestion.ref.resourceType}:${suggestion.ref.resourceId}`}
                    >
                      <span className="grid min-w-0 gap-0">
                        <SuggestionTarget
                          label={suggestion.title ?? t('shell.search.name_hidden')}
                          link={recordLink(suggestion)}
                          onBlur={handleBlur}
                          onClick={onDismissSuggestions}
                          onKeyDown={handleSuggestionKeyDown}
                          onMouseDown={keepFieldFocus}
                          SuggestionLink={SuggestionLink}
                        />
                        {suggestion.context === undefined ? null : (
                          <span className="truncate text-fg-secondary text-xs">{suggestion.context}</span>
                        )}
                      </span>
                      <Badge appearance="outline" severity="neutral" size="sm">
                        {searchResourceTypeLabel(suggestion.ref.resourceType, language) ??
                          t('shell.search.type_unknown')}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          : null}
        {suggestions.status === 'ready' && suggestions.groups.length > 0 ? (
          <Button
            appearance="ghost"
            block
            onBlur={handleBlur}
            onClick={handleSubmit}
            onMouseDown={keepFieldFocus}
            severity="secondary"
            size="sm"
          >
            {t('shell.search.suggestions.all', { query: suggestions.query })}
          </Button>
        ) : null}
      </section>
    </div>
  );
};
