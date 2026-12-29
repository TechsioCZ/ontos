import { DateTime, Option } from 'effect';
import type { PriceList } from './price-list-reads.ts';

export const dateLabel = (language: string) => {
  const dates = new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Europe/Prague',
  });
  return (value: string) =>
    Option.match(DateTime.make(value), {
      onNone: () => '—',
      onSome: (date) => dates.format(DateTime.toEpochMillis(date)),
    });
};

/** This is typography, not an assignment to an old shop list. Never manufacture a mapping from an amount. */
export const priceListName = (list: Pick<PriceList, 'name'>, language: string) => {
  const match = /^SYMMY_(?<series>T\d+)_TRIDA_(?<tier>\d+)$/iu.exec(list.name)?.groups;
  return match === undefined
    ? list.name
    : `${match['series']} · ${language === 'en' ? 'Class' : 'Třída'} ${match['tier']}`;
};
