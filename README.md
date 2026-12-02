# App Store Connect CLI

在终端管理 App、版本、TestFlight、审核、内购、订阅、签名资源和报表。命令目录依据苹果 2026 年 11 月 18 日发布的 App Store Connect API **4.6.1** 生成，覆盖 **18 个功能分组、210 个资源、1,032 条路径、1,342 个操作**。所有命令的帮助和请求体模板都可离线查看。[苹果版本公告](https://developer.apple.com/news/releases/release-20261118b/) · [API 能力概览](https://developer.apple.com/app-store-connect/api/) · [官方 OpenAPI 规范](https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip)

## 让 AI 自动安装

把下面整段复制给 Codex、Claude Code 或 Cursor 等能操作终端的 AI。

```text
请直接在这台电脑上安装 appstore-connect-cli 和配套 Agent Skill。

1. 在 macOS、Linux 或 Windows 的 WSL 中，确认 Node.js 为 22 或更高版本，且 npm 可用。
2. 打开 https://github.com/JinjunHan/appstore-connect-cli/releases/latest，
   从同一正式版本下载 appstore-connect-cli-<版本号>.tgz 和 SHA256SUMS 到临时目录。
   核对安装包的 SHA-256；匹配后，用 npm install --global 安装刚校验过的本地 .tgz 文件。
3. 运行 appstore-connect-cli --version，核对版本号；再运行 appstore-connect-cli skills install，
   确认注册结果为 installed 或 current。如果出现 conflict，请保留已有 Skill 并告诉我冲突位置。
4. 运行 appstore-connect-cli apps list --limit 1 --dry-run，确认返回的 JSON 中 dryRun 为 true。
   最后告诉我安装的版本、Skill 注册结果和预演结果。首次登录由我自己在终端运行
   appstore-connect-cli login 并输入密钥。
```

## 安装与登录

需要 Node.js 22 或更高版本。下列命令从 GitHub Release 安装 CLI 和随包的 Agent Skill。运行时只使用 Node.js 内置模块。

```sh
npm install --global https://github.com/JinjunHan/appstore-connect-cli/releases/download/v1.0.1/appstore-connect-cli-1.0.1.tgz
appstore-connect-cli --version
appstore-connect-cli login
```

从源码安装可在仓库根目录运行 `npm install --global .`。[下载 v1.0.1 安装包和 SHA-256 校验文件](https://github.com/JinjunHan/appstore-connect-cli/releases/tag/v1.0.1)。

登录会依次提示输入 **Key ID**、**Issuer ID**、**p8 密钥**。第三项可直接输入苹果下载的 `.p8` 文件路径，也可以粘贴包含首尾标记的完整 PEM，以回车结束。个人 API 密钥在 Issuer ID 处直接回车。钥匙可在 App Store Connect 的「用户和访问」中创建。[苹果密钥创建指南](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)

macOS 默认把凭据保存在登录钥匙串。Linux 使用当前用户的配置目录，目录权限为 `0700`、凭据文件为 `0600`。Windows 可通过 WSL 使用 Linux 版本。工具保存密钥内容，之后可以移动原始 p8 文件。每条命令在首次需要认证时读取一次凭据，后续翻页、上传和验证都使用同一身份签发十分钟有效的 ES256 JWT。切换登录账号后，新命令使用新账号。需要独立配置时，可以将 `APPSTORE_CONNECT_CLI_CONFIG_DIR` 指向专用目录，凭据将保存到该目录下的权限文件。[苹果 JWT 说明](https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests)

```sh
appstore-connect-cli status            # 查看当前保存的 Key ID 等信息
appstore-connect-cli status --verify   # 向 Apple 读取一条 App 记录，验证该权限
appstore-connect-cli apps list        # 后续终端会话可直接使用
appstore-connect-cli logout           # 清除本地凭据
```

`login` 会在本地验证密钥格式。苹果端的密钥有效性、角色和可访问的 App 范围，在实际请求时校验。再次运行 `login` 可切换密钥。开发时也可以直接运行 `./bin/appstore-connect-cli.js --help`。

## 给 AI Agent 调用

终端和管道默认遵循相同的机器接口。调用方先检查退出码，再按以下约定解析对应的流。

| 结果 | 退出码 | 数据位置与结构 |
| --- | --- | --- |
| Apple JSON 响应 | 0 | stdout 一个紧凑 JSON 值，保留 Apple 的 `data`、`included`、`links` 等字段 |
| HTTP 空响应 | 0 | stdout 返回如 `{"kind":"empty","status":204}` |
| 下载保存成功 | 0 | 文件写入 `--output` 指定的路径，stdout 回执含 `kind:"file"`、`output`、`status`、`contentType` 和 `pages` |
| CSV 或其他文本 | 0 | stdout 返回 `kind:"text"` 和字符串 `data`；用 `--output` 可直接保存原文。二进制报表须指定输出文件 |
| 参数或请求结构错误 | 2 | stderr 一个 JSON 对象，含 `error.code` 和 `error.message` |
| 登录或权限问题 | 3 | `error.code` 区分 `AUTH_REQUIRED`、`AUTHENTICATION_FAILED`、`PERMISSION_DENIED` |
| 其他 Apple HTTP 错误 | 4 | 可读取 `error.status`、`error.errors`、`error.retryable`，限流时可能含 `retryAfter` |
| 网络、文件或本地执行异常 | 5 | 读取 `error.code` 确定失败环节 |
| 未分类的内部异常 | 1 | 读取 `error.message` |

`--help`、`--version`、`catalog`、`search` 也默认输出 JSON。`search <词> --limit 5` 可限制发现结果的数量。需要文本帮助、终端表格、CSV 或二进制 stdout 时，可显式使用 `--human`。首次交互式登录会在终端提示输入密钥。

结构化请求使用 `run --input -` 从 stdin 读取一个 JSON 对象，也支持 `--input @request.json` 或内联 JSON。用 `run --schema` 获取输入协议，用 `op <operationId> --schema` 获取对应 Apple 接口的参数和请求体。下列命令可直接离线运行。

```sh
appstore-connect-cli run --dry-run --input - <<'JSON'
{"operationId":"apps_getCollection","query":{"filter[bundleId]":"com.example.reader","fields[apps]":["name","bundleId"],"limit":1}}
JSON
```

外层 `--dry-run` 始终强制预演，包括输入对象显式指定 `"dryRun":false` 时。真实写请求遇到连接中断，应根据资源 ID 或查询条件核对 Apple 当前状态，再决定是否重试。

Apple 已返回 2xx 后，若 CLI 读取响应正文或保存文件失败，stderr 会保留 HTTP 状态，并返回 `error.remoteSucceeded: true` 和 `error.retryable: false`。此时应查询已写入的资源。若回执含 `error.resourceId`，可直接用它查询。写请求使用 `--output` 时，CLI 会在发送前检查目标并创建临时文件，输出路径应包含文件名。

### 配套 Skill

全局安装时，npm 的安装脚本把随包的 `appstore-connect-cli` Skill 注册到当前用户的技能目录。打开新的本地 Agent 会话后，即可按任务描述调用；在 Codex 中也可显式使用 `$appstore-connect-cli`。发布包中的说明文件为 `skills/appstore-connect-cli/SKILL.md`。

| 本地 Agent | 默认发现目录 |
| --- | --- |
| [Codex](https://developers.openai.com/codex/skills/)、[Cursor](https://cursor.com/docs/skills)、[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills)、[Gemini CLI](https://geminicli.com/docs/cli/skills/) | `~/.agents/skills/` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `~/.claude/skills/`，可用 `CLAUDE_CONFIG_DIR` 指定配置目录 |

如果 npm 禁用了安装脚本，可运行 `appstore-connect-cli skills install` 补装。要只注册特定 Agent，可用 `appstore-connect-cli skills install --agent claude-code`。作为项目依赖安装时仅随包提供 Skill；全局安装时也可设置 `APPSTORE_CONNECT_CLI_SKIP_SKILLS=1` 跳过注册。同名自定义 Skill 会保留。远程 Agent 需要在它实际运行的环境中安装 CLI 和 Skill。

## 查找功能

| 想做的事 | 命令 |
| --- | --- |
| 浏览所有功能分组 | `appstore-connect-cli catalog` |
| 找到订阅相关资源 | `appstore-connect-cli catalog subscriptions` |
| 查看资源支持的全部操作 | `appstore-connect-cli subscriptions --help` |
| 查找操作名、路径或关键词 | `appstore-connect-cli search subscriptionPriceTiers` |
| 查看接口允许的筛选、排序和字段 | `appstore-connect-cli builds list --help` |
| 按苹果文档里的 operationId 调用 | `appstore-connect-cli op apps_getCollection --limit 10` |
| 查看常用任务及其参数 | `appstore-connect-cli shortcuts` |

功能目录含 App 信息与合规、商店页面与素材、审核与发布、构建、TestFlight、价格与销售地区、内购、订阅、Game Center、评论、证书与设备、沙盒账号、用户与角色、App Clips、Xcode Cloud、报表与诊断、替代分发、Webhook。资源关系也有独立命令，例如 `apps list-app-infos` 读取关联资源，`apps list-app-infos-ids` 只读取关联 ID。相同操作有多个 API 版本时，短命令指向较新版本，其他版本在资源帮助中带版本后缀；弃用状态也会显示。

## 常用工作流

以下命令中的大写 ID、文件名、版本号和供应商编号需替换为你的值。App ID 是 `apps find` 返回的 `data[].id`。

**查应用、版本与构建**

```sh
appstore-connect-cli apps find com.example.app
appstore-connect-cli versions list APP_ID --filter platform=IOS
appstore-connect-cli builds latest APP_ID
appstore-connect-cli apps list --fields apps=name,bundleId,sku --all --json
```

**准备版本、分发测试与提审**

```sh
appstore-connect-cli versions create APP_ID IOS 1.2.0 --attr releaseType=MANUAL --dry-run
appstore-connect-cli versions attach-build VERSION_ID BUILD_ID
appstore-connect-cli versions localizations VERSION_ID
appstore-connect-cli versions whats-new LOCALIZATION_ID '优化了启动速度。'
appstore-connect-cli testflight groups APP_ID
appstore-connect-cli testflight distribute BUILD_ID GROUP_ID
appstore-connect-cli review create APP_ID IOS
appstore-connect-cli review add-version SUBMISSION_ID VERSION_ID
appstore-connect-cli review submit SUBMISSION_ID
appstore-connect-cli versions release VERSION_ID
```

`--dry-run` 显示方法、目标 URL 和请求体。Webhook 的 `secret`、审核演示账号和密码等凭据字段显示为 `[REDACTED]`。Webhook 和 Marketplace Webhook 的回调地址只显示协议、主机和端口。执行时使用原始输入。创建审核记录后，从响应中取得 `SUBMISSION_ID`，添加版本，再提交。最后的发布命令适用于已通过审核且等待手动发布的版本。

**上传截图或预览视频**

```sh
appstore-connect-cli app-asset-library-ref-data list
appstore-connect-cli assets upload-image APP_ID './iPhone screenshot.png' --name '中文首页' --wait
appstore-connect-cli assets upload-video APP_ID './preview.mov' --wait
```

素材命令查询 App 的素材库、创建文件预留、按指定范围上传并提交。默认类别为 `APP_SCREENSHOTS_AND_PREVIEWS`，可以通过 `--category CREATIVE_ASSETS` 切换。加 `--wait` 可在提交后最多等待十分钟。查询已经提交的预留时，首次状态查询和后续轮询共用这十分钟。超时后可用回执中的预留 ID 查询处理结果。素材上传后可用 `app-asset-library-placements` 管理展示位置。[苹果素材库上传指南](https://developer.apple.com/documentation/appstoreconnectapi/uploading-and-managing-image-assets)

已有预留可用 `appstore-connect-cli uploads send RESOURCE RESERVATION_ID FILE` 续传，例如 `uploads send build-upload-files FILE_ID ./App.ipa`。同一台电脑、同一系统用户下，多个进程操作同一预留时会依次查询状态，后到的进程会跳过已完成的上传。CLI 在首次传送前记录文件的 SHA-256，续传时比对内容，提交成功后清除记录。换机或从旧版升级后，若预留已有分片且本机缺少原文件记录，需要创建新预留并完整上传。尚未传过任何分片的预留可直接使用。[构建上传接口](https://developer.apple.com/documentation/appstoreconnectapi/build-uploads)

**下载报表和查看评论**

```sh
appstore-connect-cli sales download VENDOR_NUMBER 2026-11-20 --output sales.tsv.gz
appstore-connect-cli finance download VENDOR_NUMBER 2026-11 --output finance.tsv.gz
appstore-connect-cli analytics download SEGMENT_ID --output analytics.tsv.gz
appstore-connect-cli reviews list APP_ID --limit 20
appstore-connect-cli reviews respond REVIEW_ID '感谢反馈，我们已修复此问题。' --dry-run
```

销售短命令默认下载每日汇总，财务短命令使用苹果财月，地区参数默认 `ZZ`。其他报表类型、频率和地区可通过 `sales-reports list --help` 或 `finance-reports list --help` 查询。Analytics 报告可依次通过 `analytics-report-requests`、`analytics-reports`、`analytics-report-instances` 的关联列表找到 segment ID。

## 调用任意规范内的接口

统一入口为 `appstore-connect-cli <资源> <操作> [资源ID]`。查询选项包括 `--filter`、`--fields`、`--include`、`--sort`、`--limit`，也可以用 `--query` 传苹果原始参数名。重复的数组查询值会按接口约定使用逗号合并。

```sh
appstore-connect-cli builds list --filter app=APP_ID --filter processingState=VALID \
  --fields builds=version,uploadedDate --sort=-uploadedDate --limit 10

appstore-connect-cli apps list --query 'exists[gameCenterEnabledVersions]=true'
appstore-connect-cli apps list-app-price-points APP_ID --accept text/csv --output prices.csv
```

写操作可用 `--attr 属性=值` 和 `--rel 关联=ID`。工具根据定义处理字符串、数字、布尔值与关联资源类型。例如创建 TestFlight 测试组：

```sh
appstore-connect-cli beta-groups create --attr 'name=内部测试' --attr isInternalGroup=true --rel app=APP_ID --dry-run
```

复杂请求支持完整 JSON，使用 `--template` 生成必填字段模板，`--template --full` 额外显示可选字段，`--schema` 查看完整请求定义、枚举和响应格式。按需编辑模板后提交。

```sh
appstore-connect-cli app-store-versions create --template > version.json
appstore-connect-cli app-store-versions create --body @version.json --dry-run
appstore-connect-cli app-store-versions create --body - --dry-run < version.json
```

列表默认返回一页。用 `links.next` 判断是否还有后续数据，使用 `--all` 自动翻页，或加 `--all --output 文件` 保存合并后的 JSON。

## 更新规范与验证

```sh
npm test
node scripts/generate-catalog.mjs --check     # 对比苹果当前公开规范
node scripts/generate-catalog.mjs             # 下载并重新生成本地命令目录
```

更新目录需要 `curl` 和 `unzip`。已下载的规范也可以通过 `--input openapi.oas.json` 指定。自动测试使用临时密钥、本地数据和模拟 HTTP 响应，检查登录复用、命令映射、请求体、分页、文件传输与失败处理。

## 许可证

本项目的原创代码、文档和 Agent Skill 采用 [MIT 许可证](LICENSE)。
