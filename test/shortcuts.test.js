import assert from 'node:assert/strict';
import test from 'node:test';
import { operations } from '../lib/catalog.js';
import { interpolatePath, prepareBody, prepareQuery } from '../lib/request.js';
import { shortcuts } from '../lib/shortcuts.js';

async function prepare(name, ...args) {
  const command = shortcuts.find(item => item.name === name);
  const op = operations.find(item => item.path === command.path && item.method === command.method);
  assert.ok(op, `No catalog entry for ${name}`);
  const { ids = [], options = {} } = command.expand(args);
  return {
    method: op.method, path: interpolatePath(op, ids),
    query: Object.fromEntries(prepareQuery(op, options)),
    body: await prepareBody(op, ids[0], options),
  };
}

test('every shortcut has a unique, callable command and enforces required arguments', async () => {
  const samples = {
    'apps find': ['com.example.cli'], 'versions list': ['app'], 'versions create': ['app', 'ios', '1.2.3'],
    'versions attach-build': ['version', 'build'], 'versions localizations': ['version'], 'versions whats-new': ['loc', '更新说明'],
    'versions release': ['version'], 'builds latest': ['app'], 'testflight groups': ['app'], 'testflight distribute': ['build', 'group'],
    'reviews list': ['app'], 'reviews respond': ['comment', '谢谢'], 'review list': ['app'], 'review create': ['app', 'IOS'],
    'review add-version': ['submission', 'version'], 'review submit': ['submission'], 'sales download': ['vendor'],
    'finance download': ['vendor', '2026-07'],
  };
  const generated = new Set(operations.map(op => op.resource + ' ' + op.action));
  assert.deepEqual(shortcuts.map(c => c.name).sort(), Object.keys(samples).sort());
  for (const command of shortcuts) {
    assert.ok(!generated.has(command.name), command.name + ' shadows a generated command');
    assert.throws(() => command.expand([]), /用法/);
    await prepare(command.name, ...samples[command.name]);
  }
});

test('version, review, and TestFlight shortcuts construct the correct linkage and attributes', async () => {
  assert.deepEqual((await prepare('versions attach-build', 'version', 'build')).body, { data: { type: 'builds', id: 'build' } });
  const create = (await prepare('versions create', 'app', 'ios', '1.2.3')).body.data;
  assert.equal(create.attributes.platform, 'IOS');
  assert.equal(create.attributes.versionString, '1.2.3');
  assert.deepEqual(create.relationships.app.data, { type: 'apps', id: 'app' });
  const add = (await prepare('review add-version', 'submission', 'version')).body.data.relationships;
  assert.deepEqual(add.reviewSubmission.data, { type: 'reviewSubmissions', id: 'submission' });
  assert.deepEqual(add.appStoreVersion.data, { type: 'appStoreVersions', id: 'version' });
  const submit = await prepare('review submit', 'submission');
  assert.equal(submit.path, '/v1/reviewSubmissions/submission');
  assert.equal(submit.body.data.attributes.submitted, true);
  const groups = (await prepare('testflight distribute', 'build', 'a', 'b')).body.data;
  assert.deepEqual(groups, [{ type: 'betaGroups', id: 'a' }, { type: 'betaGroups', id: 'b' }]);
  await assert.rejects(prepare('versions create', 'app', 'unsupported', '1.2.3'), /platform/);
});

test('latest builds and report downloads translate to Apple filters', async () => {
  assert.deepEqual((await prepare('builds latest', 'app')).query, { 'filter[app]': 'app', sort: '-uploadedDate', limit: '1' });
  const sales = (await prepare('sales download', 'vendor', '2026-07-04')).query;
  assert.deepEqual(sales, {
    'filter[vendorNumber]': 'vendor', 'filter[reportType]': 'SALES', 'filter[reportSubType]': 'SUMMARY',
    'filter[frequency]': 'DAILY', 'filter[reportDate]': '2026-07-04',
  });
  assert.equal((await prepare('finance download', 'vendor', '2026-07')).query['filter[regionCode]'], 'ZZ');
  assert.equal((await prepare('finance download', 'vendor', '2026-07', 'cn')).query['filter[regionCode]'], 'CN');
  await assert.rejects(prepare('finance download', 'vendor', '2026-07-04'), /YYYY-MM/);
});
