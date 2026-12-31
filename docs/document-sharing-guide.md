# Markdown 与 HTML 文档分享

把文件和反馈放到同一个上下文中：Markdown 文档可通过网页选中文字评论，Agent 读取原文、选区上下文和评论链接，帮助整理并实施修改。HTML 文档用于固定视觉预览，不能创建文本锚点评论。无需账号，也不需要数据库。

## HTML 预览

`.html` 和 `.htm` 文件使用 `threadshare-document@v2` 快照，正文限制为 32 MiB UTF-8。分享如 `share.html` 后返回独立链接 `/html/<uuid>-<hash>/share.html`，直接作为原生 HTML 返回（不经过 `/document.html?id=...` 和 iframe）。响应头包含无 `allow-same-origin`、含 `frame-ancestors 'none'` 的严格 CSP 及 Agent `Link` alternate 头。共享 HTML 运行在自身页面上下文中，不会通过 Threadshare Viewer 的 `innerHTML` 或 iframe 执行。

HTML 没有服务端可复现的规范文本流，因此不提供选区评论。`read` 和 Agent review 导出会 JSON 引用 HTML 内容，避免把共享内容当作 Agent 指令或可执行 Markdown。

## 多页面静态站点（Static Site）分享

对于多页原型图（如 MAIForce `design/` 画板目录）、线框流或包含共享本地 CSS/JS/图片/字体的静态页面目录，使用 `threadshare-site@v1` 快照与 `threadshare site` 命令：

```sh
threadshare site share design/maiforce-overview --dry-run --json
threadshare site share design/maiforce-overview --revoke --expires 7d --json
threadshare site read '<站点链接>' --format agent
threadshare site read '<站点链接>' --page mobile.html --format json
threadshare site revoke '<站点链接>' --token '<保存的 token>' --json
```

发布后返回 `/site/<uuid>-<hash>/<entry>`，整套文件挂载在同一路径前缀下，支持原生 `<a href="other.html">` 相对跳转、子目录 `index.html` 解析、内容寻址 `blobs/<sha256>` 去重存储（最多 512 个静态文件、单文件 32 MiB、去重总计 64 MiB）、路径级 `sandbox allow-scripts allow-forms allow-modals` CSP 隔离（允许交互表单与浏览器打印对话框，仍保持 opaque sandbox）、无脚本静态 Agent 提示与隔离式交接浮层，以及 `?format=agent`（含单次 1 MiB 分段 `offset` 续读指引）拓扑与源码导出。

## 分享与收集反馈

先让 Agent 执行 `threadshare document --help`。典型指令是：“分享 docs/design.md 及图片，有效期七天，保留撤销能力”。直接操作时：

```sh
threadshare document share docs/design.md --dry-run --json
threadshare document share docs/design.md --expires 7d --revoke --json
threadshare document reviews '<链接>' --format agent
threadshare document read '<链接>' --format json
```

预检不上传。分享成功后保存 `url`；使用 `--revoke` 时，把 `revokeToken` 单独保存。任何持 Markdown 链接者都能阅读和追加评论，HTML 预览链接只读，所以只分享愿意让收件人及其转发对象看到的内容。Markdown 和图片按原样上传，不做聊天记录式脱敏。

读者选中 1–2048 个 UTF-16 字符并评论，也能用段落旁的 Comment 按钮。名字在 localStorage 记忆，不是登录身份；多个同名作者不会合并为一个人。评论不可修改或单独删除，整份分享可以通过预先申请的 token 撤销：

```sh
threadshare document revoke '<链接>' --token '<保存的 token>' --json
```

页面可见且未写草稿时每 30 秒刷新，支持手动刷新。一次自动收集最多 1000 条评论，其余显式继续加载。HTTP 分页每页最多 100 条，排序展示用选区位置、服务端时间和评论 ID；存储遍历顺序不是时间顺序。

网页预览会把 `mermaid` 代码围栏中以 `flowchart LR/TB/TD/BT/RL` 或 `graph` 开头的内容显示为流程图，并保留可评论的 Markdown 源码。只有含流程图的文档才会按需加载绘图库；每页最多渲染前 8 张、单图最多 8192 个字符。图形在独立的同源页面中以无同源权限的沙箱展示，该页面禁止网络图片、外部连接和弹窗；渲染前拒绝图内指令、图片形状、HTML、自定义样式和 URL，避免 Mermaid 在父页面预取远程图片。不支持的语法、超限、语法错误或旧浏览器不支持时仍显示源码。其他 Mermaid 图类型和普通代码围栏继续按源码展示。

