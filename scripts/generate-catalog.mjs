#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const source = 'https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip';
const target = fileURLToPath(new URL('../data/catalog.json.gz', import.meta.url));
const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);
const actions = {
  getCollection: 'list',
  getInstance: 'get',
  createInstance: 'create',
  updateInstance: 'update',
  deleteInstance: 'delete',
  getToManyRelated: 'list-@',
  getToOneRelated: 'get-@',
  getToManyRelationship: 'list-@-ids',
  getToOneRelationship: 'get-@-id',
  createToManyRelationship: 'add-@-ids',
  deleteToManyRelationship: 'remove-@-ids',
  replaceToManyRelationship: 'set-@-ids',
  updateToOneRelationship: 'set-@-id',
  getMetrics: 'metrics-@',
};

// Classify the owning resource so each operation has exactly one primary location.
const categories = [
  ['testflight', 'TestFlight 测试与反馈', /^(beta|buildBeta|preReleaseVersions)/],
  ['builds', '构建与后台资源', /^(build|backgroundAsset)/],
  ['review', 'App 审核与发布', /^(reviewSubmission|appStoreReview|appStoreVersion(PhasedRelease|ReleaseRequest|Submission)|routingAppCoverage)/],
  ['storefront', '商店页面、素材与推广', /^(appAsset|appCustomProduct|appEvent|appPreview|appScreenshot|appStoreVersion(Experiment|Promotion|Localization)|nomination)/],
  ['pricing', 'App 定价与销售地区', /^(appPrice|appAvailabilit|endAppAvailability|territor)/],
  ['purchases', 'App 内购买项目', /^(inAppPurchase|promotedPurchase)/],
  ['subscriptions', '订阅与优惠', /^(subscription|winBackOffer|retention)/],
  ['game-center', 'Game Center', /^gameCenter/],
  ['reviews', '客户评论与回复', /^customerReview/],
  ['provisioning', '证书、标识符与设备', /^(bundleId|certificate|device|profile|merchantId|passTypeId)/],
  ['test-accounts', '沙盒测试账户', /^sandboxTester/],
  ['users', '用户、角色与邀请', /^(user|actor)/],
  ['app-clips', 'App Clips', /^appClip/],
  ['xcode-cloud', 'Xcode Cloud 与代码仓库', /^(ci[A-Z]|scm)/],
  ['reports', '分析、销售、财务与诊断', /^(analyticsReport|salesReport|financeReport|diagnosticSignature)/],
  ['distribution', '替代分发与市场', /^(alternativeDistribution|marketplace)/],
  ['webhooks', 'Webhook 与投递', /^webhook/],
  ['apps', 'App 信息、版本与合规', /^(app|accessibilityDeclaration|ageRatingDeclaration|endUserLicenseAgreement|androidToIos)/],
  ['other', '其他资源', /.*/],
];

function kebab(value) {
  return value.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2').replaceAll('_', '-').toLowerCase();
}

function makeOperation(path, method, item, operation) {
  const [, version, resourceName] = path.split('/');
  const suffix = operation.operationId.split('_').at(-1);
  const action = actions[suffix]?.replace('@', kebab(path.split('/').at(-1)))
    ?? kebab(operation.operationId);
  const content = Object.entries(operation.requestBody?.content ?? {});
  if (content.length > 1 || content.some(([, value]) => !value.schema?.$ref)) {
    throw new Error('Unsupported request body shape: ' + operation.operationId);
  }
  const requestBody = content.length ? {
    type: content[0][0],
    schema: content[0][1].schema.$ref.split('/').at(-1),
    required: operation.requestBody.required === true,
  } : null;
  const params = new Map();
  for (const param of [...(item.parameters ?? []), ...(operation.parameters ?? [])]) {
    params.set(param.in + ':' + param.name, param);
  }
  const responseTypes = Object.entries(operation.responses)
    .filter(([code]) => code.startsWith('2'))
    .flatMap(([, value]) => Object.keys(value.content ?? {}));
  return {
    group: categories.find(([, , pattern]) => pattern.test(resourceName))[0],
    resource: kebab(resourceName), action, method: method.toUpperCase(), path, version,
    operationId: operation.operationId, deprecated: operation.deprecated === true,
    parameters: [...params.values()], requestBody, responseTypes: [...new Set(responseTypes)],
  };
}

