import { usageError } from './errors.js';
import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { bodySchema } from './catalog.js';

export function parseRequestJson(raw, name) {
  try {
    return JSON.parse(raw, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw usageError(`${name} 中的数值超出可表示范围。`);
      }
      return value;
    });
  } catch (error) {
    if (error.code === 'INVALID_ARGUMENT') throw error;
    // Native parser errors may quote the input, including credentials.
    throw usageError(`${name} 需要有效的 JSON。`);
  }
}

function pair(entry) {
  const index = entry.indexOf('=');
  if (index < 1) throw usageError(`参数需要 NAME=VALUE 格式，收到 ${entry}`);
  return [entry.slice(0, index), entry.slice(index + 1)];
}

function validateScalar(value, schema, name) {
  if (schema.enum && !schema.enum.includes(value)) {
    throw usageError(`${name} 的可选值为 ${schema.enum.join(', ')}`);
  }
  if (schema.type === 'integer' && !Number.isSafeInteger(value)) throw usageError(`${name} 需要整数`);
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) {
    throw usageError(`${name} 超出范围（${schema.minimum ?? '−∞'} 至 ${schema.maximum ?? '∞'}）`);
  }
  return value;
}

function scalar(raw, schema, name) {
  let value = raw;
  if (schema.type === 'integer' || schema.type === 'number') {
    value = Number(raw);
    if (!raw.trim() || !Number.isFinite(value)) throw usageError(`${name} 需要数字`);
  } else if (schema.type === 'boolean') {
    if (!['true', 'false'].includes(raw)) throw usageError(`${name} 需要 true 或 false`);
    value = raw === 'true';
  }
  return validateScalar(value, schema, name);
}

export function prepareQuery(op, options) {
  const params = new Map(op.parameters.filter(p => p.in === 'query').map(p => [p.name, p]));
  const query = new URLSearchParams();
  function add(name, value) {
    const param = params.get(name);
    // Apple also returns a cursor in links.next, including on operations that omit it from OpenAPI.
    if (name === 'cursor' && op.method === 'GET' && !param && params.has('limit')) {
      query.set(name, value);
      return;
    }
    if (!param) throw usageError(`${op.resource} ${op.action} 不支持查询参数 ${name}，可用 --help 查看`);
    const schema = param.schema;
    if (schema.type === 'array') {
      for (const item of value.split(',')) scalar(item, schema.items, name);
      if (query.has(name)) value = query.get(name) + ',' + value;
    } else {
      if (query.has(name)) throw usageError(`${name} 重复`);
      scalar(value, schema, name);
    }
    query.set(name, value);
  }
  for (const entry of options.query ?? []) add(...pair(entry));
  for (const option of ['filter', 'fields']) {
    for (const entry of options[option] ?? []) {
      const [field, value] = pair(entry);
      add(`${option}[${field}]`, value);
    }
  }
  for (const name of ['include', 'sort', 'limit']) if (options[name] !== undefined) add(name, options[name]);
  for (const p of params.values()) {
    if (p.required && !query.get(p.name)) throw usageError(`缺少必要查询参数 ${p.name}`);
  }
  return query;
}

export function interpolatePath(op, args) {
  const names = Array.from(op.path.matchAll(/\{([^}]+)\}/g), m => m[1]);
  if (args.length !== names.length) throw usageError(`用法：${op.resource} ${op.action} ${names.map(n => '<' + n + '>').join(' ')}`.trimEnd());
  let index = 0;
  return op.path.replace(/\{[^}]+\}/g, () => {
    const value = args[index++];
    if (!value || value === '.' || value === '..' || /[\/\\]/.test(value)) throw usageError('资源 ID 无效');
    return encodeURIComponent(value);
  });
}

