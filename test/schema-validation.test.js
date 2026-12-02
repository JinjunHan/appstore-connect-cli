import assert from 'node:assert/strict';
import test from 'node:test';
import { bodyTemplate, findOperation } from '../lib/catalog.js';
import { checkBody, prepareBody } from '../lib/request.js';

function prepare(op, body) {
  return prepareBody(op, undefined, { body: JSON.stringify(body) });
}

const invalid = message => ({ code: 'INVALID_ARGUMENT', message });

test('placement and ordering requests accept alternative relationship combinations and enforce their parent schema', async () => {
  for (const [resource, alternateKeys] of [
    ['app-asset-library-placements', ['video', 'appStoreVersionLocalization']],
    ['app-asset-library-placement-ordering-requests', ['orderedPlacements', 'appCustomProductPageLocalization']],
  ]) {
    const op = findOperation(resource, 'create');
    const body = bodyTemplate(op);
    const full = bodyTemplate(op, { all: true });
    body.data.relationships = Object.fromEntries(alternateKeys.map(key => [key, full.data.relationships[key]]));
    assert.deepEqual(await prepare(op, body), body);
    assert.deepEqual(await prepare(op, full), full);

    delete body.data.type;
    await assert.rejects(prepare(op, body), invalid(/缺少 body\.data\.type/));
    body.data.type = full.data.type;
    delete body.data.relationships[alternateKeys[1]];
    await assert.rejects(prepare(op, body), invalid(/body\.data 未匹配任何 anyOf 分支/));
  }
});

test('placement validation also runs for --attr and --rel input', async () => {
  const op = findOperation('app-asset-library-placements', 'create');
  const options = { attr: ['placementType=APP_SCREENSHOT'], rel: ['image=asset'] };
  await assert.rejects(prepareBody(op, undefined, options), invalid(/anyOf.*appEventLocalization/));
  options.rel.push('appEventLocalization=target');
  const body = await prepareBody(op, undefined, options);
  assert.equal(body.data.relationships.appEventLocalization.data.id, 'target');
});

test('all five included-resource oneOf schemas accept alternative resource types and reject unmatched items', async () => {
  for (const [resource, action, type] of [
    ['app-custom-product-pages', 'create', 'appCustomProductPageVersions'],
    ['app-price-schedules', 'create', 'territories'],
    ['game-center-matchmaking-rule-set-tests', 'create', 'gameCenterMatchmakingTestRequests'],
    ['in-app-purchase-price-schedules', 'create', 'territories'],
    ['subscriptions', 'update', 'subscriptionPrices'],
  ]) {
    const op = findOperation(resource, action);
    const body = bodyTemplate(op, { all: true });
    body.included.push({ type });
    assert.deepEqual(await prepare(op, body), body);
    for (const item of [{ type: 'unlistedResource' }, {}, null]) {
      body.included[1] = item;
      await assert.rejects(prepare(op, body), invalid(/body\.included\[1\] 未匹配任何 oneOf 分支/));
    }
  }
});

test('matching the resource type still requires a valid nested payload and respects nullable fields', async () => {
  const op = findOperation('app-custom-product-pages', 'create');
  const body = bodyTemplate(op, { all: true });
  const localization = body.included[0];
  localization.attributes.promotionalText = null;
  assert.deepEqual(await prepare(op, body), body);
  localization.attributes.locale = null;
  await assert.rejects(prepare(op, body), invalid(/body\.included\[0\]\.attributes\.locale/));
  localization.attributes.locale = 'en-US';
  delete localization.relationships.placements.data[0].id;
  await assert.rejects(prepare(op, body), invalid(/relationships\.placements\.data\[0\]\.id/));
});

test('oneOf rejects overlapping alternatives while anyOf allows them, including nullable branches', () => {
  const alternatives = [{ required: ['image'] }, { required: ['video'] }];
  const check = (value, spec) => checkBody(value, spec, 'body.data');
  assert.throws(() => check({}, { oneOf: alternatives }), invalid(/未匹配任何 oneOf/));
  check({ video: 'v' }, { oneOf: alternatives });
  const both = { image: 'i', video: 'v' };
  assert.throws(() => check(both, { oneOf: alternatives }), invalid(/匹配了多个 oneOf/));
  check(both, { anyOf: alternatives });

  const nullableString = { type: 'string', nullable: true };
  check(null, { oneOf: [nullableString, { type: 'integer' }] });
  assert.throws(() => check(null, { oneOf: [nullableString, { type: 'integer', nullable: true }] }), invalid(/匹配了多个 oneOf/));
});

test('Game Center request dictionaries enforce their declared value types on CLI attributes and raw bodies', async () => {
  for (const [resource, field, actions] of [
    ['game-center-achievements', 'activityProperties', ['create','update','create-v1','update-v1']],
    ['game-center-leaderboards', 'activityProperties', ['create','update','create-v1','update-v1']],
    ['game-center-activities', 'properties', ['create','update']],
  ]) {
    for (const action of actions) {
      const op = findOperation(resource, action);
      const body = bodyTemplate(op, {all: true});
      body.data.attributes[field] = {level: '3'};
      assert.deepEqual(await prepare(op, body), body);
      body.data.attributes[field].level = 3;
      await assert.rejects(prepare(op, body), invalid(new RegExp('body\\.data\\.attributes\\.' + field + '\\.level')));
    }
    await assert.rejects(prepareBody(findOperation(resource, 'update'), 'fixture', {
      attr: [field + '={"level":false}'],
    }), invalid(/\.level/));
  }
});

test('additionalProperties preserves explicit members and unknown members allowed by the schema', () => {
  const properties = {label: {type: 'string'}};
  const doc = {label: 'rank', level: 3};
  checkBody(doc, {properties}, 'body');
  checkBody(doc, {properties, additionalProperties: true}, 'body');
  checkBody(doc, {properties, additionalProperties: {type: 'integer'}}, 'body');
  assert.throws(() => checkBody(doc, {properties, additionalProperties: false}, 'body'), invalid(/body\.level/));
});
