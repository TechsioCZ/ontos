import { Schema } from 'effect';
import { StockCorrectionIdSchema } from '../domain/stock-correction.ts';
import { StockQuantitySchema } from '../domain/stock-position.ts';
import { CustomerConfigurationIdSchema } from '../inventory-launch-scope.ts';
import { StockPositionRefSchema } from '../resources/stock-position.ts';
import { StockItemRefSchema } from '../resources/stock-item.ts';
import { StockLocationRefSchema } from '../resources/stock-location.ts';

export const RecordOpeningCountPayloadSchema = Schema.Struct({
  countId: StockCorrectionIdSchema,
  countReference: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300)),
  customerConfigurationId: CustomerConfigurationIdSchema,
  expectedPositionRevision: Schema.Literal(1),
  observedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  positionRef: StockPositionRefSchema,
  quantity: StockQuantitySchema,
  stockItemRef: StockItemRefSchema,
  stockLocationRef: StockLocationRefSchema,
});
export type RecordOpeningCountPayload = typeof RecordOpeningCountPayloadSchema.Type;
export {
  StockCorrectionErrorSchema as RecordOpeningCountErrorSchema,
  StockCorrectionResultSchema as RecordOpeningCountResultSchema,
} from '../domain/stock-correction.ts';
