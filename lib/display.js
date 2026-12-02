import { usageError } from './errors.js';
import { bodySchema, groups, meta } from './catalog.js';

const executable = 'appstore-connect-cli';
export const json = value => console.log(JSON.stringify(value));

function isCredentialField(name) {
  const field = name.replace(/[-_]/g, '');
  return /(?:password|passphrase|secret|token|privatekey|apikey|authorization|signature|demoaccountname)$/i.test(field)
    || /^(?:p8|jwt)$/i.test(field);
}

function previewValue(key, value) {
  if (isCredentialField(key)) return '[REDACTED]';
  if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return value;
  const url = new URL(value);
  let changed = Boolean(url.username || url.password);
  url.username = '';
  url.password = '';
  for (const name of new Set(url.searchParams.keys())) {
    if (name.split(/[\[\].]/).some(isCredentialField) || /^(?:key|sig|credential)$/i.test(name)) {
      url.searchParams.set(name, '[REDACTED]');
      changed = true;
    }
  }
  return changed ? url.href : value;
}

const callbackFields = new Map([['webhooks', 'url'], ['marketplaceWebhooks', 'endpointUrl']]);

function previewBody(body) {
  const data = body?.data;
  const field = callbackFields.get(data?.type);
  if (!field || typeof data.attributes?.[field] !== 'string') return body;
  // Callback paths and unnamed query parameters can themselves grant access.
  const callback = data.attributes[field];
  const url = URL.canParse(callback) ? new URL(callback) : null;
  const origin = url && (url.protocol === 'https:' || url.protocol === 'http:') ? url.origin : '[REDACTED]';
  return {...body, data:{...data, attributes:{...data.attributes, [field]:origin}}};
}

export function printRequestPreview({method, path, query, accept, body, output, all}) {
  const url = new URL(path, 'https://api.appstoreconnect.apple.com');
  url.search = query.toString();
  const preview = {dryRun:true, method, url:url.href, accept, body:previewBody(body), output, all};
  console.log(JSON.stringify(preview, previewValue));
}

export const uploadHelp = {
  'assets upload-image': ['<app-id> <file>', '上传图片到 App 素材库'],
  'assets upload-video': ['<app-id> <file>', '上传视频到 App 素材库'],
  'uploads send': ['<resource> <reservation-id> <file>', '向已有预留传送文件并提交'],
};

export function rootHelp() {
  console.log(`App Store Connect CLI · Apple API ${meta.version}
${groups.length} 个功能分组 · ${meta.resourceCount} 个资源 · ${meta.operationCount} 个操作

入门
  ${executable} login                      保存 Key ID、Issuer ID、p8 密钥
  ${executable} status [--verify]           查看登录状态或验证 API 访问
  ${executable} apps list                  列出可访问的 App
  ${executable} logout                     移除本机保存的凭据

发现命令（可离线使用）
  catalog [分组]             查看功能分组或该组的资源
  search <关键词...>         搜索命令、Apple 路径、分组或 operationId
  shortcuts                  列出常用任务的短命令
  skills install [--agent 名称]   注册随包提供的用户级 Skill
  <资源> --help              查看该资源的全部操作
  <资源> <操作> --help       查看路径、选项及支持的参数
  op <operationId>           按苹果官方操作名调用
  run --input -|@文件|JSON   使用结构化 JSON 请求，run --schema 查看格式

常用操作
  apps find com.example.app
  builds latest APP_ID
  versions create APP_ID IOS 1.2.0 --dry-run
  testflight distribute BUILD_ID GROUP_ID
  assets upload-image APP_ID ./screenshot.png --wait

请求与输出
  --filter 名称=值           如 --filter bundleId=com.example.app
  --fields 资源=字段,字段    如 --fields apps=name,bundleId
  --include 关联,关联        --sort=-字段   --limit 条数   --all 自动翻页
  --query 名称=值            使用 Apple 原始参数名
  --attr 属性=值             按接口类型构造请求体，可重复
  --rel 关联=资源ID          自动填充关联类型，可重复
  --body JSON|@文件|-        从参数、文件或标准输入读取完整 JSON
  --template [--full]        输出可编辑的请求体模板
  --schema                   输出参数、请求体定义及响应媒体类型
  --dry-run                  预览请求；无需凭据
  --human                    显示便于阅读的帮助或表格；默认输出紧凑 JSON
  --accept 媒体类型          选择接口提供的 JSON、CSV 或其他表示
  --output 文件              保存完整响应，适用于报表和下载`);
}

