# Chrome 应用商店提交材料

**已上架**：https://chromewebstore.google.com/detail/lomkhccnocgfifghblhfidifhnilcgdi

提交时逐项照抄。**名称和简介不用在这里填** —— 它们来自 `extension/_locales/*/messages.json` 的 `extName` / `extDesc`，商店会按用户语言自动取，改这两处即可（测试会守住 45 / 132 字符上限）。

## 基本信息

| 字段 | 填什么 |
| --- | --- |
| 类别 | 生产力（Productivity）|
| 语言 | 简体中文、English |
| 官方网站 | `https://github.com/rockbenben/feishu-lark-batch-export` |
| 支持网址 | 同上的 Issues 页 |
| 隐私政策网址 | `https://github.com/rockbenben/feishu-lark-batch-export/blob/main/PRIVACY.md`（审核会点开，仓库必须先是 public）|

## 屏幕截图

`assets/` 下有中英文商店截图各三张，尺寸均为 1280×800。现有商店图对应当前已发布版本，保留原版式；界面改版后，待正式发布再按原模板更新实际截图。

### 使用 HTML Shot 更新素材

仓库根目录下，将 `HTML_SHOT` 设为已安装的 HTML Shot skill 目录。无需仓库专用生图脚本。

- Social Preview（1280×640，GitHub 1 MB 限制）：`node "$HTML_SHOT/render.mjs" assets/social-card.html assets/social-card.png --base . --width 1280 --height 640 --offline --github-card`。
- 图标：仅需改图标时，用 `render.mjs assets/icon.source.html extension/icons/icon-16.png --width 16 --height 16 --transparent --offline`；其余 32、48、128 同理。修改图标时同步检查 `extension/content.js` 的内联标识。
- 真实面板：在一个终端执行 `node test/ui/check-ui.mjs --serve-fixture`，复制其回环地址（下例为 `http://127.0.0.1:PORT`）。用 HTML Shot 捕获真实扩展和模拟数据，不读取账号、真实文档或上传数据：

  ```bash
  node "$HTML_SHOT/render.mjs" "http://127.0.0.1:PORT/wiki/TESTTOKEN?st=main&shot=main&lang=zh_CN" assets/panel.png --width 1440 --height 960 --selector "#fbe-panel" --wait-for "#fbe-panel[data-fixture-ready]" --dpr 2
  ```

  分享图中的面板改用实际短窗口捕获：同一中文夹具 URL，输出 `assets/social-panel.png`，将 `--height 960` 改为 `--height 598`，其它参数不变。这样缩短可滚动列表，同时保留导出按钮，再用上面的 Social Preview 命令生成整图。

  将语言改为 `en`、输出改为 `assets/panel-en.png` 即可更新英文图。正式更新商店图时，使用同一个 URL 的 `shot=main/settings/running` 与 `lang=zh_CN/en`，将各状态截图保存到本地（已忽略的）`design-preview/panel-<状态>-<语言>.png`，再渲染 `http://127.0.0.1:PORT/assets/store-card.html?slide=1&lang=zh_CN` 至对应商店图（1280×800）。第 2、3 张分别对应 settings、running（running 的夹具 URL 再加 `&freeze=1` 固定在导出进程中）；英文用 `lang=en`。完成后停止 fixture 服务。

| 文件 | 展示的是 |
| --- | --- |
| `store-1-main.png` | 列出知识库、勾选文档（含半选和被禁用的思维笔记）|
| `store-2-more.png` | 导出设置、图片本地保存和文件路径预览 |
| `store-3-running.png` | 导出进行中：进度、剩余时间、日志 |

英文版是同名加 `-en`。

## 单一用途说明

> 把飞书 / Lark 云文档批量导出到本地。用户在扩展面板里勾选多个文档，扩展按顺序调用飞书自己的导出接口，把结果打包成一个 zip 下载到本地。除此之外不做任何事。

## 权限理由

**`host_permissions: https://*.feishu.cn/*`、`https://*.larksuite.com/*`**

> 扩展需要在飞书 / Lark 的文档页面上运行，以读取用户有权访问的文档目录树，并调用飞书自己的导出接口。图片和附件下载响应托管在同一集团的独立子域（如 `internal-api-drive-stream.feishu.cn`、`internal-api-drive-stream-jp.larksuite.com`）；导出 Markdown 时需要跨子域取回图片，直接下载附件时需要读取原文件名，因此按域名整体声明。范围仅限这两个域，不含任何其它站点。

