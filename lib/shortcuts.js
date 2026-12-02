import { usageError } from './errors.js';
function shortcut(name, usage, description, method, path, build = (...ids) => ({ ids })) {
  const params = usage.split(' ');
  const min = params.filter(param => param.startsWith('<')).length;
  const max = usage.endsWith('...') ? Infinity : params.length;
  return {
    name, usage, description, method, path,
    expand(args) {
      if (args.length < min || args.length > max || args.some(arg => !arg.trim())) {
        throw usageError(`用法：appstore-connect-cli ${name} ${usage}`);
      }
      return build(...args);
    },
  };
}

export const shortcuts = [
  shortcut('apps find', '<bundle-id>', '按 Bundle ID 查找 App', 'GET', '/v1/apps', bundleId => ({
    options: { filter: ['bundleId=' + bundleId] },
  })),
  shortcut('versions list', '<app-id>', '列出 App 的商店版本', 'GET', '/v1/apps/{id}/appStoreVersions'),
  shortcut('versions create', '<app-id> <platform> <version>', '创建商店版本', 'POST', '/v1/appStoreVersions',
    (appId, platform, version) => ({
      options: { attr: ['platform=' + platform.toUpperCase(), 'versionString=' + version], rel: ['app=' + appId] },
    })),
  shortcut('versions attach-build', '<version-id> <build-id>', '为商店版本选择构建', 'PATCH', '/v1/appStoreVersions/{id}/relationships/build',
    (versionId, buildId) => ({
      ids: [versionId], options: { body: JSON.stringify({ data: { type: 'builds', id: buildId } }) },
    })),
  shortcut('versions localizations', '<version-id>', '列出版本的本地化信息', 'GET', '/v1/appStoreVersions/{id}/appStoreVersionLocalizations'),
  shortcut('versions whats-new', '<localization-id> <text>', '设置指定语言的版本更新说明', 'PATCH', '/v1/appStoreVersionLocalizations/{id}',
    (id, text) => ({ ids: [id], options: { attr: ['whatsNew=' + text] } })),
  shortcut('versions release', '<version-id>', '请求发布已获准手动发布的版本', 'POST', '/v1/appStoreVersionReleaseRequests',
    id => ({ options: { rel: ['appStoreVersion=' + id] } })),
  shortcut('builds latest', '<app-id>', '获取最近上传的一个构建', 'GET', '/v1/builds',
    id => ({ options: { filter: ['app=' + id], sort: '-uploadedDate', limit: '1' } })),
  shortcut('testflight groups', '<app-id>', '列出 App 的 TestFlight 测试组', 'GET', '/v1/apps/{id}/betaGroups'),
  shortcut('testflight distribute', '<build-id> <group-id>...', '将构建添加到一个或多个测试组', 'POST', '/v1/builds/{id}/relationships/betaGroups',
    (buildId, ...groups) => ({
      ids: [buildId], options: { body: JSON.stringify({ data: groups.map(id => ({ type: 'betaGroups', id })) }) },
    })),
  shortcut('reviews list', '<app-id>', '按最新时间列出用户评论', 'GET', '/v1/apps/{id}/customerReviews',
    id => ({ ids: [id], options: { sort: '-createdDate' } })),
  shortcut('reviews respond', '<review-id> <text>', '回复指定用户评论', 'POST', '/v1/customerReviewResponses',
    (reviewId, text) => ({ options: { attr: ['responseBody=' + text], rel: ['review=' + reviewId] } })),
  shortcut('review list', '<app-id>', '列出 App 的审核提交记录', 'GET', '/v1/reviewSubmissions',
    id => ({ options: { filter: ['app=' + id] } })),
  shortcut('review create', '<app-id> <platform>', '创建待提交的审核记录', 'POST', '/v1/reviewSubmissions',
    (appId, platform) => ({ options: { attr: ['platform=' + platform.toUpperCase()], rel: ['app=' + appId] } })),
  shortcut('review add-version', '<submission-id> <version-id>', '把商店版本加入审核记录', 'POST', '/v1/reviewSubmissionItems',
    (submissionId, versionId) => ({ options: { rel: ['reviewSubmission=' + submissionId, 'appStoreVersion=' + versionId] } })),
  shortcut('review submit', '<submission-id>', '将准备好的审核记录提交给苹果', 'PATCH', '/v1/reviewSubmissions/{id}',
    id => ({ ids: [id], options: { attr: ['submitted=true'] } })),
  shortcut('sales download', '<vendor-number> [yyyy-mm-dd]', '下载每日销售汇总报表', 'GET', '/v1/salesReports',
    (vendor, date) => {
      const filter = ['vendorNumber=' + vendor, 'reportType=SALES', 'reportSubType=SUMMARY', 'frequency=DAILY'];
      if (date) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw usageError('销售报表日期格式为 YYYY-MM-DD。');
        filter.push('reportDate=' + date);
      }
      return { options: { filter } };
    }),
  shortcut('finance download', '<vendor-number> <yyyy-mm> [region]', '下载苹果财月报表，默认汇总地区为 ZZ', 'GET', '/v1/financeReports',
    (vendor, month, region = 'ZZ') => {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw usageError('财务报表月份格式为 YYYY-MM。');
      return { options: { filter: ['vendorNumber=' + vendor, 'reportType=FINANCIAL', 'reportDate=' + month, 'regionCode=' + region.toUpperCase()] } };
    }),
];
