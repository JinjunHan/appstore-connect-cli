// Generated data comes from Apple's OpenAPI file via scripts/generate-catalog.mjs.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const snapshot = JSON.parse(gunzipSync(readFileSync(new URL('../data/catalog.json.gz', import.meta.url))));
export const { meta, operations, groups } = snapshot;
const byCommand = new Map(operations.map(op => [op.resource + ' ' + op.action, op]));
const byId = new Map(operations.map(op => [op.operationId, op]));

export function findOperation(resource, action) {
  return byCommand.get(resource + ' ' + action);
}

export function findById(operationId) {
  return byId.get(operationId);
}

function expandRefs(value) {
  if (Array.isArray(value)) return value.map(expandRefs);
  if (value === null || typeof value !== 'object') return value;
  if (value.$ref) {
    const { $ref, ...extra } = value;
    return { ...expandRefs(snapshot.schemas[$ref.split('/').at(-1)]), ...expandRefs(extra) };
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, expandRefs(child)]));
}

export function bodySchema(operation) {
  return operation.requestBody ? expandRefs(snapshot.schemas[operation.requestBody.schema]) : null;
}

// Apple's alternatives can add nested requirements to properties defined by the parent.
function mergeBranch(base, option) {
  const merged = { ...base, ...option };
  if (base.required || option.required) merged.required = [...new Set([...(base.required ?? []), ...(option.required ?? [])])];
  if (base.properties && option.properties) {
    merged.properties = { ...base.properties };
    for (const [key, schema] of Object.entries(option.properties)) {
      merged.properties[key] = mergeBranch(base.properties[key] ?? {}, schema);
    }
  }
  return merged;
}

function sample(schema, name, all) {
  const { anyOf, oneOf, ...main } = schema;
  if (oneOf || anyOf) return sample(mergeBranch(main, (oneOf ?? anyOf)[0]), name, all);
  if (schema.enum?.length) return schema.enum[0];
  if (schema.type === 'object' || schema.properties) {
    const properties = Object.entries(schema.properties ?? {})
      .filter(([key]) => all || schema.required?.includes(key) || key === 'data')
      .map(([key, child]) => [key, sample(child, key, all)]);
    return Object.fromEntries(properties);
  }
  if (schema.type === 'array') return [sample(schema.items, name, all)];
  if (schema.type === 'integer' || schema.type === 'number') return schema.minimum ?? 0;
  if (schema.type === 'boolean') return false;
  if (schema.format === 'date-time') return '2000-01-01T00:00:00Z';
  if (schema.format === 'date') return '2000-01-01';
  if (schema.format === 'uri') return 'https://example.com/';
  return '<' + name + '>';
}

export function bodyTemplate(operation, { all = false, id } = {}) {
  const schema = bodySchema(operation);
  if (!schema) return null;
  const result = sample(schema, 'value', all);
  // Only the updated resource shares its path ID. Related IDs belong to other resources.
  if (id && operation.method === 'PATCH' && /^\/v\d+\/[^/]+\/\{id\}$/.test(operation.path) && Object.hasOwn(result.data ?? {}, 'id')) {
    result.data.id = id;
  }
  return result;
}