function requestSchemas(operations, components) {
  const schemas = {};
  function include(name) {
    if (Object.hasOwn(schemas, name)) return;
    if (!Object.hasOwn(components, name)) throw new Error('Missing schema ' + name);
    schemas[name] = components[name];
    collectRefs(schemas[name]);
  }
  function collectRefs(value) {
    if (!value || typeof value !== 'object') return;
    if (value.$ref) {
      if (!value.$ref.startsWith('#/components/schemas/')) throw new Error('External schema reference: ' + value.$ref);
      include(value.$ref.split('/').at(-1));
    }
    Object.values(value).forEach(collectRefs);
  }
  for (const op of operations) if (op.requestBody) include(op.requestBody.schema);
  return schemas;
}

function generate(bytes) {
  const spec = JSON.parse(bytes);
  if (spec.info?.title !== 'App Store Connect API' || !spec.paths || !spec.components?.schemas) {
    throw new Error('Input is not the Apple App Store Connect OpenAPI specification.');
  }
  const operations = [];
  const byCommand = Map.groupBy(
    Object.entries(spec.paths).flatMap(([path, item]) => Object.entries(item)
      .filter(([method]) => httpMethods.has(method))
      .map(([method, op]) => makeOperation(path, method, item, op))),
    op => op.resource + ' ' + op.action,
  );
  // The current version takes the short name. Keep every older version addressable.
  for (const entries of byCommand.values()) {
    entries.sort((a, b) => Number(b.version.slice(1)) - Number(a.version.slice(1)));
    for (const [index, entry] of entries.entries()) {
      if (index) entry.action += '-' + entry.version;
      operations.push(entry);
    }
  }
  operations.sort((a, b) => {
    const left = a.resource + ' ' + a.action;
    const right = b.resource + ' ' + b.action;
    return left < right ? -1 : Number(left > right);
  });
  const commands = new Set(operations.map(op => op.resource + ' ' + op.action));
  const ids = new Set(operations.map(op => op.operationId));
  if (commands.size !== operations.length || ids.size !== operations.length || ids.has(undefined)) {
    throw new Error('Duplicate command or missing/duplicate Apple operation ID.');
  }
  const groups = categories.map(([id, label]) => ({
    id, label, resources: [...new Set(operations.filter(op => op.group === id).map(op => op.resource))],
  })).filter(group => group.resources.length);
  const meta = {
    version: spec.info.version, openapi: spec.openapi, source,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    pathCount: Object.keys(spec.paths).length, operationCount: operations.length,
    resourceCount: new Set(operations.map(op => op.resource)).size,
  };
  return { meta, groups, operations, schemas: requestSchemas(operations, spec.components.schemas) };
}

async function download(directory) {
  const archive = join(directory, 'openapi.zip');
  execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--max-time', '120', '--output', archive, source]);
  return execFileSync('unzip', ['-p', archive, 'openapi.oas.json'], { maxBuffer: 64 * 1024 * 1024 });
}

const { values } = parseArgs({ options: { input: { type: 'string' }, check: { type: 'boolean' } } });
const directory = await mkdtemp(join(tmpdir(), 'asc-openapi-'));
try {
  const spec = values.input ? await readFile(values.input) : await download(directory);
  const catalog = generate(spec);
  const bytes = gzipSync(JSON.stringify(catalog), { level: 9 });
  if (values.check) {
    // Compare decompressed content across zlib versions.
    const { gunzipSync } = await import('node:zlib');
    if (!gunzipSync(await readFile(target)).equals(gunzipSync(bytes))) throw new Error('Catalog differs from the supplied Apple OpenAPI specification.');
  } else {
    const temp = target + '.tmp-' + process.pid;
    try {
      await writeFile(temp, bytes, { flag: 'wx' });
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }
  console.log(`Apple API ${catalog.meta.version} · ${catalog.meta.operationCount} operations · ${catalog.meta.pathCount} paths · ${catalog.meta.resourceCount} resources`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
