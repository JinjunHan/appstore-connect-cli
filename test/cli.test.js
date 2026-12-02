import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { operations, bodyTemplate, meta } from '../lib/catalog.js';
import { main } from '../lib/cli.js';
import { interpolatePath, prepareBody } from '../lib/request.js';

const bin = fileURLToPath(new URL('../bin/appstore-connect-cli.js', import.meta.url));
async function cli(t) {
  const dir = await mkdtemp(join(tmpdir(), 'asc-cli-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (args, { input, preload } = {}) => spawnSync(process.execPath,
    [...(preload ? ['--import', preload] : []), bin, ...args], {
      input, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, APPSTORE_CONNECT_CLI_CONFIG_DIR: join(dir, 'auth') },
    });
  const ok = (args, options) => {
    const res = run(args, options);
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  return {dir, run, ok};
}

test('all command paths and all generated JSON templates are accepted by the request builder', async () => {
  for (const op of operations) {
    const ids = Array.from(op.path.matchAll(/\{[^}]+\}/g), () => 'example-id');
    assert.ok(!interpolatePath(op, ids).includes('{'), op.operationId);
    if (op.requestBody) {
      for (const all of [true, false]) {
        const body = bodyTemplate(op, { all, id: ids[0] });
        assert.deepEqual(await prepareBody(op, ids[0], {body: JSON.stringify(body)}), body, op.operationId);
      }
    }
  }
});

test('resource commands and structured input dispatch every official operation identically', async t => {
  t.mock.method(console, 'log', () => {});
  for (const op of operations) {
    const args = [op.resource, op.action];
    const doc = {operationId:op.operationId, query:{}};
    const id = op.path.includes('{id}') ? 'item-id' : undefined;
    if (id) {
      args.push(id);
      doc.path = {id};
    }
    for (const p of op.parameters.filter(p => p.in === 'query' && p.required)) {
      const schema = p.schema.items ?? p.schema;
      const sample = schema.enum?.[0] ?? (schema.type === 'boolean' ? true : schema.minimum ?? 1);
      args.push('--query', p.name + '=' + sample);
      doc.query[p.name] = sample;
    }
    if (op.requestBody) {
      doc.body = bodyTemplate(op, {id});
      args.push('--body', JSON.stringify(doc.body));
    }
    if (op.responseTypes.includes('application/a-gzip')) {
      doc.output = 'mock-report.gz';
      args.push('--output', doc.output);
    }
    const requests = [];
    const api = async request => {
      assert.equal(request.method, op.method, op.operationId);
      assert.equal(request.path, op.path.replace('{id}', id), op.operationId);
      const {token, ...options} = request;
      assert.equal(typeof token, 'function');
      requests.push({...options, query:request.query.toString()});
      return {kind:'json', data:{}};
    };
    await main(args, api);
    await main(['run', '--input', JSON.stringify(doc)], api);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1], op.operationId);
  }
});

test('offline discovery, typed attributes, queries, templates, and dry runs use the installed CLI syntax', async t => {
  const {ok, run} = await cli(t);
  assert.equal(JSON.parse(ok(['--version'])).apiVersion, meta.version);
  assert.match(ok(['catalog', 'reports']), /finance-reports/);
  assert.match(ok(['search', 'subscriptionPriceTiers_getCollection']), /subscription-price-tiers list/);
  assert.match(ok(['catalog', '--json']), /Game Center/);
  assert.match(ok(['builds', '--help']), /builds latest/);
  const created = JSON.parse(ok(['versions','create','app-1','ios','2.0','--attr','releaseType=MANUAL','--dry-run']));
  assert.deepEqual(created.body.data.attributes, {platform:'IOS', versionString:'2.0', releaseType:'MANUAL'});
  assert.equal(created.body.data.relationships.app.data.id, 'app-1');
  const sorted = new URL(JSON.parse(ok(['builds','list','--sort','-uploadedDate','--limit','2','--dry-run'])).url);
  assert.equal(sorted.searchParams.get('sort'), '-uploadedDate');
  const template = JSON.parse(ok(['app-store-versions','update','v1','--template','--full']));
  assert.equal(template.data.id, 'v1');
  assert.equal(JSON.parse(ok(['op','apps_getCollection','--schema'])).path, '/v1/apps');
  assert.match(run(['sales-reports','list','--dry-run']).stderr, /缺少必要查询参数/);
  assert.match(run(['apps','list','--limit','201','--dry-run']).stderr, /超出范围/);
  assert.match(run(['versions','create','app-1','bogus','1.0','--dry-run']).stderr, /platform/);
  assert.match(run(['apps','get','..','--dry-run']).stderr, /ID 无效/);
  assert.match(run(['logout','--dry-run']).stderr, /不支持/);
  for (const args of [
    ['webhooks','update','hook','--attr','enabled=false'],
    ['analytics','download','segment'],
  ]) {
    const invalidOutput = run([...args, '--output','missing/', '--dry-run']);
    assert.equal(invalidOutput.status, 5);
    assert.equal(JSON.parse(invalidOutput.stderr).error.code, 'FILE_ERROR');
    assert.equal(invalidOutput.stdout, '');
  }
});

