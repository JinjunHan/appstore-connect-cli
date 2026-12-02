import { usageError } from './errors.js';
import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { findById } from './catalog.js';
import { interpolatePath, prepareQuery } from './request.js';

const scalar = { type: ['string', 'number', 'boolean'] };
export const invocationSchema = {
  type: 'object',
  required: ['operationId'],
  additionalProperties: false,
  properties: {
    operationId: { type: 'string', minLength: 1 },
    path: { type: 'object', additionalProperties: { type: 'string', minLength: 1 } },
    query: { type: 'object', additionalProperties: { anyOf: [scalar, {type: 'array', items: scalar, minItems: 1}] } },
    body: {},
    all: {type: 'boolean'},
    dryRun: {type: 'boolean'},
    output: {type: 'string', minLength: 1},
    accept: {type: 'string', minLength: 1},
  },
};
const allowedFields = new Set(Object.keys(invocationSchema.properties));

function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw usageError(name + ' 需要 JSON 对象。');
  return value;
}

function nonemptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw usageError(name + ' 需要非空字符串。');
  return value;
}

function parseDocument(raw) {
  let doc;
  try {
    doc = JSON.parse(raw, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw usageError();
      return value;
    });
  } catch {
    throw usageError('输入需要有效的 JSON，数值须在可表示范围内。');
  }

  // JSON.parse keeps the last duplicate. In valid JSON, a quoted token followed
  // by a colon is an object member name. Decode it to catch escaped duplicates.
  const objects = [];
  for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?|[{}]/g)) {
    if (token[0] === '{') objects.push(new Set());
    else if (token[0] === '}') objects.pop();
    else if (token[1]) {
      const name = JSON.parse(token[0].slice(0, -1));
      const members = objects.at(-1);
      if (members.has(name)) throw usageError('输入的 JSON 对象包含重复字段 ' + name);
      members.add(name);
    }
  }
  return object(doc, '输入');
}

function queryEntries(query) {
  return Object.entries(object(query, 'query')).map(([name, value]) => {
    if (!name || name.includes('=')) throw usageError('query 需要 Apple 查询参数名。');
    const items = Array.isArray(value) ? value : [value];
    if (!items.length || items.some(item => !['string', 'number', 'boolean'].includes(typeof item))) {
      throw usageError('query.' + name + ' 需要字符串、数值、布尔值或非空标量数组。');
    }
    return name + '=' + items.join(',');
  });
}

export async function readInvocation(source) {
  nonemptyString(source, '--input');
  let raw = source;
  if (source === '-') {
    if (process.stdin.isTTY) throw usageError('--input - 需要通过管道或重定向提供 JSON。');
    raw = await text(process.stdin);
  } else if (source.startsWith('@')) {
    const filename = nonemptyString(source.slice(1), '@文件路径');
    raw = await readFile(filename, 'utf8');
  }
  const doc = parseDocument(raw);
  for (const key of Object.keys(doc)) {
    if (!allowedFields.has(key)) throw usageError('未知输入字段 ' + key);
  }
  const op = findById(nonemptyString(doc.operationId, 'operationId'));
  if (!op) throw usageError('未知的 Apple operationId，请用 search 或 catalog 查找。');
  const path = doc.path === undefined ? {} : object(doc.path, 'path');
  const names = Array.from(op.path.matchAll(/{([^}]+)}/g), match => match[1]);
  for (const name of Object.keys(path)) {
    if (!names.includes(name)) throw usageError('该操作不支持路径参数 ' + name);
  }
  const ids = names.map(name => nonemptyString(path[name], 'path.' + name));
  interpolatePath(op, ids);

  const args = ['op', op.operationId];
  const entries = doc.query === undefined ? [] : queryEntries(doc.query);
  prepareQuery(op, { query: entries });
  for (const entry of entries) args.push('--query=' + entry);
  if (Object.hasOwn(doc, 'body')) args.push('--body=' + JSON.stringify(doc.body));
  for (const key of ['output', 'accept']) {
    if (Object.hasOwn(doc, key)) args.push('--' + key + '=' + nonemptyString(doc[key], key));
  }
  for (const [field, flag] of [['all', '--all'], ['dryRun', '--dry-run']]) {
    if (!Object.hasOwn(doc, field)) continue;
    if (typeof doc[field] !== 'boolean') throw usageError(field + ' 需要布尔值。');
    if (doc[field]) args.push(flag);
  }
  if (ids.length) args.push('--', ...ids);
  return args;
}
