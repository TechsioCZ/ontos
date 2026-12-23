import { Match, Schema } from 'effect';
import type { RepresentationFormat, RepresentationKind } from './contracts.ts';

export const RepresentationTextAdapterSchema = Schema.Literals(['txt', 'csv', 'html']);
export type RepresentationTextAdapter = typeof RepresentationTextAdapterSchema.Type;

export type RepresentationCapability =
  | {
      readonly adapter: RepresentationTextAdapter;
      readonly extractorId: string;
      readonly extractorVersion: '1';
      readonly kind: 'deterministic';
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: 'adapter_missing' | 'model_not_activated';
    };

export const REPRESENTATION_FORMATS = [
  'jpeg',
  'png',
  'webp',
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'txt',
  'csv',
  'odt',
  'html',
] as const satisfies readonly RepresentationFormat[];

const unavailable: RepresentationCapability = { kind: 'unavailable', reason: 'adapter_missing' };

/** This is extraction capability, not a Media upload allowlist or a declaration of full format coverage. */
export const DETERMINISTIC_TEXT_CAPABILITIES = {
  csv: { adapter: 'csv', extractorId: 'core.search.csv', extractorVersion: '1', kind: 'deterministic' },
  docx: unavailable,
  html: { adapter: 'html', extractorId: 'core.search.html', extractorVersion: '1', kind: 'deterministic' },
  jpeg: unavailable,
  odt: unavailable,
  pdf: unavailable,
  png: unavailable,
  pptx: unavailable,
  txt: { adapter: 'txt', extractorId: 'core.search.txt', extractorVersion: '1', kind: 'deterministic' },
  webp: unavailable,
  xlsx: unavailable,
} as const satisfies Record<RepresentationFormat, RepresentationCapability>;

export const representationCapability = (
  format: RepresentationFormat,
  kind: RepresentationKind,
): RepresentationCapability =>
  Match.value(kind).pipe(
    Match.when('text_extraction', () => DETERMINISTIC_TEXT_CAPABILITIES[format]),
    Match.whenOr(
      'text_embedding',
      'image_embedding',
      'model_description',
      () => ({ kind: 'unavailable', reason: 'model_not_activated' }) as const,
    ),
    Match.whenOr('ocr', 'visual', 'human_metadata', () => unavailable),
    Match.exhaustive,
  );
