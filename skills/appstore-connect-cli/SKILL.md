---
name: appstore-connect-cli
description: 使用 appstore-connect-cli 操作 Apple App Store Connect。适用于查询或更新 App、版本、本地化、审核及 TestFlight，下载报表，或把苹果官方 API 操作接入 Agent 自动化。
---

# App Store Connect CLI

使用 `appstore-connect-cli`。在该工具的源码目录中也可用 `node ./bin/appstore-connect-cli.js` 运行相同命令。Agent 使用默认机器输出。需要给人查看终端摘要时可加 `--human`。

## 定位操作与资源

已知快捷命令或官方 `operationId` 时可直接调用。需要发现能力时，优先 `search <关键词...>`，搜索结果提供命令名，官方操作还提供 `operationId` 和路径。只知道业务领域时用 `catalog`、`catalog <分组>` 或 `shortcuts`。用 `op <operationId> --schema` 查询该操作的路径参数、过滤条件、请求体与响应媒体类型。以上均可离线。

按用户提供的标识限定查询。例如 `apps find com.example.app` 按 Bundle ID 定位 App，从匹配项的 `data[].id` 获取 Apple 资源 ID。可继续用 `builds latest APP_ID` 查最近构建，或 `versions list APP_ID`、`versions localizations VERSION_ID` 按平台、版本、语言定位本地化 ID。已有目标 ID 就复用。多个匹配项需依据用户条件消歧。

列表默认读取一页。用受支持的过滤条件、`--fields` 和 `--limit` 缩小结果。检查 `links.next` 判断是否还有数据。确实需要全集时用 `--all`，或在结构化输入中设 `"all":true`。`limit` 是每页大小。

## 构造请求

资源命令适合简单查询和快捷操作。需要程序化构造参数时，使用 `run --input -` 传入一个 JSON 对象，也可用 `--input @request.json` 或内联 JSON。必填字段为 `operationId`。需要资源 ID 时写入 `path.id`。`query` 的键使用苹果的完整参数名，例如 `filter[bundleId]`、`fields[apps]`，值可为标量或数组。`body` 为完整的 JSON 请求体。按需设置 `all`、`dryRun`、`output`、`accept`。

以下命令只读取本地规范或预演请求，无需登录。

```sh
appstore-connect-cli search customer-reviews
appstore-connect-cli op appStoreVersionLocalizations_updateInstance --schema
appstore-connect-cli app-store-versions create --template
appstore-connect-cli run --input - <<'JSON'
{"operationId":"apps_getCollection","query":{"filter[bundleId]":"com.example.app","fields[apps]":["name","bundleId"],"limit":1},"dryRun":true}
JSON
```

准备写入时，可用 `--template` 取得最小请求体，按目标查询 `--schema` 补充需要变更的字段。`--body -` 接受 stdin，`--body @body.json` 接受文件。下面仅预演修改一个本地化记录。

```sh
appstore-connect-cli app-store-version-localizations update EXAMPLE_LOC --dry-run --body - <<'JSON'
{"data":{"type":"appStoreVersionLocalizations","id":"EXAMPLE_LOC","attributes":{"whatsNew":"改进了离线同步。"}}}
JSON
```

将示例标识和内容替换为用户指定值。用户要求预演时保留 `--dry-run` 或 `"dryRun":true`。用户已授权执行且目标明确时，在授权范围内执行真实请求。真实写入后以 Apple 响应或回读状态确认结果。首次执行需要本地保存的凭据。遇到缺少凭据时，让用户在自己的终端执行一次 `appstore-connect-cli login`，按提示输入 Key ID、Issuer ID 和 p8。后续调用自动复用。

预演会将 Webhook 密钥、审核演示账号及密码显示为 `[REDACTED]`。Webhook 回调地址只显示协议、主机和端口。执行时复用原始输入文件或 stdin。

## 读取结果与恢复

检查进程退出码。成功时 stdout 是一个紧凑 JSON 值，Apple 资源响应保留 `data`、`included` 和 `links` 等原始字段。获取文件用 `--output 路径` 或结构化输入的 `output`，例如 `sales download VENDOR_NUMBER YYYY-MM-DD --output sales.tsv.gz`。以命令成功和实际输出文件确认下载完成。

失败时读取 stderr JSON 中的 `error.code` 和 `error.message`。退出码 2 表示参数错误，按 schema 修正。退出码 3 表示凭据或权限问题，4 表示其他 Apple HTTP 错误，可查 `error.status` 和 `error.errors`。退出码 5 表示网络、文件或本地执行失败，1 表示内部错误。读取请求遇到限流时遵守 `error.retryAfter`。

若 `error.remoteSucceeded` 为 `true`，Apple 已接受写请求。按 `error.resourceId` 或已有标识查询资源，单独处理响应读取、文件保存或上传指纹清理错误。在收到响应头前断开时，写入结果未知，应按目标 ID、版本号或关联回查 Apple 端现状。

上传超时后，用 `error.recovery.statusCommand` 查询 `error.reservationId`。续传使用与首次上传内容相同的文件。已有分片但缺少本地指纹记录时，应创建新预留并完整上传。
