import { readFileSync } from 'node:fs';
import { usageError, CliError } from './errors.js';
import { invocationSchema, readInvocation } from './input.js';
import { parseArgs } from 'node:util';
import { bodySchema, bodyTemplate, findById, findOperation, groups, meta, operations } from './catalog.js';
import { createAuthSession, login, logout } from './auth.js';
import { execute, validateOutputPath } from './client.js';
import { json, printRequestPreview, render, rootHelp, showOperation, uploadHelp } from './display.js';
import { interpolatePath, prepareBody, prepareQuery } from './request.js';
import { shortcuts } from './shortcuts.js';
import { installSkills, skillAgents } from './skill-install.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const version = {name:pkg.name, version:pkg.version, apiVersion:meta.version};
const flag = { type: 'boolean' };
const value = { type: 'string' };
const many = { type: 'string', multiple: true };
const flags = {
  help: { ...flag, short: 'h' }, version: { ...flag, short: 'V' }, json: flag, table: flag,
  human: flag, agent: value, input: value, verify: flag, filter: many, fields: many, query: many, attr: many, rel: many,
  include: value, sort: value, limit: value, all: flag, body: value, accept: value,
  output: { ...value, short: 'o' }, 'dry-run': flag, template: flag, full: flag,
  schema: flag, wait: flag, category: value, name: value,
};
const operationOptions = ['filter','fields','query','attr','rel','include','sort','limit','all','body',
  'accept','output','dry-run','template','full','schema','json','table'];
const resources = new Set(operations.map(op => op.resource));
const endpoints = new Map(operations.map(op => [op.method + ' ' + op.path, op]));
const groupLabels = new Map(groups.map(g => [g.id, g.label]));

function allow(opts, names) {
  const unknown = Object.keys(opts).find(k => !['help', 'human', 'json', 'machine'].includes(k) && !names.includes(k));
  if (unknown) throw usageError(`此命令不支持 --${unknown}`);
}
function checkArgs(args, max, usage) {
  if (args.length > max) throw usageError(`用法：${usage}`);
}
function list(rows, opts, format) {
  if (opts.machine) return json(rows);
  for (const row of rows) console.log(format(row));
}
function groupList(name, opts) {
  if (!name) {
    list(groups.map(g => ({id:g.id, label:g.label, resources:g.resources.length})), opts,
      g => `${g.id.padEnd(16)} ${g.label}（${g.resources} 个资源）`);
    if (!opts.machine) console.log('\n运行 catalog <分组> 查看资源，再用 <资源> --help 查看操作。');
    return;
  }
  const g = groups.find(g => g.id === name);
  if (!g) throw usageError('未知分组 ' + name + '，请运行 catalog 查看所有分组');
  list(g.resources, opts, r => r);
}
const localCommands = {
  skills: 'skills install [--agent 名称]  注册或补装用户级 Agent Skill。支持 ' + skillAgents.join(', ') + '。',
  login: 'login  依次输入 Key ID、Issuer ID 和 p8 密钥。支持输入文件路径或粘贴完整 PEM。',
  logout: 'logout  移除本机保存的凭据。',
  status: 'status [--verify] [--json]  查看本地登录信息。--verify 通过读取 App 列表验证当前访问权限。',
  catalog: 'catalog [分组] [--json]  列出功能分组或资源。',
  search: 'search <关键词...> [--limit 条数]  搜索命令名、功能分组、端点和 operationId。',
  shortcuts: 'shortcuts [--json]  查看常用任务及其用法。',
  run: 'run --input -|@文件|JSON [--dry-run]  运行一个 JSON 请求，run --schema 查看输入定义。',
  op: 'op <operationId> [资源ID] [选项]  运行苹果官方操作。用 --help 查看该操作的参数。',
};
const uploadShortcuts = Object.entries(uploadHelp).map(([name, [usage, description]]) => ({name, usage, description}));
const analyticsDownload = {name: 'analytics download', usage: '<segment-id> --output <file>', description: '下载并校验分析报告分片'};
const allShortcuts = [...shortcuts, ...uploadShortcuts, analyticsDownload];
function usageRow(s) {
  return `${[s.name, s.usage].filter(Boolean).join(' ')}    ${s.description}`;
}
function commandRows(name) {
  return operations.filter(op => op.resource === name).map(op => ({
    name: op.resource + ' ' + op.action, operationId:op.operationId, method: op.method, path: op.path, deprecated: op.deprecated,
  }));
}
function search(terms, opts) {
  if (!terms.length) throw usageError(localCommands.search);
  const words = terms.join(' ').trim().toLowerCase().split(/\s+/);
  const rows = [
    ...allShortcuts.map(s => ({name:s.name, description:s.description, usage:s.usage})),
    ...operations.map(op => ({name:op.resource+' '+op.action, group:op.group, topic:groupLabels.get(op.group),
      method:op.method, path:op.path, operationId:op.operationId})),
  ].filter(row => {
    const haystack = Object.values(row).join(' ').toLowerCase();
    return words.every(word => haystack.includes(word));
  });
  let limit = rows.length;
  if (opts.limit !== undefined) {
    limit = Number(opts.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) throw usageError('--limit 需要正整数');
  }
  if (!rows.length && !opts.machine) console.log('没有匹配的命令。可用 catalog 按功能浏览。');
  list(rows.slice(0, limit), opts, r => r.method ? `${r.name}    ${r.method} ${r.path}` : usageRow(r));
}