test('login, authenticated API, paginated output, errors, and logout work across CLI processes', async t => {
  const {dir, run, ok} = await cli(t);
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve:'prime256v1'});
  const keyFile = join(dir, 'public.pem');
  await writeFile(keyFile, publicKey.export({type:'spki',format:'pem'}));
  const preload = join(dir, 'apple-fixture.mjs');
  await writeFile(preload, `
    import assert from 'node:assert/strict';
    import { verify } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    const key = readFileSync(${JSON.stringify(keyFile)});
    globalThis.fetch = async (url, req) => {
      assert.equal(url.origin, 'https://api.appstoreconnect.apple.com');
      assert.equal(url.pathname, '/v1/apps');
      const [header, payload, sig] = req.headers.get('authorization').slice(7).split('.');
      assert.ok(verify('sha256', Buffer.from(header + '.' + payload), {key, dsaEncoding:'ieee-p1363'}, Buffer.from(sig,'base64url')));
      if (url.searchParams.get('filter[name]') === 'denied') {
        return Response.json({errors:[{code:'TEST_DENIED',detail:'permission denied'}]}, {status:403});
      }
      const page = url.searchParams.has('cursor') ? 2 : 1;
      return Response.json({data:[{type:'apps',id:String(page)}],links:page===1?{next:'/v1/apps?cursor=next'}:{}});
    };
  `);
  const issuer = '01234567-89ab-cdef-0123-456789abcdef';
  const pem = privateKey.export({type:'pkcs8',format:'pem'});
  const login = run(['login'], {input:`TEST123456\n${issuer}\n${pem}`});
  assert.equal(login.stderr, '');
  assert.equal(JSON.parse(login.stdout).loggedIn, true);
  const opts = {preload};
  assert.equal(JSON.parse(ok(['status','--verify','--json'],opts)).verified, true);
  const output = join(dir, 'apps.json');
  const saved = run(['apps','list','--all','--output',output], opts);
  assert.equal(saved.stderr, '');
  assert.deepEqual(JSON.parse(saved.stdout), {kind:'file', status:200, output, contentType:'application/json', pages:2});
  assert.deepEqual(JSON.parse(await readFile(output)).data.map(app => app.id), ['1', '2']);
  const denied = run(['apps','list','--filter','name=denied'],opts);
  assert.equal(denied.status, 3);
  assert.equal(denied.stdout, '');
  const error = JSON.parse(denied.stderr).error;
  assert.equal(error.code, 'PERMISSION_DENIED');
  assert.equal(error.status, 403);
  assert.equal(error.errors[0].code, 'TEST_DENIED');
  ok(['logout']);
  assert.equal(JSON.parse(ok(['status','--json'])).loggedIn, false);
  assert.match(run(['apps','list'],opts).stderr, /login/);
});