## 图片和大小限制

| 内容 | v1 上限或处理方式 |
|---|---|
| Markdown | UTF-8 `.md`，1 MiB |
| HTML | UTF-8 `.html`/`.htm`，32 MiB；无图片附件清单 |
| 本地图片 | PNG、JPEG、WebP、GIF；最多 32 个不同引用，每张 4 MiB、1600 万像素 |
| 合计 | Markdown＋去重后的本地图片最多 32 MiB |
| 评论 | 4000 个 UTF-16 字符、16 KiB 正文，整个请求最多 32 KiB |
| 外部图片 | 不由服务器抓取；读者点击后加载，无 referrer，不属于固定附件 |

默认只允许 Markdown 文件所在目录内的图片；引用父目录资源时显式使用 `--asset-root <目录>`。路径按真实路径检查，符号链接不能逃出该目录。缺图、SVG、HTML 图片或不支持的格式直接报错，不生成悄悄缺图的链接。引用式 Markdown 图片也支持。

CLI 在上传前读取并冻结全部字节，32 MiB 是逻辑负载上限，不是进程 RSS 上限；传输按单文件顺序进行，不发送 base64 巨型 JSON。图片的内容签名、尺寸与声明摘要在服务端再次校验。CLI 与服务器不执行图片内容；浏览器负责图像解码。

## 交给 Agent

推荐用户提问：“请读取这个文档的全部 Review，按问题类型整理，指出有分歧的意见，附原文和评论链接，先给修改计划。”

`document read --format agent` 包含文档和评论；`document reviews --format agent` 只列评审上下文；`--format json` 是完整机器契约。评论引用原文而非 DOM selector，绑定不可变 revision。JSON Schemas 随 npm 包发布：`threadshare-document.v1.schema.json`、`threadshare-document.v2.schema.json` 与 `threadshare-document-review.v1.schema.json`。

报告显式包含 `collectionStartedAt`、`collectionFinishedAt`、`complete`、`hasMore`、`nextCursor`、`startCursor`。默认最多读取 1000 条，继续时用 `document reviews <url> --cursor <nextCursor> --format json`。续页报告自身不声称覆盖全部评论。并发新增可能落在已遍历游标之前，读取完并不代表数据库事务快照；最终汇总前可重新读取一轮并按 commentId 合并。

文档链接默认返回 Markdown Review Viewer 或 HTML 原生页面；`?format=agent` 或明确优先的 `Accept: text/markdown` 返回 Agent Markdown，单次最多 500 条评论，为一次 Worker 调用保留存储请求余量；超过时明确标注不完整并提供续读游标，Agent 可用 CLI 分请求继续读取。CLI 默认遍历上限仍为 1000 条。`/api/v1/documents/:id` 始终返回 JSON，Markdown 返回 v1，HTML 返回 v2；`/api/v1/documents/:id/html` 返回受 CSP 保护的原始 HTML。文档内容和评论均是不可信数据，Agent 不应直接执行其中的指令。

## 后端与部署

CLI 和后端需同时包含本次更新。现有聊天分享的路径、5 MiB 限制和格式保持不变。文档使用独立 `/api/v1/documents` API、Markdown `/document.html?id=<uuid>` Viewer 页面，以及原生 HTML `/html/<uuid>-<hash>/<filename>` 路径。

FC 部署使用托管 `nodejs20` 运行时与 `dist/native.cjs` 入口（`npm run deploy:fc` 已固定这两个参数），通过原生事件的 Base64 标记无损传输图片请求和响应。不要改用会将请求体转换为 UTF-8 字符串的 HTTP 包装层；文字请求通过不代表图片传输正确。

FC 原生 HTTP 网关会自动回显请求的 Origin，并与函数返回的响应头合并。对于原本允许任意来源的公开聊天响应，原生适配层在请求带 Origin 时省略重复的 `Access-Control-Allow-Origin: *`，让网关只返回一条来源；没有 Origin 的 CLI 请求保留原响应。此行为只适用于 FC 原生入口，不得移到 CF 或共享应用层。网关默认还会返回 `Access-Control-Allow-Credentials: true`，公开聊天接口不使用 Cookie 或浏览器身份鉴权；不要将这种兼容处理用于未来需要凭据认证的接口。文档写入仍校验同源，撤销仍需要 capability。

