// Stable categories consumed by scripts. Native filesystem errors are classified at the boundary.
const exitCodes = {
  INVALID_ARGUMENT: 2,
  AUTH_REQUIRED: 3, AUTHENTICATION_FAILED: 3, PERMISSION_DENIED: 3,
  APPLE_HTTP_ERROR: 4,
  NETWORK_ERROR: 5, FILE_ERROR: 5, LOCAL_ERROR: 5,
  INTERNAL_ERROR: 1,
};

export class CliError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    Object.assign(this, details);
  }
}

export const usageError = message => new CliError('INVALID_ARGUMENT', message);

export function httpCode(status) {
  if (status === 401) return 'AUTHENTICATION_FAILED';
  if (status === 403) return 'PERMISSION_DENIED';
  return 'APPLE_HTTP_ERROR';
}

function classify(error) {
  if (Object.hasOwn(exitCodes, error?.code)) return error.code;
  if (Number.isInteger(error?.status)) return httpCode(error.status);
  if (error?.code?.startsWith?.('ERR_PARSE_ARGS_')) return 'INVALID_ARGUMENT';
  const networkCode = error?.cause?.code || error?.code || '';
  if (/^(?:ECONN|ENET|EHOST|EAI_|ENOTFOUND|ETIMEDOUT|UND_ERR_)/.test(networkCode)
      || error?.name === 'AbortError') return 'NETWORK_ERROR';
  if (error?.syscall || /^(?:EACCES|ENOENT|EPERM|EISDIR|ENOTDIR|ENOSPC|EROFS|EEXIST|ELOOP|ERR_FS_)/.test(error?.code)) return 'FILE_ERROR';
  return 'INTERNAL_ERROR';
}

// Never print raw HTTP bodies, stack traces, nested arbitrary error metadata or storage URLs.
function scrub(text) {
  return String(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, '[REDACTED]')
    .replace(/https?:\/\/[^\s<>"']+/gi, '[URL]')
    .replace(/\b(?:Basic|Bearer)\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bMI[A-Za-z0-9+/=]{48,}/g, '[REDACTED]')
    .replace(/((?:["']?)(?:private[_-]?key|access[_-]?token|api[_-]?key|secret|token|password|authorization|signature|jwt|p8)(?:["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function appleErrors(errors) {
  return errors.filter(item => item && typeof item === 'object').map(item => {
    const entry = {};
    for (const key of ['id', 'status', 'code', 'title', 'detail']) {
      if (typeof item[key] === 'string') entry[key] = scrub(item[key]);
    }
    if (item.source) {
      const source = {};
      for (const key of ['pointer', 'parameter']) {
        if (typeof item.source[key] === 'string') source[key] = scrub(item.source[key]);
      }
      if (Object.keys(source).length) entry.source = source;
    }
    return entry;
  });
}

export function withContext(error, message, context) {
  const result = new CliError(classify(error), message, context);
  for (const key of ['status', 'retryable', 'retryAfter', 'rateLimit', 'errors', 'remoteSucceeded', 'resourceId']) {
    if (!Object.hasOwn(result, key) && error?.[key] != null) result[key] = error[key];
  }
  return result;
}

export function localFailure(error) {
  return classify(error) === 'INTERNAL_ERROR' ? new CliError('LOCAL_ERROR', error.message) : error;
}

export function formatFailure(failure, { human = false } = {}) {
  const code = classify(failure);
  const error = { code, message: scrub(failure?.message || '执行命令失败。') };
  if (Number.isInteger(failure?.status)) {
    error.status = failure.status;
    error.retryable = failure.status === 429 || failure.status === 408 || failure.status >= 500;
  }
  if (code === 'NETWORK_ERROR') error.retryable = true;
  if (typeof failure?.retryable === 'boolean') error.retryable = failure.retryable;
  if (failure?.remoteSucceeded === true) error.remoteSucceeded = true;
  for (const key of ['retryAfter', 'rateLimit', 'reservationId', 'resource', 'resourceId']) {
    if (failure?.[key] != null) error[key] = scrub(failure[key]);
  }
  if (Array.isArray(failure?.errors)) error.errors = appleErrors(failure.errors);
  if (failure?.recovery) {
    error.recovery = Object.fromEntries(['statusCommand', 'resumeCommand']
      .filter(key => typeof failure.recovery[key] === 'string').map(key => [key, scrub(failure.recovery[key])]));
  }
  return { error, exitCode: exitCodes[code], text: human ? '错误：' + error.message : JSON.stringify({ error }) };
}