function structuredBody(schema, id, options) {
  const shape = schema.properties?.data;
  const properties = shape?.properties;
  const type = properties?.type?.enum?.[0];
  if (!type || (!properties.attributes && !properties.relationships)) {
    throw usageError('此操作请使用 --body 传入 JSON，可用 --template 查看结构');
  }
  const data = { type };
  if (properties.id && id !== undefined) data.id = id;
  for (const entry of options.attr ?? []) {
    const [key, raw] = pair(entry);
    const fields = properties.attributes?.properties ?? {};
    if (!Object.hasOwn(fields, key)) throw usageError(`未知属性 ${key}`);
    const field = fields[key];
    data.attributes ??= Object.create(null);
    if (Object.hasOwn(data.attributes, key)) throw usageError(`属性 ${key} 重复`);
    if (['array', 'object'].includes(field.type)) {
      data.attributes[key] = parseRequestJson(raw, key);
    } else {
      data.attributes[key] = scalar(raw, field, key);
    }
  }
  for (const entry of options.rel ?? []) {
    const [key, relatedId] = pair(entry);
    const fields = properties.relationships?.properties ?? {};
    if (!Object.hasOwn(fields, key)) throw usageError(`未知关联 ${key}`);
    if (!relatedId) throw usageError(`${key} 需要资源 ID`);
    const field = fields[key].properties?.data;
    const multiple = field?.type === 'array';
    const types = (multiple ? field.items : field)?.properties?.type?.enum;
    if (types?.length !== 1) throw usageError(`${key} 的资源类型需要通过 --body 指定`);
    const related = { type: types[0], id: relatedId };
    data.relationships ??= Object.create(null);
    if (multiple) {
      (data.relationships[key] ??= { data: [] }).data.push(related);
    } else {
      if (Object.hasOwn(data.relationships, key)) throw usageError(`关联 ${key} 仅接受一个 ID`);
      data.relationships[key] = { data: related };
    }
  }
  return { data };
}

function checkAlternatives(value, options, at, keyword) {
  const failures = new Set();
  let matched = false;
  for (const option of options) {
    try {
      checkBody(value, option, at);
    } catch (error) {
      if (error.code !== 'INVALID_ARGUMENT') throw error;
      failures.add(error.message);
      continue;
    }
    if (keyword === 'anyOf') return;
    if (matched) throw usageError(`${at} 匹配了多个 oneOf 分支，只允许匹配一个`);
    matched = true;
  }
  if (!matched) throw usageError(`${at} 未匹配任何 ${keyword} 分支（${[...failures].join('；')}）`);
}

export function checkBody(value, spec, at) {
  if (spec === false) throw usageError(`不支持字段 ${at}`);
  if (spec == null || spec === true) return;
  if (spec.oneOf) checkAlternatives(value, spec.oneOf, at, 'oneOf');
  if (spec.anyOf) checkAlternatives(value, spec.anyOf, at, 'anyOf');
  if (value === null && spec.nullable) return;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const expected = spec.type === 'integer' ? 'number' : spec.type;
  if (expected && expected !== type) throw usageError(`${at} 的类型应为 ${spec.type}`);
  validateScalar(value, spec, at);
  if (type === 'object') {
    for (const key of spec.required ?? []) {
      if (!Object.hasOwn(value, key)) throw usageError(`缺少 ${at}.${key}`);
    }
    for (const [key, item] of Object.entries(value)) {
      const member = spec.properties && Object.hasOwn(spec.properties, key)
        ? spec.properties[key] : spec.additionalProperties;
      checkBody(item, member, at + '.' + key);
    }
  } else if (type === 'array') {
    for (const [index, item] of value.entries()) checkBody(item, spec.items, `${at}[${index}]`);
  }
}

export async function prepareBody(op, id, options) {
  const hasBody = options.body !== undefined;
  const hasFields = Boolean(options.attr?.length || options.rel?.length);
  if (hasBody && hasFields) throw usageError('--body 和 --attr/--rel 只能选一种');
  if (!hasBody && !hasFields) {
    if (op.requestBody?.required) throw usageError('该操作需要请求体，可用 --attr、--rel 或 --body，查看示例请用 --template');
    return undefined;
  }
  if (!op.requestBody) throw usageError('此操作没有请求体');
  const schema = bodySchema(op);
  let body;
  if (hasBody) {
    let source = options.body;
    if (source.startsWith('@')) source = await readFile(source.slice(1), 'utf8');
    else if (source === '-') source = await text(process.stdin);
    body = parseRequestJson(source, '--body');
  } else {
    body = structuredBody(schema, id, options);
  }
  checkBody(body, schema, 'body');
  // In a relationship operation data.id refers to the related resource.
  if (op.method === 'PATCH' && !op.path.includes('/relationships/') && id && body?.data?.id && body.data.id !== id) {
    throw usageError('请求体 data.id 与路径 ID 不一致');
  }
  return body;
}
