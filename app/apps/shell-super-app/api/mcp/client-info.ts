import type { ServerContext } from '@modelcontextprotocol/server';
import { Option, Schema } from 'effect';

// The supported stateless revision repeats this envelope on every request. Never retain client state across grants.
const envelopeSchema = Schema.Struct({
  'io.modelcontextprotocol/clientInfo': Schema.Struct({
    name: Schema.String,
    title: Schema.optionalKey(Schema.String),
    version: Schema.String,
  }),
});
const clientText = (value: string) => value.slice(0, 128).toWellFormed().replaceAll('\0', '');
export const mcpClientInfo = (envelope: ServerContext['mcpReq']['envelope']) => {
  const decoded = Schema.decodeUnknownOption(envelopeSchema)(envelope);
  if (Option.isNone(decoded)) {
    return null;
  }
  const { name, title, version } = decoded.value['io.modelcontextprotocol/clientInfo'];
  const info = { name: clientText(name), version: clientText(version) };
  return title === undefined ? info : { ...info, title: clientText(title) };
};
