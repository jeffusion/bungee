import { fail, list, record, string, type JsonRecord } from '../responses-codec/common';
import { fields, bool, integer } from './validation';

const countKeywords = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'];
// Google Schema.Type numbers start at 1 for STRING. Cloud Code sends these enum numbers.
const geminiTypes = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'] as const;

/** Gemini's Schema is an OpenAPI dialect, not JSON Schema. Preserve supported
 * constraints exactly and reject provider-specific ordering or unknown extensions.
 */
export function geminiSchemaToJson(raw: unknown, path: string, code = 'unsupported_request', depth = 0): JsonRecord {
  if (depth > 64) fail('resource_limit', 'Schema nesting exceeds the conversion limit', path);
  const s = record(raw, path);
  fields(s, ['type', 'format', 'title', 'description', 'nullable', 'enum', 'items', 'properties', 'required', 'minimum', 'maximum', 'pattern', ...countKeywords, 'anyOf', 'default', 'example'], path, code);
  const out: JsonRecord = {};
  if (s.type !== undefined) {
    const type = typeof s.type === 'number' ? geminiTypes[s.type - 1] : geminiTypes.find(name => name.toUpperCase() === s.type);
    if (!type) fail(code, 'Unknown Gemini schema type', `${path}.type`);
    out.type = type;
  }
  for (const key of ['format', 'title', 'description', 'minimum', 'maximum', 'pattern', 'default']) if (s[key] !== undefined) out[key] = s[key];
  for (const key of countKeywords) {
    const value = s[key];
    if (value === undefined) continue;
    // Gemini REST represents these int64 constraints as decimal strings.
    const count = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
    out[key] = integer(count, `${path}.${key}`);
  }
  if (s.example !== undefined) out.examples = [s.example];
  if (s.required !== undefined) out.required = list(s.required, `${path}.required`).map(v => string(v, `${path}.required`, true));
  if (s.enum !== undefined) out.enum = list(s.enum, `${path}.enum`).map(v => string(v, `${path}.enum`));
  if (s.items !== undefined) out.items = geminiSchemaToJson(s.items, `${path}.items`, code, depth + 1);
  if (s.properties !== undefined) { const properties = record(s.properties, `${path}.properties`); out.properties = Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, geminiSchemaToJson(schema, `${path}.properties.${name}`, code, depth + 1)])); }
  if (s.anyOf !== undefined) out.anyOf = list(s.anyOf, `${path}.anyOf`).map((v, i) => geminiSchemaToJson(v, `${path}.anyOf[${i}]`, code, depth + 1));
  if (s.nullable !== undefined && bool(s.nullable, `${path}.nullable`)) return { anyOf: [out, { type: 'null' }] };
  return out;
}