test('machine discovery, help, and API output are single JSON values even in a terminal', async t => {
  const {run, ok} = await cli(t);
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    Object.defineProperty(process.stdout, 'isTTY', {value:true});
    Object.defineProperty(process.stdin, 'isTTY', {value:true});
  `);
  for (const args of [[], ['--version'], ['help','login'], ['help','builds'], ['help','review','submit'],
    ['catalog'], ['search','missing-example'], ['shortcuts'], ['status'], ['run','--schema'], ['uploads','send','--help']]) {
    const res = run(args, {preload});
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout.trimEnd().split('\n').length, 1);
    assert.ok(JSON.parse(res.stdout));
  }
  const results = JSON.parse(ok(['search', 'apps', '--limit', '2']));
  assert.equal(results.length, 2);
  assert.match(ok(['--help','--human']), /入门/);
});

test('structured stdin, file input, and CLI produce identical previews; outer dry-run cannot be disabled', async t => {
  const {dir, run, ok} = await cli(t);
  const doc = {operationId:'apps_getCollection', query:{'filter[bundleId]':'com.example.app', 'fields[apps]':['name','bundleId'],limit:1}, dryRun:false};
  const source = JSON.stringify(doc);
  const path = join(dir, 'request.json');
  await writeFile(path, source);
  const expected = JSON.parse(ok(['apps','find','com.example.app','--fields','apps=name,bundleId','--limit','1','--dry-run']));
  for (const [input, options] of [['-',{input:source}], ['@'+path, {}], [source, {}]]) {
    const actual = JSON.parse(ok(['run','--input',input,'--dry-run'], options));
    assert.deepEqual([...new URL(actual.url).searchParams].sort(), [...new URL(expected.url).searchParams].sort());
    assert.equal(actual.dryRun, true);
    assert.equal(actual.method, 'GET');
  }
  for (const [args, code] of [
    [['run','--input','{"operationId":"apps_getInstance"}'], 2],
    [['run','--input','@'+join(dir,'absent')], 5],
    [['sales','download','VENDOR'], 2],
  ]) {
    const res = run(args);
    assert.equal(res.stdout, '');
    assert.equal(res.status, code, res.stderr);
    assert.ok(JSON.parse(res.stderr).error.code);
  }
});

test('204 and text responses can be parsed without inspecting terminal or headers', async t => {
  const out = t.mock.method(console, 'log', () => {});
  await main(['versions','attach-build','v','b'], async () => ({kind:'empty',status:204}));
  let value = JSON.parse(out.mock.calls.at(-1).arguments[0]);
  assert.deepEqual(value, {kind:'empty', status:204});
  await main(['apps','list-app-price-points','app','--accept','text/csv'], async () =>
    ({kind:'text',status:200,contentType:'text/csv',data:'price,region\n1,US\n'}));
  value = JSON.parse(out.mock.calls.at(-1).arguments[0]);
  assert.deepEqual(value, {kind:'text',status:200,contentType:'text/csv',data:'price,region\n1,US\n'});
});

test('only previews redact credentials from attributes, body files and structured stdin', async t => {
  const {dir, ok} = await cli(t);
  const secret = 'fixture-webhook-secret';
  const password = 'fixture-review-password';
  const callback = 'https://fixture-user:fixture-pass@example.com:8443/hooks/fixture-path?code=fixture-code#fixture-fragment';
  const webhook = ['webhooks','update','hook','--attr','secret=' + secret, '--attr','name=Release','--attr','url=' + callback];
  const preview = JSON.parse(ok([...webhook, '--dry-run']));
  const attrs = preview.body.data.attributes;
  assert.equal(attrs.secret, '[REDACTED]');
  assert.equal(attrs.name, 'Release');
  assert.equal(attrs.url, 'https://example.com:8443');
  assert.match(preview.url, /\/v1\/webhooks\/hook$/);

  const body = {data:{type:'appStoreReviewDetails', id:'review', attributes:{
    demoAccountName:'fixture-user', demoAccountPassword:password, notes:'Testing login',
  }}};
  const file = join(dir, 'review.json');
  await writeFile(file, JSON.stringify(body));
  const review = ['app-store-review-details','update','review','--body','@' + file];
  const doc = {operationId:'appStoreReviewDetails_updateInstance', path:{id:'review'}, body};
  for (const raw of [ok([...review, '--dry-run']), ok(['run','--dry-run','--input','-'], {input:JSON.stringify(doc)})]) {
    assert.ok(!raw.includes(password));
    assert.ok(!raw.includes('fixture-user'));
    assert.deepEqual(JSON.parse(raw).body.data.attributes,
      {demoAccountName:'[REDACTED]', demoAccountPassword:'[REDACTED]', notes:'Testing login'});
  }
  t.mock.method(console, 'log', () => {});
  const sent = [];
  const api = async request => {
    sent.push(request.body);
    return {kind:'empty',status:204};
  };
  await main(webhook, api);
  await main(review, api);
  assert.equal(sent[0].data.attributes.secret, secret);
  assert.equal(sent[0].data.attributes.url, callback);
  assert.deepEqual(sent[1], body);
});

test('both webhook resources preview only the callback origin and send the original request', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const callback = 'https://sample:pass@example.test:8443/hooks/fixture-path?code=fixture-code#fixture-fragment';
  const simulatedApi = async request => {
    const field = request.body.data.type === 'webhooks' ? 'url' : 'endpointUrl';
    assert.equal(request.body.data.attributes[field], callback);
    return {kind:'empty', status:204};
  };
  const offline = () => assert.fail('a preview must not make a request');
  for (const op of operations.filter(op => ['webhooks','marketplace-webhooks'].includes(op.resource) && op.requestBody)) {
    const field = op.resource === 'webhooks' ? 'url' : 'endpointUrl';
    const body = bodyTemplate(op, {id:'fixture'});
    body.data.attributes = {...body.data.attributes, [field]:callback};
    const input = {operationId:op.operationId, body};
    if (op.path.includes('{id}')) input.path = {id:'fixture'};
    const args = ['run', '--input', JSON.stringify(input)];
    await main([...args, '--dry-run'], offline);
    const raw = logs.mock.calls.at(-1).arguments[0];
    assert.doesNotMatch(raw, /fixture-path|fixture-code|fixture-fragment|sample:pass/);
    assert.equal(JSON.parse(raw).body.data.attributes[field], 'https://example.test:8443');
    await main(args, simulatedApi);
  }
  await main(['marketplace-webhooks','update','fixture','--attr','endpointUrl=invalid-fixture','--dry-run'], offline);
  assert.equal(JSON.parse(logs.mock.calls.at(-1).arguments[0]).body.data.attributes.endpointUrl, '[REDACTED]');
  const marketing = 'https://example.test/product?lang=en';
  await main(['app-store-version-localizations','update','fixture','--attr', 'marketingUrl=' + marketing, '--dry-run'], offline);
  assert.equal(JSON.parse(logs.mock.calls.at(-1).arguments[0]).body.data.attributes.marketingUrl, marketing);
});