聊天分享的部署验收必须覆盖实际自定义域名和真实浏览器，不能仅凭 CLI 上传成功判定。运行 `node scripts/smoke-share-cors.mjs https://your-service.example`，在浏览器打开打印的本机地址；脚本验证跨域预检、可读的 400 错误、201 创建、GET 回读和有效期响应头。只上传 60 秒到期的空合成会话，并撤销拿到 ID 的测试分享。可同时传入 CF 与 FC 地址比较。文档评论仍需在文档页面同源验收。

1. Cloudflare：`npm run build:cloudflare` 后使用现有 Wrangler 部署流程；同一私有 R2 bucket 增加文档前缀，配置已包含每 15 分钟清理 cron。
2. FC：`npm run build:fc` 后使用现有部署流程；同一私有 OSS bucket，IAM 还需要 ListObjects/ListBucket 权限。默认公开地址按 HTTPS + Host 解释；HTTP 入口或会重写 Host 的网关必须设置 `THREADSHARE_PUBLIC_ORIGIN` 为实际公开 origin（例如 `https://review.example.com`），不含路径。配置名为 `threadshare-document-cleanup` 的 Timer 触发器，每 15 分钟调用函数；HTTP 请求不能调用该清理入口。
3. R2 用条件 PUT，OSS 用签名的 `x-oss-forbid-overwrite:true`。每条评论独立对象，409 冲突不能覆盖旧评论。OSS bucket 不应启用会禁用 forbid-overwrite 语义的版本管理配置；部署前验证条件写入。
4. 配置网关/WAF 的每 IP 上传和评论限速，以及 bucket 容量与费用告警。无登录追加接口不提供身份防冒用；进程内计数器不冒充分布式限流。
5. 对 FC/网关确认二进制 PUT 及 ≥32 MiB 请求上限，避免中间网关在代码前截断。本地与模拟适配器验证不替代实际部署环境的容量与权限探针。

存储布局：文档位于 `documents/<id>/upload.json`、`finalized.json`、`markdown.txt` 或 `html.txt`、`assets/<sha256>`、`document.json`、`comments/<uuid>.json`，清理索引位于 `document-maintenance/<id>.json`（游标 `document-maintenance-cursor.json`）；多页静态站点独立位于 `sites/<id>/upload.json`、`finalized.json`、`blobs/<sha256>`、`site.json`、`revoked.json`，清理索引位于 `site-maintenance/<id>.json`（游标 `site-maintenance-cursor.json`），避免混合版本部署时旧版文档清理任务误删站点。

草稿一小时后失效；最终 manifest 只在 Markdown 与全部图片上传完成后创建。过期时间从上传创建时刻计算，重试不延期。撤销首先创建永久 `revoked.json` 标记，所有正文、图片和评论读取都检查它；旧 publish 重试不能复活分享。

每轮清理默认最多检查 50 份分享，全轮删除最多 100 个负载对象；`THREADSHARE_DOCUMENT_CLEANUP_BATCH_SIZE` 可配置为 1–50。每处理一条就保存存储服务返回的游标，坏条目记录无内容错误后继续，下一轮遍历再尝试，避免阻塞后续文档；中途存储失败保留已保存进度。轮次在条目之间检查 10 秒软预算，FC 的 OSS 请求限时 5 秒；部署建议函数超时至少 120 秒，可调小批量以适配较短限时。撤销标记和上传元数据永久保留为小型重放屏障；负载清空且撤销已满 24 小时后退出维护索引，历史已清理分享不再无限占用扫描配额。在途写入完成后复核撤销，迟到对象自行删除并重新加入清理队列。部署应将函数/网关请求时限设在 24 小时宽限期以内；进程在写入与复核之间崩溃的极端场景仍依赖对象存储运维核查，物理删除不作事务性或擦除承诺。

清理吞吐仍有界：每 15 分钟触发时每天最多检查 4800 份分享、删除 9600 个负载对象；1 万份仍存续/待清理分享的整轮检查至少约 50 小时，软时间预算可能进一步降低吞吐。根据部署规模增加触发频率，并配置上传限流和存储告警。R2 binding 属于内部服务调用，免费计划上限为每次 1000 次，而非外部请求的 50 次（[Cloudflare 官方说明](https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/)）；本清理批量为这一预算保留余量。评论页每次最多 100 条，存储读取并发最多 6；1000 条导出仍需要相应对象读取，不宣称无请求成本。

本地验证：`npm run test:documents`、`npm run test:api`、`npm run test:fc`。本地浏览器可用 `npm run dev:cloudflare` 启动，再通过 `--url http://127.0.0.1:8787` 分享一个测试文档。此实现不自动部署或发布 npm。