function mergeOptions(defaults, opts) {
  const merged = { ...defaults, ...opts };
  for (const key of ['filter','fields','query','attr','rel']) {
    if (defaults?.[key] && opts[key]) merged[key] = [...defaults[key], ...opts[key]];
  }
  return merged;
}

export async function main(argv, api = execute) {
  const { status, token } = createAuthSession();
  // Keep common descending sorts (e.g. --sort -uploadedDate) usable with strict option parsing.
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') { args.push(...argv.slice(i)); break; }
    if (argv[i] === '--sort' && /^-[A-Za-z][\w.,-]*$/.test(argv[i+1] || '')) args.push('--sort=' + argv[++i]);
    else args.push(argv[i]);
  }
  let { values: opts, positionals } = parseArgs({args, options:flags, allowPositionals:true});
  if (positionals[0] === 'help') {
    positionals = positionals.slice(1);
    opts.help = true;
  }
  if (opts.json && (opts.human || opts.table)) throw usageError('--json 和 --human/--table 只能选一项');
  opts.machine = !(opts.human || opts.table);
  const [name, action, ...rest] = positionals;
  if (opts.version) {
    allow(opts, ['version']);
    checkArgs(positionals, 0, 'appstore-connect-cli --version');
    return opts.machine ? json(version) : console.log(pkg.name + ' ' + pkg.version + ' · Apple API ' + meta.version);
  }
  if (!name) {
    allow(opts, []);
    if (!opts.machine) return rootHelp();
    return json({...version, groups:groups.length, resources:meta.resourceCount, operations:meta.operationCount,
      commands:localCommands, syntax:'<resource> <action> [id] [options]',
      discover:['search <keyword> [--limit N]', '<resource> --help', 'op <operationId> --schema', 'run --schema'],
      output:{success:'stdout: JSON', failure:'stderr: {error:{code,message,...}}', files:'--output <file>', human:'--human'}});
  }
  if (Object.hasOwn(localCommands, name) && opts.help && (name !== 'op' || !action)) {
    if (name === 'run' && opts.machine) return json({command:name, usage:localCommands[name], inputSchema:invocationSchema});
    return opts.machine ? json({command:name, usage:localCommands[name]}) : console.log(localCommands[name]);
  }
  if (name === 'skills') {
    allow(opts, ['agent']);
    if (action !== 'install' || rest.length) throw usageError(localCommands.skills);
    const result = await installSkills(opts.agent);
    const conflicts = result.registrations.filter(item => item.status === 'conflict');
    if (conflicts.length) {
      throw new CliError('FILE_ERROR', '同名 Skill 已存在，请检查目标位置：' + conflicts.map(item => item.target).join(', '));
    }
    if (opts.machine) return json(result);
    for (const item of result.registrations) console.log(item.status + '  ' + item.target);
    return;
  }
  if (['login','logout','status'].includes(name)) {
    checkArgs(positionals, 1, localCommands[name]);
    allow(opts, name === 'status' ? ['json','verify'] : []);
    if (name !== 'status') {
      const receipt = await (name === 'login' ? login : logout)({machine:opts.machine});
      if (opts.machine) json(receipt);
      return;
    }
    const account = await status();
    if (opts.verify) {
      if (!account) throw new CliError('AUTH_REQUIRED', '请先运行 appstore-connect-cli login');
      await api({ method:'GET', path:'/v1/apps', query:new URLSearchParams({limit:'1'}), token });
    }
    if (opts.machine) return json({loggedIn:Boolean(account), ...account, verified:opts.verify === true});
    if (!account) return console.log('尚未登录。运行 appstore-connect-cli login 保存凭据。');
    return console.log(`Key ID  ${account.keyId}\nIssuer ID  ${account.issuerId || '个人密钥'}\n凭据存储  ${account.storage === 'keychain' ? 'macOS 钥匙串' : '本地权限文件'}`
      + (opts.verify ? '\n已通过 Apple API 验证。' : ''));
  }
  if (name === 'run') {
    checkArgs(positionals, 1, localCommands.run);
    if (opts.schema) {
      allow(opts, ['schema']);
      return json(invocationSchema);
    }
    allow(opts, ['input', 'dry-run']);
    if (opts.input === undefined) throw usageError(localCommands.run);
    const invocation = await readInvocation(opts.input);
    // Place outer switches before the invocation's end-of-options delimiter.
    if (opts['dry-run']) invocation.unshift('--dry-run');
    if (opts.human) invocation.unshift('--human');
    return main(invocation, api);
  }
  if (name === 'catalog') {
    allow(opts, ['json']); checkArgs(positionals, 2, localCommands.catalog);
    return groupList(action, opts);
  }
  if (name === 'search') { allow(opts, ['limit']); return search(positionals.slice(1), opts); }
  if (name === 'shortcuts') {
    allow(opts, ['json']); checkArgs(positionals, 1, localCommands.shortcuts);
    return list(allShortcuts.map(({name, usage, description}) => ({name, usage, description})), opts, usageRow);
  }
  const qualified = name + ' ' + action;
  if (qualified === analyticsDownload.name) {
    if (opts.help && opts.machine) return json({...analyticsDownload, options:['--output', '--dry-run']});
    if (opts.help) return console.log(usageRow(analyticsDownload) + '\n--dry-run 离线查看下载步骤');
    allow(opts, ['output', 'dry-run', 'json']);
    const { downloadSegment } = await import('./analytics.js');
    return render(await downloadSegment(rest, opts, req => api({...req, token})), opts);
  }
  if (Object.hasOwn(uploadHelp, qualified)) {
    if (opts.help) {
      const shortcut = uploadShortcuts.find(s => s.name === qualified);
      if (opts.machine) return json({...shortcut, options:['--wait', '--dry-run', ...(name === 'assets' ? ['--category', '--name'] : [])]});
      console.log(usageRow(shortcut));
      return console.log((name === 'assets' ? '--category 类别   --name 备注名称   ' : '') + '--wait 等待处理完成   --dry-run 离线预览   --json 完整结果');
    }
    allow(opts, ['json','table','dry-run','wait', ...(name === 'assets' ? ['category','name'] : [])]);
    const { runUpload } = await import('./uploads.js');
    return render(await runUpload(action, rest, opts, req => api({...req, token})), opts);
  }
  if (!action) {
    if (name === 'op') throw usageError(localCommands.op);
    const aliases = allShortcuts.filter(s => s.name.startsWith(name + ' '));
    if (!aliases.length && !resources.has(name)) throw usageError(`未知命令 ${name}，使用 catalog 或 search 查找`);
    allow(opts, ['json']);
    const rows = [...aliases.map(({name, usage, description}) => ({name, usage, description})), ...commandRows(name)];
    return list(rows, opts, row => row.method
      ? `${row.name}    ${row.method} ${row.path}${row.deprecated ? '  [Apple 已弃用]' : ''}` : usageRow(row));
  }

  const shortcut = shortcuts.find(s => s.name === qualified);
  const op = shortcut ? endpoints.get(shortcut.method + ' ' + shortcut.path)
    : name === 'op' ? findById(action) : findOperation(name, action);
  if (!op) throw usageError(`未知命令 ${qualified}，可以运行 search ${action} 查找`);
  allow(opts, operationOptions);
  if (opts.help) {
    if (!opts.machine) return showOperation(op, shortcut);
    return json({command:shortcut?.name ?? op.resource + ' ' + op.action, usage:shortcut?.usage ?? op.parameters.filter(p => p.in === 'path').map(p => '<'+p.name+'>').join(' '),
      description:shortcut?.description, operationId:op.operationId, method:op.method, path:op.path, deprecated:op.deprecated,
      query:op.parameters.filter(p => p.in === 'query').map(p => p.name), requiresBody:op.requestBody?.required ?? false,
      responseTypes:op.responseTypes, schemaCommand:'op ' + op.operationId + ' --schema'});
  }
  if (opts.full && !opts.template) throw usageError('--full 需与 --template 一起使用');
  if (opts.schema) return json({method:op.method, path:op.path, operationId:op.operationId,
    parameters:op.parameters, requestBody:bodySchema(op), responseTypes:op.responseTypes});
  if (opts.template) {
    if (!op.requestBody) throw usageError('该操作没有请求体');
    return json(bodyTemplate(op, {all:opts.full, id:shortcut ? undefined : rest[0]}));
  }
  const expanded = shortcut ? shortcut.expand(rest) : {ids:rest};
  opts = mergeOptions(expanded.options, opts);
  const ids = expanded.ids ?? [];
  const path = interpolatePath(op, ids);
  const query = prepareQuery(op, opts);
  const body = await prepareBody(op, ids[0], opts);
  const accept = opts.accept ?? (op.responseTypes.includes('application/json') ? 'application/json' : op.responseTypes[0]);
  if (opts.accept && !op.responseTypes.includes(opts.accept)) throw usageError('该操作可用的响应格式为 ' + (op.responseTypes.join(', ') || '空响应'));
  if (opts.all && (op.method !== 'GET' || !accept?.includes('json'))) throw usageError('--all 仅适用于 JSON 列表');
  if (opts['dry-run']) {
    validateOutputPath(opts.output);
    return printRequestPreview({method:op.method, path, query, accept, body, output:opts.output, all:opts.all});
  }
  if (opts.machine && !opts.output && accept && !accept.endsWith('json') && !accept.startsWith('text/')) {
    throw usageError('二进制响应需要 --output 文件');
  }
  const result = await api({method:op.method, path, query, body, contentType:op.requestBody?.type,
    accept, all:opts.all, output:opts.output, token});
  render(result, opts);
}
