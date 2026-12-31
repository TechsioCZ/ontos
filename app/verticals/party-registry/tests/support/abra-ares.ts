import { Schema } from 'effect';
import { AresSubjectEvidenceSchema } from '../../shared/domain/ares-evidence.ts';

const ico = '27082440';
const instant = '2026-12-01T00:00:00.000Z';

export const evidence = (dic: string) =>
  Schema.decodeEffect(AresSubjectEvidenceSchema)({
    cacheAgeSeconds: 0,
    observedAt: instant,
    servedAt: instant,
    provider: 'ares',
    providerChangedOn: null,
    providerRecordRef: null,
    queryIco: ico,
    status: 'FOUND',
    subject: {
      ico,
      dic,
      businessName: null,
      dissolvedOn: null,
      establishedOn: null,
      legalFormCode: null,
      registeredAddress: {
        countryCode: 'CZ',
        municipality: 'Praha',
        postalCode: '11000',
        street: 'Test',
        buildingNumber: '2',
        orientationNumber: '1',
        municipalityPart: null,
        formatted: null,
      },
    },
  });
