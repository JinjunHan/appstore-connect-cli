import assert from 'node:assert/strict';
import test from 'node:test';
import { bodySchema, bodyTemplate, findById, findOperation, groups, meta, operations } from '../lib/catalog.js';

test('each Apple route, operation ID, and generated command has one entry', () => {
  const paths = new Set(operations.map(op => op.path));
  const resources = new Set(operations.map(op => op.resource));
  assert.equal(paths.size, meta.pathCount);
  assert.equal(resources.size, meta.resourceCount);
  assert.equal(operations.length, meta.operationCount);
  assert.equal(new Set(operations.map(op => op.method + ' ' + op.path)).size, operations.length);
  assert.equal(new Set(groups.flatMap(g => g.resources)).size, resources.size);
  for (const op of operations) {
    assert.equal(findOperation(op.resource, op.action), op);
    assert.equal(findById(op.operationId), op);
    assert.ok(groups.find(g => g.id === op.group)?.resources.includes(op.resource));
    const pathParams = Array.from(op.path.matchAll(/\{([^}]+)\}/g), match => match[1]);
    assert.deepEqual(op.parameters.filter(p => p.in === 'path' && p.required).map(p => p.name), pathParams);
    assert.match(op.resource, /^[a-z0-9-]+$/);
    assert.match(op.action, /^[a-z0-9-]+$/);
  }
});

test('resolves current and deprecated versions, relationship IDs, rows and metrics', () => {
  const resource = 'app-store-version-experiments';
  assert.equal(findOperation(resource, 'create').path, '/v2/appStoreVersionExperiments');
  assert.equal(findOperation(resource, 'create-v1').path, '/v1/appStoreVersionExperiments');
  assert.equal(findOperation('apps', 'list-app-infos').path, '/v1/apps/{id}/appInfos');
  assert.equal(findOperation('apps', 'list-app-infos-ids').path, '/v1/apps/{id}/relationships/appInfos');
  assert.equal(findOperation('apps', 'metrics-beta-tester-usages').path, '/v1/apps/{id}/metrics/betaTesterUsages');
  assert.equal(findOperation('apps', 'create'), undefined);
});

test('request bodies resolve Apple references; templates retain resource and relationship identity', () => {
  for (const op of operations.filter(op => op.requestBody)) {
    assert.doesNotMatch(JSON.stringify(bodySchema(op)), /"#\/components\/schemas\//);
    assert.ok(Object.hasOwn(bodyTemplate(op), 'data'));
    assert.ok(Object.hasOwn(bodyTemplate(op, { all: true }), 'data'));
  }
  const apps = findOperation('apps', 'update');
  assert.deepEqual(bodyTemplate(apps, { id: 'A' }), { data: { type: 'apps', id: 'A' } });
  assert.ok(Object.hasOwn(bodyTemplate(apps, { all: true }).data.attributes, 'primaryLocale'));
  const link = findOperation('app-store-versions', 'set-build-id');
  assert.deepEqual(bodyTemplate(link, { id: 'V' }), { data: { type: 'builds', id: '<id>' } });
  const version = bodyTemplate(findOperation('app-store-versions', 'create'));
  assert.equal(version.data.relationships.app.data.type, 'apps');
  assert.equal(version.data.attributes.versionString, '<versionString>');
  const ordering = bodyTemplate(findOperation('app-asset-library-placement-ordering-requests', 'create'));
  assert.equal(ordering.data.relationships.orderedPlacements.data[0].type, 'appAssetLibraryPlacements');
  assert.equal(bodyTemplate(findOperation('apps', 'list')), null);
});

test('retains reporting media types, required parameters and field enums', () => {
  const sales = findOperation('sales-reports', 'list');
  assert.deepEqual(sales.responseTypes, ['application/a-gzip']);
  assert.ok(sales.parameters.find(p => p.name === 'filter[vendorNumber]').required);
  assert.ok(sales.parameters.find(p => p.name === 'filter[frequency]').schema.items.enum.includes('DAILY'));
  assert.ok(findOperation('apps', 'list').parameters.find(p => p.name === 'fields[apps]').schema.items.enum.includes('name'));
  assert.deepEqual(findOperation('subscription-offer-code-one-time-use-codes', 'get-values').responseTypes, ['text/csv']);
});