export function showOperation(op, shortcut) {
  const usage = shortcut ? [shortcut.name, shortcut.usage].filter(Boolean).join(' ') :
    [op.resource, op.action, ...Array.from(op.path.matchAll(/\{([^}]+)\}/g), m => '<' + m[1] + '>')].join(' ');
  console.log('用法  ' + executable + ' ' + usage);
  if (shortcut) console.log(shortcut.description);
  console.log(`${op.method} ${op.path}  ·  ${op.operationId}${op.deprecated ? '  ·  Apple 已弃用' : ''}`);
  const parameters = op.parameters.filter(p => p.in === 'query');
  if (parameters.length) {
    console.log('\n查询参数（* 表示必填，使用 --filter、--fields 或 --query）');
    for (const p of parameters) {
      const s = p.schema;
      const choices = (s.items || s).enum;
      const details = choices ? choices.join(', ') : s.maximum != null ? `最大 ${s.maximum}` : s.type;
      console.log(`  ${p.name}${p.required ? '*' : ''}  ${details}`);
    }
  }
  if (op.requestBody) {
    console.log('\n请求体  --body @文件 或 --body -；--template 输出示例，--schema 显示所有字段');
    const shape = bodySchema(op)?.properties?.data?.properties;
    for (const [section, label] of [['attributes', '--attr'], ['relationships', '--rel']]) {
      const sub = shape?.[section];
      if (sub?.properties) console.log('  ' + label + '  ' + Object.keys(sub.properties)
        .map(name => name + (sub.required?.includes(name) ? '*' : '')).join(', '));
    }
  }
  if (op.responseTypes.length) console.log('\n响应  ' + op.responseTypes.join(', '));
  console.log('预览  --dry-run     输出  --json | --table | --output 文件');
}

function table(document) {
  if (!document || !Object.hasOwn(document, 'data')) return json(document);
  const data = Array.isArray(document.data) ? document.data : [document.data];
  if (!data.length) return console.log('共 0 条记录');
  if (!data.every(item => item && typeof item.id === 'string' && typeof item.type === 'string')) return json(document);
  const keys = new Set(data.flatMap(item => Object.entries(item.attributes || {})
    .filter(([,value]) => value != null && typeof value !== 'object').map(([key]) => key)));
  const priority = ['name', 'bundleId', 'versionString', 'version', 'platform', 'appVersionState',
    'processingState', 'state', 'uploadedDate', 'email', 'referenceName', 'title', 'rating'];
  const fields = [...new Set([...priority.filter(k => keys.has(k)), ...keys])].slice(0, 6);
  const rows = data.map(item => {
    const row = { id: item.id };
    if (!fields.length) row.type = item.type;
    for (const key of fields) row[key] = item.attributes?.[key] ?? '';
    return row;
  });
  console.table(rows);
  if (document.links?.next) console.log('还有下一页，使用 --all 获取完整列表。');
}

export function render(result, opts) {
  if (result.kind === 'file') {
    if (opts.machine) return json({kind:'file', status:result.status, output:result.output, contentType:result.contentType, pages:result.pages});
    return console.error(`已保存到 ${result.output}`);
  }
  if (result.kind === 'empty') {
    if (opts.machine) return json({kind:'empty', status:result.status});
    return console.error(`操作成功（HTTP ${result.status}）`);
  }
  if (result.kind === 'text') {
    if (opts.machine) return json({kind:'text', status:result.status, contentType:result.contentType, data:result.data});
    return process.stdout.write(result.data);
  }
  if (result.kind === 'binary') {
    if (opts.machine || process.stdout.isTTY) throw usageError('二进制响应需要 --output 文件');
    return process.stdout.write(result.data);
  }
  if (opts.machine) return json(result.data);
  return table(result.data);
}