**没有申请任何 `permissions`。** 不用 `storage`（设置存在页面的 localStorage）、不用 `downloads`（用 `<a download>` 触发）、不用 `tabs`（`chrome.tabs.sendMessage` 只用回调里给的 `tab.id`，不读取标签页属性）。

## 数据使用声明

表单里的每一项都选「否 / 不收集」，并勾选三条合规声明：

| 数据类型 | 是否收集 |
| --- | --- |
| 个人身份信息 / 健康 / 财务 / 身份验证信息 | 否 |
| personal communications / 位置 / 网页浏览记录 | 否 |
| 用户活动（点击、鼠标位置等）| 否 |
| 网站内容（文本、图片、文件）| **否** —— 文档内容只在用户的浏览器和本地磁盘之间流动，不经过任何服务器 |

要勾的三条：不出售或转让给第三方（与核心功能无关的用途）、不为无关目的使用或转让、不用于判定信用状况或放贷。

## 详细说明

### 简体中文

> 飞书的导出只能一篇一篇点。这个扩展让你在知识库树里勾一批，一次拿一个 zip。
>
> **怎么用**
> 打开飞书任意页面，点右下角的小按钮，面板按 1 → 2 → 3 走完就行：列出文档 → 勾选 → 选格式导出。
>
> **能导出什么**
> 文档（新版 / 旧版）导成 Markdown、Word 或 PDF；表格和多维表格导成 xlsx；附件按原文件下载。知识库和云空间都支持，飞书和 Lark 都能用。
>
> **图片会一并存到本地**
> 这不是锦上添花：飞书导出的 Markdown 里，图片是一串带签名的链接，约 24 小时后失效。不存下来的话，你的备份过几天就只剩文字了。扩展会把图片抓进 zip，并把链接改成相对路径。
>
> **省心的地方**
> 目录结构原样保留；勾选带子文档的条目连带勾上它下面的全部文档，按住 Alt 只选当前这条；「按修改时间勾选」一次勾出 7 / 30 / 90 天内改动的，适合增量备份；多个文件自动打包成一个 zip，不会触发浏览器的多文件下载弹窗；串行导出并显示进度和剩余时间；单篇失败不中断队列，跑完可以重试。
>
> **隐私**
> 没有服务端，不收集任何数据。只用你浏览器里已有的登录态调用飞书自己的接口，文档只在你的浏览器和本地磁盘之间流动。代码开源，没有压缩或混淆的文件。

### English

> Feishu exports one document at a time. This extension lets you check off a batch in the wiki tree and get a single zip.
>
> **How it works**
> Open any Feishu page, click the small button in the bottom-right corner, and follow 1 → 2 → 3: list documents, check the ones you want, pick a format and export.
>
> **What it exports**
> Documents (new and legacy) as Markdown, Word or PDF; sheets and bases as xlsx; file attachments as-is. Works on both wikis and drive documents, on Feishu and Lark alike.
>
> **Images are saved alongside**
> Not a nicety: in Feishu's exported Markdown, images are signed URLs that expire in about 24 hours. Leave them and your backup is text-only within days. The extension pulls them into the zip and rewrites the links to relative paths.
>
> **Details that save you time**
> The folder structure is preserved. Checking a folder checks everything under it; Alt-click affects only that row. "Recently edited" selects everything touched in the last 7 / 30 / 90 days, which is what incremental backups need. More than one file is packed into a single zip, so the browser never asks you to allow multiple downloads. Export runs serially with progress and a remaining-time estimate. A failure never stops the queue, and you can retry when it finishes.
>
> **Privacy**
> No server, no data collection. It uses the session already in your browser to call Feishu's own APIs; your documents move only between your browser and your disk. The source is open, with no minified or obfuscated files.

## 提交前再跑一遍

```bash
node --test test.mjs          # 逻辑与两份语言文件
```

将 `extension/manifest.json` 中的 `version` 更新为新的三段式版本号并合入 `main`。GitHub Actions 会运行单元测试和 Chrome UI 测试，通过后自动生成版本标签和发布说明，并将扩展 ZIP 附到 GitHub Release。日常提交和 PR 只跑测试，已有的 `v<版本>` 标签也可以触发相同的发布流程。

Chrome 网上应用店使用 GitHub Release 的同一个 ZIP 提审。GitHub Actions 自动发布到 GitHub Releases。
