// 飞书 / Lark 文档批量导出 —— content script
// 样式在 panel.css，由 manifest 注入（扩展 CSS 不受页面 CSP 限制）。
// 外面这层 IIFE 是为了让 test.mjs 能用 new Function 求值后提前 return。

(function () {
  'use strict';

  // ───────────────────────── 纯函数（test.mjs 覆盖这几个） ─────────────────────────

  // obj_type -> 导出接口的 type 与可用扩展名。首个扩展名即「自动」模式的默认值。
  // 实测结果见 docs/superpowers/specs/2026-08-04-feishu-batch-export-design.md
  // key 是 _locales 里的消息名，不是显示文本 —— 这样这张表和纯函数都跟语言无关。
  const TYPES = {
    2:  { key: 'typeDoc',      api: 'doc',     exts: ['md', 'docx', 'pdf'] },
    22: { key: 'typeDocx',     api: 'docx',    exts: ['md', 'docx', 'pdf'] },
    3:  { key: 'typeSheet',    api: 'sheet',   exts: ['xlsx'] },
    8:  { key: 'typeBitable',  api: 'bitable', exts: ['xlsx'] },
    12: { key: 'typeFile',     api: null,      exts: [] }, // 不用导出任务，直接下原文件
    11: { key: 'typeMindnote', api: null,      exts: null }, // 飞书不给任何可用扩展名
  };

  // 飞书标准分享页的第一段路径 -> obj_type。wiki 的 URL token 还要经 getNode
  // 转成真实 obj_token，所以不放在这张直接映射表里。
  const URL_TYPES = Object.freeze({
    docx: 22, docs: 2, sheets: 3, base: 8, bitable: 8, file: 12,
  });

  const DRIVE_URL_PATHS = Object.freeze({
    0: 'drive/folder', 4: 'drive/folder',
    2: 'docs', 22: 'docx', 3: 'sheets', 8: 'base', 12: 'file',
  });

  // 返回 {api, ext} / {api:null} 表示直下附件 / null 表示不支持。
  // want 不在该类型支持范围内时退回该类型的默认扩展名（例如选了 md 却遇到表格 → xlsx）。
  function pickFormat(objType, want) {
    const t = TYPES[objType];
    if (!t || t.exts === null) return null;
    if (t.api === null) return { api: null, ext: null };
    return { api: t.api, ext: t.exts.includes(want) ? want : t.exts[0] };
  }

  function sanitizeName(name) {
    return String(name == null ? '' : name)
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+/, '')
      .trim()
      .slice(0, 80) || 'untitled';
  }

  // zip 内的图片目录名要能安全地出现在 markdown 链接里 —— 空格和括号会直接把
  // ![](…) 语法弄断，渲染器就找不到图了。中文本身没问题，不必编码成一串 %E6。
  const safeSlug = (name) => sanitizeName(name).replace(/[\s()[\]<>#?%&]+/g, '_');

  // flatten 是深度优先 ⇒ 第 i 项的后代就是它后面 depth 更大的连续一段。
  // 返回该段的结束下标（不含），i 自己没有后代时等于 i+1。
  function descendantEnd(rows, i) {
    let j = i + 1;
    while (j < rows.length && rows[j].depth > rows[i].depth) j++;
    return j;
  }

  // 单行查找够用，但勾选/过滤都要「对每一行问一次自己的后代到哪结束」，
  // 每次重扫就是 O(n²)。这里一次栈扫描把每行的结束下标都算出来（O(n)），
  // 之后每次查询是 O(1)。rows 一变就得重算，所以缓存跟着 rows 的引用走。
  function buildDescendantEnds(rows) {
    const ends = new Int32Array(rows.length);
    const stack = [];
    for (let i = 0; i < rows.length; i++) {
      // 深度不再比栈顶大 ⇒ 当前行已经出了栈顶那棵子树，收口。
      while (stack.length && rows[i].depth <= rows[stack[stack.length - 1]].depth) {
        ends[stack.pop()] = i;
      }
      stack.push(i);
    }
    // 栈里剩下的那些到结尾才闭合 —— 它们是最后一条链上的祖先。
    while (stack.length) ends[stack.pop()] = rows.length;
    return ends;
  }

  let endsRows = null;
  let endsTable = null;
  function rowEnd(i) {
    if (endsRows !== rows) {
      endsRows = rows;
      endsTable = buildDescendantEnds(rows);
    }
    return endsTable[i];
  }

  // 云空间的节点跟知识库节点长得不一样：字段叫 name/type/token 而不是
  // title/obj_type/wiki_token。在这里归一，后面整条流水线就不用管来源了。
  // type 编号跟 wiki 的 obj_type 是同一套，文件夹是 0（子文件夹）或 4（空间根）。
  const isFolder = (n) => n.type === 0 || n.type === 4;
  // obj_token 缺失时退回 token：JSON.stringify 会把值为 undefined 的键整个丢掉，
  // 于是 /export/create/ 收到一个没有 token 的请求体，回 1002 no permission ——
  // 看起来像权限问题，其实是我们没把文档标识发过去。退回 token 未必对，但一定
  // 好过什么都不发；真发错了飞书会明确报错，而不是静默导出别的东西。
  function sourceUrlForNode(origin, node, source) {
    const existing = String((node && node.source_url) || '').trim();
    if (existing) return existing;
    const base = String(origin || '').replace(/\/+$/, '');
    const objType = node && (node.obj_type ?? node.type);
    const path = source === 'wiki' ? 'wiki' : DRIVE_URL_PATHS[objType];
    const token = source === 'wiki'
      ? node && node.wiki_token
      : objType === 0 || objType === 4
        ? node && (node.token || node.wiki_token)
        : node && (node.url_token || node.obj_token || node.token);
    return base && path && /^[A-Za-z0-9]+$/.test(String(token || ''))
      ? `${base}/${path}/${token}`
      : '';
  }

  function asNode(n, origin = '') {
    const node = {
      title: n.name,
      obj_token: n.obj_token || n.token,
      obj_type: n.type,
      wiki_token: n.token,
      url_token: n.obj_token || n.token,
      has_child: isFolder(n),
      edit_time: Number(n.edit_time) || 0,
    };
    const sourceUrl = sourceUrlForNode(origin, n, 'drive');
    return sourceUrl ? { ...node, source_url: sourceUrl } : node;
  }

  // 知识库节点把修改时间放在 detail_info 里，云空间节点直接在顶层。统一取秒。
  const editTime = (node) =>
    Number((node && node.edit_time) || (node && node.detail_info && node.detail_info.edit_time) || 0);

  // 剩余秒数按已完成项的实际平均耗时估，不用固定值 —— 文档大小差异很大，
  // 拿一篇的耗时去乘剩余篇数会离谱。估不出来时返回 null，交给调用方决定怎么说。
  // 只算数不成句，措辞留给 _locales。
  function etaSeconds(doneCount, elapsedMs, totalCount) {
    if (doneCount < 1 || doneCount >= totalCount) return null;
    return Math.round((elapsedMs / doneCount) * (totalCount - doneCount) / 1000);
  }

  // 序号按目录分别计数。目录结构关掉时 dirPrefix 恒为 ''，自然退化成全局计数；
  // 开着时每个文件夹各自从 1 开始 —— 否则文件夹里会出现 007、019 这种跳号，
  // 序号本来是为了保住顺序，跳号看着倒像是坏了。
  function nextSeq(counters, dirPrefix) {
    const n = (counters.get(dirPrefix) || 0) + 1;
    counters.set(dirPrefix, n);
    return n;
  }

  // 文件名规则：序号和父目录名都可关。opts = {number, parent}
  function buildStem(index, parentTitle, title, opts) {
    const parts = [];
    if (opts.number) parts.push(String(index).padStart(3, '0'));
    if (opts.parent && parentTitle) parts.push(parentTitle);
    parts.push(title);
    return sanitizeName(parts.filter(Boolean).join('-'));
  }

  // zip 内是否按知识库层级建子目录。每段都过 safeSlug —— 目录名会出现在 md 的
  // 相对路径里，空格照样会把 ![](…) 弄断。
  function buildDirPrefix(path, enabled) {
    if (!enabled || !path.length) return '';
    return `${path.map(safeSlug).join('/')}/`;
  }

  // 标题本身就以目标扩展名结尾时别再加一遍，否则会出现 笔记.md.md
  function withExt(stem, ext) {
    if (!ext) return stem;
    return stem.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? stem : `${stem}.${ext}`;
  }

  // 可选地把 URL 中的唯一 token 加到文档文件名末尾。标题主干仍限制在 80 字符，
  // 但 token 必须完整保留，否则这个选项就失去了消歧和追溯价值。
  function addTokenToFilename(filename, token, enabled) {
    const name = String(filename == null ? '' : filename);
    const value = String(token == null ? '' : token).trim();
    if (!enabled || !value) return name;
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    if (stem === value || stem.endsWith(`-${value}`)) return name;
    const suffix = `-${value}`;
    const maxHead = Math.max(1, 80 - suffix.length);
    const head = stem.slice(0, maxHead).replace(/[-\s]+$/, '') || 'untitled';
    return `${head}${suffix}${ext}`;
  }

  // 按 cookie 名精确取值。不能用 /name=([^;]+)/ 去 match 整条 cookie 串：
  // `_csrf_token=` 正好是 `passport_csrf_token=` 的后缀，飞书页面上后者就在、还常排在
  // 前面，于是子串匹配会把别人的值当成 CSRF token 发出去 —— /export/create/ 一律
  // 403 + 纯文本 csrf token error。值里可能有 base64 的 `=`，所以只切第一个 `=`。
  function readCookie(cookieString, name) {
    for (const part of String(cookieString == null ? '' : cookieString).split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
  }

  // /wiki/ 后面不一定是节点 token。知识库首页是 /wiki/space/<space_id>，还有
  // /wiki/settings/… 这类功能页 —— 直接取第一段会把 `space` 当成 wiki_token 发给
  // get_node，接口报错，表现是「我对这个知识库有权限，却一篇也列不出来」。
  // 打开别人的知识库时落地页往往正是空间首页，所以这条路径很常见。
  const WIKI_RESERVED = new Set([
    'space', 'spaces', 'settings', 'setting', 'recent', 'favorite', 'favorites',
    'trash', 'recycle', 'catalog', 'overview', 'search', 'home', 'template', 'templates', 'shared', 'wiki',
  ]);

  // 返回节点 token；停在知识库的非文档页时返回 null。
  function wikiTokenFromPath(pathname) {
    const m = String(pathname == null ? '' : pathname).match(/\/wiki\/([A-Za-z0-9]+)/);
    if (!m) return null;
    return WIKI_RESERVED.has(m[1].toLowerCase()) ? null : m[1];
  }

  // 云空间文件夹页：/drive/folder/<token>。不在文件夹页上时返回 null。
  function driveFolderTokenFromPath(pathname) {
    const m = String(pathname == null ? '' : pathname).match(/\/drive\/folder\/([A-Za-z0-9]+)/);
    return m ? m[1] : null;
  }

  // 当前页面该默认选哪个来源。飞书是 pushState 单页应用，站内跳转不重载内容脚本，
  // 所以每次打开面板都要按当前 URL 重算，不能只在建面板时算一次 —— 否则从云空间
  // 首页点进别人分享的文件夹后，下拉还停在「我的云空间」，列出来的全是自己的东西。
  // /wiki/ 这里故意用宽匹配（不用 wikiTokenFromPath）：停在知识库首页时也选中 wiki，
  // 用户才能拿到那句「点开任意一篇文档」的提示，默默切到云空间反而把人带偏。
  function sourceForPath(pathname) {
    if (/\/wiki\//.test(pathname)) return 'wiki';
    if (driveFolderTokenFromPath(pathname)) return 'folder';
    return 'drive';
  }

  // TXT 来源只认当前租户的标准两段路径：/<类型>/<token>。查询参数和锚点不参与
  // token 判断；保留规范化后的原 URL，便于后续扩展和排查输入。
  function parseDocumentUrl(raw, currentOrigin) {
    let url;
    try { url = new URL(String(raw == null ? '' : raw).trim()); }
    catch (e) { throw new Error('invalid'); }
    if (url.protocol !== 'https:') throw new Error('protocol');
    if (url.origin !== currentOrigin) throw new Error('origin');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) throw new Error('path');
    const [kind, urlToken] = parts;
    if (!/^[A-Za-z0-9]+$/.test(urlToken)) throw new Error('token');
    if (kind !== 'wiki' && !(kind in URL_TYPES)) throw new Error('path');
    return {
      url: url.href, kind, urlToken,
      objType: kind === 'wiki' ? null : URL_TYPES[kind],
    };
  }

  function parseUrlText(text, currentOrigin) {
    const items = [];
    const errors = [];
    const duplicates = [];
    const seen = new Set();
    String(text == null ? '' : text).split(/\r?\n/).forEach((raw, i) => {
      const lineNumber = i + 1;
      const line = raw.replace(/^\uFEFF/, '').trim();
      if (!line) return;
      try {
        const item = parseDocumentUrl(line, currentOrigin);
        const key = `${item.kind}:${item.urlToken}`;
        // 丢掉的行也要有下落：备份工具里静默少一条，比多一行日志麻烦得多。
        if (seen.has(key)) { duplicates.push({ lineNumber, raw: line }); return; }
        seen.add(key);
        items.push({ ...item, lineNumber });
      }
      catch (e) { errors.push({ lineNumber, raw: line, reason: e.message }); }
    });
    return { items, errors, duplicates };
  }

  function buildDirectNode(item) {
    return {
      title: item.urlToken,
      obj_token: item.urlToken,
      obj_type: item.objType,
      wiki_token: item.urlToken,
      url_token: item.urlToken,
      source_url: item.url,
      has_child: false,
      edit_time: 0,
    };
  }

  // 普通文档的类型和 token 已包含在 URL 中，不需要再访问网页；wiki URL 则必须把
  // wiki token 转成实际 obj_token。依赖作为参数传入，让两条分支的网络行为可测试。
  async function resolveUrlItem(item, getWikiNode) {
    if (item.kind === 'wiki') {
      const node = await getWikiNode(item.urlToken);
      return { ...node, url_token: item.urlToken, source_url: item.url, has_child: false };
    }
    return buildDirectNode(item);
  }

  function normalizeExportResult(result, fallbackExt) {
    return {
      fileToken: result.file_token,
      ext: result.file_extension || fallbackExt,
      fileName: String(result.file_name || '').trim(),
    };
  }

  function titleFromExportResult(fallbackTitle, fileName, ext) {
    const name = String(fileName || '').trim();
    if (!name) return fallbackTitle;
    const suffix = ext ? `.${ext}` : '';
    return suffix && name.toLowerCase().endsWith(suffix.toLowerCase())
      ? name.slice(0, -suffix.length) : name;
  }

  function filenameFromContentDisposition(header) {
    const value = String(header || '');
    const extended = value.match(
      /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i,
    );
    const basic = value.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i);
    const decode = (match, rawFallback, stripCharset) => {
      if (!match) return '';
      const raw = String(match[1] ?? match[2]).trim();
      const encoded = stripCharset ? raw.replace(/^[^']*'[^']*'/, '') : raw;
      try { return decodeURIComponent(encoded); }
      catch (error) {
        if (!(error instanceof URIError)) throw error;
        return rawFallback ? encoded : '';
      }
    };
    return decode(extended, false, true) || decode(basic, true, false);
  }

  function titleFromDownload(fallbackTitle, exportFileName, responseFileName, ext) {
    return titleFromExportResult(
      fallbackTitle,
      ext === null ? responseFileName : exportFileName,
      ext,
    );
  }

  async function requestAttachmentFilename(token, requestId, sendMessage, trackRequest) {
    const release = trackRequest({
      async abort() {
        try { await sendMessage({ type: 'fbe-file-name-cancel', requestId }); }
        catch (error) { console.warn('Failed to cancel attachment filename request', error); }
      },
    });
    try {
      const response = await sendMessage({ type: 'fbe-file-name', token, requestId });
      if (!response) throw new Error('file name response missing');
      if (response.error) throw new Error(response.error);
      const fileName = filenameFromContentDisposition(response.contentDisposition);
      if (!fileName) throw new Error('Content-Disposition filename missing');
      return fileName;
    } finally {
      release();
    }
  }

  // 小于 1 MB 时显示 KB。几个 md 文件本来就到不了 1 MB，
  // 报「0.0 MB」看着像是什么都没导出来。单位不用翻译。
  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }

  // 备份文件的日期应跟用户日历一致。toISOString 是 UTC：本地凌晨 0–8 点导出
  // 会得到“昨天”的文件名，按日期找备份时正好差一天。
  function localDateStamp(date = new Date()) {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
  }

  async function copyLogText(text, writeText) {
    const value = String(text == null ? '' : text);
    if (!value) return false;
    await writeText(value);
    return true;
  }

  function appendSourceUrl(message, url) {
    const source = String(url == null ? '' : url).trim();
    return source ? `${message} · ${source}` : message;
  }

  async function retryAsync(task, retryCount, wait, delayMs, shouldRetry = () => true) {
    for (let attempt = 0; ; attempt++) {
      try { return await task(); }
      catch (e) {
        if ((e && e.cancelled) || attempt >= retryCount || !shouldRetry(e)) throw e;
        // 429/503 响应若带了 Retry-After（delta 秒）就听服务端的，封顶 30 秒；
        // 没有或不合法才用固定间隔，防网关/图床明确说了要等却还在 1 秒后撞上去。
        const after = Number(e && e.retryAfterMs);
        const delay = Number.isFinite(after) && after > 0 ? Math.min(after, 30000) : delayMs;
        await wait(delay);
      }
    }
  }

  function createRequestTracker() {
    const active = new Set();
    return {
      track(request) {
        active.add(request);
        return () => active.delete(request);
      },
      abortAll() {
        const requests = [...active];
        active.clear();
        for (const request of requests) request.abort();
      },
    };
  }

  // 停止信号能打断进行中的网络请求，等待与重试间隔同样需要被即时掐断，
  // 否则用户点了「停止」还要在原地空等 1.5 秒甚至 30 秒（429 Retry-After）。
  function createInterruptibleWait(
    tracker,
    isStopped,
    createCancelledError,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  ) {
    return function interruptibleWait(ms) {
      if (isStopped()) return Promise.reject(createCancelledError());
      let timer;
      let cancelRequest;
      return new Promise((resolve, reject) => {
        cancelRequest = {
          abort() {
            clearTimeoutFn(timer);
            reject(createCancelledError());
          },
        };
        const release = tracker.track(cancelRequest);
        timer = setTimeoutFn(() => {
          release();
          resolve();
        }, ms);
      });
    };
  }

  // check 返回 null 表示仍在处理，否则返回最终结果。单次请求最多等 30 秒，
  // 但最后一次只能使用总截止时间内剩余的时长。
  // 剩余不足一次请求的预算时直接判总超时：那时发出去请求几乎必然被掐断，报出来的是
  // 「请求超过 1 秒没有响应」，而真实原因只是轮询总时限已经耗尽。
  const POLL_MIN_REQUEST_MS = 1000;

  async function pollBeforeDeadline(check, wait, now, deadline) {
    while (true) {
      const beforeWait = deadline - now();
      if (beforeWait <= 0) return null;
      await wait(Math.min(1000, beforeWait));

      const remaining = deadline - now();
      if (remaining < POLL_MIN_REQUEST_MS) return null;
      const result = await check(Math.min(30000, remaining));
      if (result !== null) return result;
    }
  }

  async function withCleanup(task, cleanup) {
    try { return await task(); }
    finally { cleanup(); }
  }

  // 云空间分页必须读到 has_more=false 才算完整。游标缺失、重复或页数异常时抛错，
  // 不能把已经读到的部分误当成完整列表交给后续导出。
  async function collectDrivePages(fetchPage, maxPages = 1000) {
    const out = [];
    const seenLabels = new Set();
    let label = '';

    for (let page = 0; page < maxPages; page++) {
      const data = await fetchPage(label);
      const nodes = (data.entities && data.entities.nodes) || {};
      for (const token of data.node_list || []) if (nodes[token]) out.push(nodes[token]);
      if (!data.has_more) return out;

      const nextLabel = String(data.last_label || '');
      if (!nextLabel || nextLabel === label || seenLabels.has(nextLabel)) {
        const error = new Error('drive pagination cursor did not advance');
        error.code = 'drive_pagination_cursor';
        throw error;
      }
      seenLabels.add(nextLabel);
      label = nextLabel;
    }

    const error = new Error(`drive pagination exceeded ${maxPages} pages`);
    error.code = 'drive_pagination_limit';
    throw error;
  }

  const isRetryableDownloadStatus = (status) =>
    status === 0 || status === 408 || status === 429 || (status >= 500 && status < 600);

  // 同批次内重名时追加 (2)(3)…。只动最后一段的文件名 —— 带目录时若目录名里有点，
  // 直接找最后一个 '.' 会把后缀插进目录名里去。
  function uniqueName(name, used) {
    if (!used.has(name)) { used.add(name); return name; }
    const slash = name.lastIndexOf('/');
    const dir = slash >= 0 ? name.slice(0, slash + 1) : '';
    const base = name.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    for (let i = 2; ; i++) {
      const candidate = `${dir}${stem} (${i})${ext}`;
      if (!used.has(candidate)) { used.add(candidate); return candidate; }
    }
  }

  // 图片目录按文档 token 隔离，而不是按标题：标题会重名、序号会随勾选范围变、
  // 批内 -2/-3 后缀又依赖遍历顺序，重导一次目录就对不上，解压到同一处时图片串台。
  // token 是 URL 最后一段（[A-Za-z0-9]），本来就能安全出现在 md 链接里；
  // 拿不到 token 时才退回旧的 safeSlug(stem)。
  function imageDirName(node, stem) {
    const token = String((node && (node.url_token || node.obj_token)) || '').trim();
    return safeSlug(token || stem);
  }

  // 图片目录去重兜底。token 正常情况下唯一，不会触发；退回标题时才可能重名。
  // 不能复用 uniqueName：目录没有扩展名，而 uniqueName 会把最后一个 '.'
  // 之后整段当扩展名（标题里的点很常见，如「v1.2 方案」），序号会插进名字中间。
  // 两篇共用一个 assets 目录时 zip 里会出现重复条目，解压后一篇的图覆盖另一篇。
  function uniqueDir(name, used) {
    if (!used.has(name)) { used.add(name); return name; }
    for (let i = 2; ; i++) {
      const candidate = `${name}-${i}`;
      if (!used.has(candidate)) { used.add(candidate); return candidate; }
    }
  }

  // {node, children:[…]} 的树 → 深度优先扁平列表，带 depth 与祖先标题路径。
  // 深度优先保证：某项的后代 = 它后面 depth 更大的连续一段（面板的级联勾选靠这个）。
  function flatten(roots, depth = 0, path = [], out = []) {
    for (const item of roots) {
      out.push({ node: item.node, depth, path });
      if (item.children && item.children.length) {
        flatten(item.children, depth + 1, path.concat(item.node.title), out);
      }
    }
    return out;
  }

  // 空间根是个「虚拟节点」：get_node 打它一律返回 code 2，但 get_node_child 能列出它的子节点。
  // 所以沿 parent_wiki_token 往上爬，爬到 fetchNode 返回 null 为止 —— 那个 token 就是虚拟根。
  // fetchNode(token, soft) 约定：成功返回节点；soft 且接口报错时返回 null。
  // rootNode 非 null 表示根本身是个真实节点（它自己也该出现在树里）。
  async function findSpaceRoot(startToken, fetchNode) {
    let node = await fetchNode(startToken);
    const spaceId = node.space_id;
    for (let i = 0; i < 64; i++) {
      const parent = node.parent_wiki_token;
      if (!parent) break;
      const next = await fetchNode(parent, true);
      if (!next) return { spaceId, rootToken: parent, rootNode: null };
      node = next;
    }
    return { spaceId, rootToken: node.wiki_token, rootNode: node };
  }

  // 导出的 md 里，图片是跨域的 authcode 链接，code 里带 ~24h 有效期，
  // 放着不动图就会全部失效。所以「图片转本地」要把它们抓到本地再改写链接。
  // 图床域名带区域后缀：飞书是 internal-api-drive-stream.feishu.cn，
  // Lark 是 internal-api-drive-stream-jp.larksuite.com（两边都实测过）。
  const IMG_RE = /!\[([^\]]*)\]\((https:\/\/[^)\s]*\.(?:feishu\.cn|larksuite\.com)\/[^)\s]+)\)/g;
  const EXT_BY_MIME = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
    'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp',
  };

  const imageExt = (mime) => EXT_BY_MIME[String(mime || '').split(';')[0].trim()] || 'png';

  function mdImageUrls(md) {
    return [...new Set([...String(md).matchAll(IMG_RE)].map((m) => m[2]))];
  }

  // mapping: 原始 URL -> zip 内相对路径。没抓下来的原样留着，不要把链接改瞎。
  function rewriteImageLinks(md, mapping) {
    return String(md).replace(IMG_RE, (whole, alt, url) =>
      (mapping[url] ? `![${alt}](${mapping[url]})` : whole));
  }

  // ── zip（STORE，不压缩）──
  // 浏览器没有原生 zip：CompressionStream 只有 deflate，不含 zip 容器。无构建步骤下
  // 引 JSZip 意味着往仓库塞一个 ~100KB 的 min.js。而导出物 docx/pdf/xlsx/png 本身
  // 已是压缩格式，STORE 的体积损失可以忽略，md 又很小 —— 不值得为它加依赖。
  // ponytail: 不支持 zip64，超过 4GB 或 65535 个文件会坏；真到那个量级再说。
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // entries: [{path, blob, crc, size}] → BlobPart 数组。
  // 文件内容始终以 Blob 形式传递，不进 JS 堆 —— 几百 MB 的批次靠这个撑住。
  function zipParts(entries, date = new Date()) {
    const enc = new TextEncoder();
    const uint16Max = 0xffff;
    const uint32Max = 0xffffffff;
    const limitError = (detail) => {
      const error = new RangeError(`ZIP32 limit exceeded: ${detail}`);
      error.code = 'zip_limit';
      return error;
    };
    if (entries.length > uint16Max) throw limitError('entry count');

    // 先校验再写任何头部，避免 DataView 将超范围数值静默截断成损坏的 ZIP。
    const prepared = [];
    let checkedOffset = 0;
    let checkedCentralSize = 0;
    for (const entry of entries) {
      const name = enc.encode(entry.path);
      if (name.length > uint16Max) throw limitError('file name');
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > uint32Max) {
        throw limitError('file size');
      }
      checkedOffset += 30 + name.length + entry.size;
      if (checkedOffset > uint32Max) throw limitError('central directory offset');
      checkedCentralSize += 46 + name.length;
      if (checkedCentralSize > uint32Max) throw limitError('central directory size');
      prepared.push({ entry, name });
    }
    if (checkedOffset + checkedCentralSize + 22 > uint32Max) throw limitError('archive size');

    const dosTime = ((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)) & 0xffff;
    const dosDate = (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;
    const parts = [];
    const central = [];
    let offset = 0;

    for (const { entry: e, name } of prepared) {
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // 文件名是 UTF-8
      local.setUint16(8, 0, true);      // STORE
      local.setUint16(10, dosTime, true);
      local.setUint16(12, dosDate, true);
      local.setUint32(14, e.crc, true);
      local.setUint32(18, e.size, true);
      local.setUint32(22, e.size, true);
      local.setUint16(26, name.length, true);
      parts.push(local.buffer, name, e.blob);

      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);
      cd.setUint16(6, 20, true);
      cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, 0, true);
      cd.setUint16(12, dosTime, true);
      cd.setUint16(14, dosDate, true);
      cd.setUint32(16, e.crc, true);
      cd.setUint32(20, e.size, true);
      cd.setUint32(24, e.size, true);
      cd.setUint16(28, name.length, true);
      cd.setUint32(42, offset, true);
      central.push(cd.buffer, name);

      offset += 30 + name.length + e.size;
    }

    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, entries.length, true);
    eocd.setUint16(10, entries.length, true);
    eocd.setUint32(12, checkedCentralSize, true);
    eocd.setUint32(16, offset, true);
    return parts.concat(central, [eocd.buffer]);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      pickFormat, sanitizeName, uniqueName, uniqueDir, imageDirName, flatten, findSpaceRoot, TYPES,
      crc32, zipParts, imageExt, mdImageUrls, rewriteImageLinks, safeSlug, buildStem, descendantEnd,
      buildDescendantEnds,
      buildDirPrefix, nextSeq, etaSeconds, isFolder, asNode, editTime, withExt, addTokenToFilename,
      formatSize, localDateStamp, readCookie,
      wikiTokenFromPath, driveFolderTokenFromPath, sourceForPath,
      parseDocumentUrl, parseUrlText, buildDirectNode, resolveUrlItem,
      normalizeExportResult, titleFromExportResult, titleFromDownload, filenameFromContentDisposition,
      requestAttachmentFilename,
      copyLogText, appendSourceUrl, retryAsync, withCleanup,
      createRequestTracker, createInterruptibleWait, pollBeforeDeadline,
      isRetryableDownloadStatus, sourceUrlForNode, collectDrivePages,
    };
  }
  if (typeof document === 'undefined') return; // Node 里跑测试时到此为止

  // ───────────────────────── 通信 ─────────────────────────

  const REPO = 'https://github.com/rockbenben/feishu-lark-batch-export';
  const API = '/space/api';

  // 图标均内联 SVG：无需额外资源请求，可随 CSS currentColor / 状态着色。
  const BRAND_SVG = '<svg class="fbe-brand-ico" viewBox="0 0 100 100" width="15" height="15" aria-hidden="true">'
    + '<g fill="currentColor" opacity=".45">'
    + '<rect x="40" y="20" width="46" height="10" rx="5"/>'
    + '<rect x="58" y="45" width="28" height="10" rx="5"/>'
    + '<rect x="58" y="70" width="28" height="10" rx="5"/>'
    + '</g>'
    + '<rect x="16" y="16" width="18" height="18" rx="4.5" fill="none" stroke="currentColor" stroke-width="7"/>'
    + '<g fill="#E8A33D">'
    + '<rect x="34" y="41" width="18" height="18" rx="4.5"/>'
    + '<rect x="34" y="66" width="18" height="18" rx="4.5"/>'
    + '</g></svg>';

  const ICO_REFRESH = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><path d="M13.5 2.5v2.7h-2.7"/></svg>';
  const ICO_SEARCH = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>';
  const ICO_CLEAR = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg>';
  const ICO_GEAR = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.2h11M2.5 8h11M2.5 11.8h11"/><circle cx="5.5" cy="4.2" r="1.4" fill="currentColor" stroke="none"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none"/><circle cx="6.5" cy="11.8" r="1.4" fill="currentColor" stroke="none"/></svg>';
  const ICO_BACK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5"/></svg>';
  const ICO_CHEVRON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';
  const ICO_COPY = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="8" rx="1.4"/><path d="M3.5 10.5H3a1.2 1.2 0 0 1-1.2-1.2V3.2A1.2 1.2 0 0 1 3 2h6.1a1.2 1.2 0 0 1 1.2 1.2v.5"/></svg>';
  const ICO_UPLOAD = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 10.5V3m0 0-2.8 2.8M8 3l2.8 2.8"/><path d="M2.5 10.5v2a1.2 1.2 0 0 0 1.2 1.2h8.6a1.2 1.2 0 0 0 1.2-1.2v-2"/></svg>';

  const ICO_FOLDER = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z"/></svg>';
  const ICO_DOC = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"/><path d="M9 2v3.5h3.5M5.5 8.2h5M5.5 10.8h3.5"/></svg>';
  const ICO_SHEET = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.5" width="11.6" height="11" rx="1.4"/><path d="M2.2 6.2h11.6M2.2 9.8h11.6M6.4 6.2v7.3"/></svg>';
  const ICO_BASE = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.5" width="11.6" height="11" rx="1.4"/><path d="M2.2 6.2h11.6M7.2 6.2v7.3M10.5 6.2v7.3"/></svg>';
  const ICO_FILE = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.8 7.2 6.7 12.3a2.6 2.6 0 0 1-3.7-3.7l5.6-5.6a1.75 1.75 0 0 1 2.5 2.5L5.7 10.9a.9.9 0 0 1-1.3-1.3l4.6-4.6"/></svg>';
  const ICO_MIND = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true"><circle cx="4" cy="8" r="1.6"/><circle cx="12" cy="4.5" r="1.5"/><circle cx="12" cy="11.5" r="1.5"/><path d="M5.6 7.4 10.5 5M5.6 8.6l4.9 2.4"/></svg>';

  function kindMeta(objType, folderLike) {
    if (folderLike) return { cls: 'fbe-ico--folder', svg: ICO_FOLDER };
    if (objType === 2 || objType === 22) return { cls: 'fbe-ico--doc', svg: ICO_DOC };
    if (objType === 3) return { cls: 'fbe-ico--sheet', svg: ICO_SHEET };
    if (objType === 8) return { cls: 'fbe-ico--base', svg: ICO_BASE };
    if (objType === 12) return { cls: 'fbe-ico--file', svg: ICO_FILE };
    return { cls: 'fbe-ico--dead', svg: ICO_MIND };
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // URL 列表里每行 wiki 都要单独打一次 get_node，行与行之间留的间隔。
  const URL_RESOLVE_DELAY_MS = 400;
  const API_TIMEOUT_MS = 30000;
  const activeRequests = createRequestTracker();
  let fileNameRequestSeq = 0;

  // 取错这个 cookie 的症状是「文档能列出来、一篇也导不出」：列表全是 GET，不带这个头。
  const csrf = () => readCookie(document.cookie, '_csrf_token');

  function cancelledError() {
    const error = new Error(t('stopped'));
    error.cancelled = true;
    error.retryable = false;
    return error;
  }

  // 重试间隔也要能被「停止」打断：429 带 Retry-After 时最长等 30 秒，文档间留的 1.5 秒也是，
  // 登记进 activeRequests 后按「停止」立刻中止等待并抛出 cancelled，不必空等。
  const interruptibleWait = createInterruptibleWait(
    activeRequests,
    () => stopped,
    cancelledError,
  );

  // 无回调的 sendMessage 把失败留在 chrome.runtime.lastError 里，只在控制台刷一条
  // "Unchecked runtime.lastError"。回读 lastError 才能把失败变成能 catch 的拒绝。
  function runtimeMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || 'extension message failed'));
        else resolve(response);
      });
    });
  }

  // ── 文案 ──
  // 默认跟随浏览器语言（chrome.i18n）。手动指定语言时只能自己把 messages.json 读进来
  // 解析 —— chrome.i18n 没有运行时覆盖 locale 的 API。
  // 注意：扩展名、描述、工具栏 tooltip 走 manifest 的 __MSG__，永远跟浏览器语言，
  // 切不了。那是 chrome.i18n 的硬限制，不是这里少写了代码。
  const LANGS = ['zh_CN', 'en'];
  let MSG = null; // null = 跟随浏览器

  function t(key, ...subs) {
    if (MSG && MSG[key]) {
      return String(MSG[key].message).replace(/\$(\d)/g, (_, n) => String(subs[n - 1] ?? ''));
    }
    // 扩展被重新加载后（手动重载，或商店版静默自动更新），已打开的页面里这份 content
    // script 的 context 已失效，chrome.i18n.getMessage 会抛 Extension context
    // invalidated。取不到文案就退回 key：界面难看一点，但这函数还用在拼错误消息上，
    // 让它抛等于错误处理本身也会炸，正在跑的队列会每一篇都报这个。
    try {
      return (typeof chrome !== 'undefined' && chrome.i18n
        && chrome.i18n.getMessage(key, subs.map(String))) || key;
    } catch (e) { return key; }
  }

  function loadLocale(lang) {
    if (!LANGS.includes(lang)) { MSG = null; return Promise.resolve(); }
    return new Promise((resolve) => {
      // 同上：context 失效时 sendMessage 直接抛，不是走 lastError。
      try {
        chrome.runtime.sendMessage({ type: 'fbe-locale', lang }, (res) => {
          void chrome.runtime.lastError; // service worker 没起来时别往控制台喷
          MSG = res || null;             // 读不到就退回浏览器语言，别把界面变成一堆 key
          resolve();
        });
      } catch (e) { MSG = null; resolve(); }
    });
  }

  const typeName = (objType) =>
    (TYPES[objType] ? t(TYPES[objType].key) : t('typeUnknown', objType));

  // 飞书的 policy-sdk 劫持了 window.fetch，自发的 fetch 一律 Failed to fetch。必须用 XHR。
  function xhr(method, url, body, timeoutMs = API_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open(method, url, true);
      x.withCredentials = true;
      x.timeout = timeoutMs;
      if (body) {
        x.setRequestHeader('Content-Type', 'application/json');
        x.setRequestHeader('x-csrftoken', csrf());
      }
      const release = activeRequests.track(x);
      let settled = false;
      const settle = (complete) => {
        if (settled) return;
        settled = true;
        release();
        complete();
      };
      x.onload = () => settle(() => {
        try { resolve(JSON.parse(x.responseText)); }
        catch (e) {
          // 带上响应体。业务错误是 HTTP 200 + JSON 里的 code，走不到这儿；
          // 走到这儿说明被网关挡了，而理由只写在这段纯文本里（比如 csrf token error）。
          // 光报状态码的话，权限、CSRF、限频看上去一模一样。
          reject(new Error(t('errNotJson', x.status,
            (x.responseText || '').replace(/\s+/g, ' ').trim().slice(0, 200))));
        }
      });
      x.onerror = () => settle(() => reject(new Error(t('errNetwork'))));
      x.ontimeout = () => settle(() => {
        const error = new Error(t('errRequestTimeout', Math.ceil(timeoutMs / 1000)));
        error.timedOut = true;
        reject(error);
      });
      x.onabort = () => settle(() => reject(cancelledError()));
      try { x.send(body ? JSON.stringify(body) : null); }
      catch (error) { settle(() => reject(error)); }
    });
  }

  // soft=true 时接口报错返回 null（用来探测「这个 token 是不是虚拟根」），网络错误照样抛。
  async function getNode(wikiToken, soft) {
    const r = await xhr('GET', `${API}/wiki/v2/tree/get_node/?wiki_token=${wikiToken}`);
    if (r.code !== 0) {
      if (soft) return null;
      throw new Error(t('errReadNode', `${r.code} ${r.msg || ''}`));
    }
    return r.data;
  }

  function urlErrorText(reason) {
    if (reason === 'protocol') return t('errUrlProtocol');
    if (reason === 'origin') return t('errUrlOrigin');
    if (reason === 'path') return t('errUrlPath');
    if (reason === 'token') return t('errUrlToken');
    return t('errUrlInvalid');
  }

  async function scanUrls(file, onProgress) {
    const parsed = parseUrlText(await file.text(), location.origin);
    for (const e of parsed.errors) {
      log(appendSourceUrl(t('urlInvalidLine', e.lineNumber, urlErrorText(e.reason)), e.raw));
    }
    // 重复项前面没有逐行报过（不像无效行），这里汇总一次，免得 20 行变成 18 篇没人知道
    if (parsed.duplicates.length) {
      log(t('urlDeduped', parsed.duplicates.length,
        parsed.duplicates.slice(0, 5).map((d) => d.lineNumber).join(', ')));
    }
    if (!parsed.items.length) throw new Error(t('errNoValidUrl'));

    const roots = [];
    for (let i = 0; i < parsed.items.length; i++) {
      const item = parsed.items[i];
      onProgress(i, parsed.items.length);
      try {
        const node = await resolveUrlItem(item, getNode);
        roots.push({ node, children: [] });
      } catch (e) {
        log(appendSourceUrl(t('urlReadFailed', item.lineNumber, item.urlToken, e.message), item.url));
      }
      // wiki 行每行都要打一次 get_node 做 token 转换；大批背靠背请求容易撞限频。
      // 直解文档不发网络请求，不用等。失败也等 —— 限频往往正是失败原因。
      if (item.kind === 'wiki') await sleep(URL_RESOLVE_DELAY_MS);
    }
    onProgress(parsed.items.length, parsed.items.length);
    // 逐行错误前面已经报过；但一个都没读出来时不能走成功分支说「列出 0 个链接」，
    // 那看起来像列表本来就是空的。
    if (!roots.length) throw new Error(t('errUrlsAllFailed'));
    return roots;
  }

  // ── 云空间（非知识库）──
  // 实测：参数越少越好，加 type/rank 那些反而 500。node_list 才是真正的子项，
  // entities.nodes 里还混着父节点自己。分页靠 has_more + last_label。
  async function driveList(path, extra = '') {
    try {
      return await collectDrivePages(async (label) => {
        const url = `${API}/explorer/v3/${path}?length=50${extra}`
          + (label ? `&last_label=${encodeURIComponent(label)}` : '');
        const r = await xhr('GET', url);
        if (r.code !== 0) throw new Error(t('errReadDrive', `${r.code} ${r.msg || ''}`));
        return r.data || {};
      });
    } catch (error) {
      if (error.code === 'drive_pagination_cursor') throw new Error(t('errDrivePaginationCursor'));
      if (error.code === 'drive_pagination_limit') throw new Error(t('errDrivePaginationLimit'));
      throw error;
    }
  }

  async function getChildren(spaceId, wikiToken) {
    const url = `${API}/wiki/v2/tree/get_node_child/?space_id=${spaceId}&wiki_token=${wikiToken}`
      + '&expand_shortcut=true&exclude_fields=5&is_pre_heating=false';
    const r = await xhr('GET', url);
    if (r.code !== 0) throw new Error(t('errReadChildren', `${r.code} ${r.msg || ''}`));
    return (r.data && r.data[wikiToken]) || [];
  }

  // 返回下载信息。ext 为 null 表示附件直下，文件名稍后从下载响应头取得。
  async function exportOne(node, fmt, needComment) {
    if (fmt.api === null) return { url: `${API}/box/stream/download/all/${node.obj_token}`, ext: null };

    const created = await xhr('POST', `${API}/export/create/`, {
      token: node.obj_token, type: fmt.api, file_extension: fmt.ext,
      event_source: '1', need_comment: !!needComment, sub_id: '',
    });
    if (created.code !== 0) throw new Error(t('errCreate', `${created.code} ${created.msg || ''}`));

    const ticket = created.data.ticket;
    const query = `${API}/export/result/${ticket}?token=${node.obj_token}&type=${fmt.api}`;
    const ready = await pollBeforeDeadline(async (timeoutMs) => {
      if (stopped) throw cancelledError();
      const r = await xhr('GET', query, null, timeoutMs);
      if (r.code !== 0) throw new Error(t('errQuery', `${r.code} ${r.msg || ''}`));
      const res = (r.data && r.data.result) || {};
      if (res.job_status === 0) {
        const result = normalizeExportResult(res, fmt.ext);
        return {
          url: `${API}/box/stream/download/all/${result.fileToken}`,
          ext: result.ext,
          fileName: result.fileName,
        };
      }
      // 1/2 = 排队中/处理中；其余非零一律当失败
      if (res.job_status !== 1 && res.job_status !== 2) {
        throw new Error(res.job_error_msg || t('errExport', res.job_status));
      }
      return null;
    }, sleep, Date.now, Date.now() + 120000);
    if (!ready) throw new Error(t('errTimeout'));
    return ready;
  }

  // 图片那些 authcode 链接实测必须 withCredentials=false —— 带 cookie 会被 CORS 拒。
  function fetchBlob(url, withCredentials = true, timeoutMs = 0) {
    if (stopped) return Promise.reject(cancelledError());
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('GET', url, true);
      x.withCredentials = withCredentials;
      x.timeout = timeoutMs;
      x.responseType = 'blob';
      const release = activeRequests.track(x);
      let settled = false;
      const settle = (complete) => {
        if (settled) return;
        settled = true;
        release();
        complete();
      };
      const fail = (message, retryable) => {
        const error = new Error(message);
        error.retryable = retryable;
        // Retry-After 只认 delta 秒（HTTP-date 形式飞书不用）；值非法就忽略。
        if (retryable) {
          const after = Number(x.getResponseHeader('Retry-After'));
          if (Number.isFinite(after) && after > 0) error.retryAfterMs = Math.min(after, 30) * 1000;
        }
        settle(() => reject(error));
      };
      x.onload = () => (x.status === 200
        ? settle(() => resolve(x.response))
        : fail(`HTTP ${x.status}`, isRetryableDownloadStatus(x.status)));
      x.onerror = () => fail(t('errNetwork'), true);
      x.ontimeout = () => fail(t('errNetwork'), true);
      x.onabort = () => settle(() => reject(cancelledError()));
      try { x.send(); }
      catch (error) { settle(() => reject(error)); }
    });
  }

  // 读一遍算 CRC，然后丢掉 ArrayBuffer，只留 Blob（浏览器管，可落盘）。
  async function toEntry(path, blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { path, blob, crc: crc32(bytes), size: bytes.length };
  }

  // 图片放在 md 同级的 assets/ 下，所以 md 里写的相对链接跟目录深度无关，
  // 开不开「保留目录结构」都不用改写成 ../../ 那种东西。dir 由调用方按文档 token
  // 生成（imageDirName），一篇文档永远对应同一个图片目录，不同文档不共用。
  async function localizeImages(md, dir, dirPrefix) {
    const urls = mdImageUrls(md);
    const mapping = {};   // url → md 里的相对链接
    const entries = [];
    for (const url of urls) {
      try {
        // 首次失败后再试两次；重试本身不写日志，三次都失败才由外层 catch 报一次。
        const blob = await retryAsync(
          () => fetchBlob(url, false, 15000),
          2,
          interruptibleWait,
          1000,
        );
        const rel = `assets/${dir}/${String(entries.length + 1).padStart(3, '0')}.${imageExt(blob.type)}`;
        mapping[url] = rel;
        entries.push(await toEntry(dirPrefix + rel, blob));
      } catch (e) {
        if (e && e.cancelled) throw e;
        log(appendSourceUrl(t('imgFailed', e.message), url));
      }
    }
    return { md: rewriteImageLinks(md, mapping), entries };
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ───────────────────────── 面板 ─────────────────────────

  let rows = [];      // flatten() 的结果
  let failed = [];
  let stopped = false;
  let running = false;
  let scanning = false;
  let selectedUrlFile = null;
  let copyFeedbackTimer = null;
  let collapsedRows = new Set();
  let selectedOnly = false;
  let settingsOpenerId = 'fbe-settings-btn';
  // 上次成功列出的是哪个页面。打开面板时落在目标明确的页面（知识库文档页/文件夹页）
  // 就自动列一次，同一页面不重复列；「我的云空间」意图不明确，不自动跑。
  let listedFor = null;
  // 列表是由哪个来源列出来的。当前页可能同时支持多个来源（在知识库页选「我的云空间」），
  // 重开面板时不能只按 URL 猜来源 —— 否则下拉写着「当前知识库」，树里却是云空间的内容。
  let listedSource = null;
  let listedUrlFile = null;
  // 上一次成功列出是 0 项。空态文案和来源在重开/换语言后都要继续成立，
  // 不能被 emptyInviteText 当成「还没列过」重新邀请一次。
  let listedEmpty = false;

  const $ = (id) => document.getElementById(id);

  // 失败/跳过行在两种语言里都以 ✗ 或 − 开头（见 _locales 的 itemFailed /
  // urlInvalidLine 等）。出现这种行时让复制按钮常驻，普通的「列出 N 项」不值得一个按钮。
  const LOG_TOOLS_ON_RE = /[✗−]/;

  // 每次追加之前判断「前面有没有内容」，本来要对整个日志做一次 textContent 读取
  // —— 那是把已渲染的全部节点重新拼成字符串，一行一次，长批次下是平方级的开销。
  // 自己记一个「有没有写过」就够：日志只由 log() 追加，两处清空（scan / rebuildPanel）
  // 负责把标记抹掉。
  let logHasLines = false;

  function log(msg) {
    const el = $('fbe-log');
    const wrap = $('fbe-log-wrap');
    const latest = $('fbe-log-latest');
    latest.textContent = msg;
    latest.title = msg;
    wrap.hidden = false; // 没话说的时候不占地方
    // 一行一个 span：✗ 行要有自己的颜色，整块 textContent 拼接做不到。
    // 复制读的是 textContent，span 不改变复制结果。
    const line = document.createElement('span');
    line.textContent = (logHasLines ? '\n' : '') + msg;
    logHasLines = true;
    const trimmed = msg.trimStart();
    if (trimmed.startsWith('✗')) line.classList.add('fbe-fail');
    else if (trimmed.startsWith('−')) line.classList.add('fbe-skip');
    if (LOG_TOOLS_ON_RE.test(msg)) wrap.classList.add('fbe-log-tools-on');
    el.append(line);
    el.scrollTop = el.scrollHeight;
  }

  async function copyCurrentLog() {
    const button = $('fbe-log-copy');
    const label = button.querySelector('.fbe-log-copy-txt') || button;
    button.disabled = true;
    clearTimeout(copyFeedbackTimer);
    try {
      const copied = await copyLogText(
        $('fbe-log').textContent,
        async (text) => {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            try {
              await navigator.clipboard.writeText(text);
              return;
            } catch (err) {
              // 宿主页面失去焦点或权限受阻时尝试 textarea 降级
            }
          }
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          ta.style.top = '-9999px';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          const ok = document.execCommand('copy');
          ta.remove();
          if (!ok) throw new Error('copy command failed');
        },
      );
      label.textContent = copied ? t('copyLogDone') : t('copyLogFailed');
      button.title = label.textContent;
    } catch (e) {
      label.textContent = t('copyLogFailed');
      button.title = `${t('copyLogFailed')}: ${e.message}`;
    } finally {
      button.disabled = false;
      copyFeedbackTimer = setTimeout(() => {
        if (!button.isConnected) return;
        label.textContent = t('copyLog');
        button.title = t('copyLog');
      }, 1600);
    }
  }

  // 最后一次真实读数：停止收尾时要用。「停在 1/7」和「完成 7/7」是两回事。
  let lastProgress = { done: 0, total: 0 };

  function setProgress(done, total, elapsedMs) {
    const bar = $('fbe-progress');
    if (total <= 0) { bar.hidden = true; return; }
    bar.hidden = false;
    lastProgress = { done, total };
    if (running) setFabState('running');
    const left = etaSeconds(done, elapsedMs, total);
    const eta = left === null ? ''
      : (left < 60 ? t('etaSec', left) : t('etaMin', Math.round(left / 60)));
    $('fbe-progress-text').textContent = `${done} / ${total}${eta ? ` · ${eta}` : ''}`;
    $('fbe-progress-fill').style.width = `${Math.round((done / total) * 100)}%`;
  }

  // 每次勾选都会连着问好几遍（级联、refreshMarks、refreshCount 各一次），
  // 每次 querySelectorAll 都是一趟全树遍历。行只有 renderTree 会重建，
  // 所以缓存到重建为止 —— querySelectorAll 的结果在这里是稳定的。
  // 失效必须由 renderTree 显式触发：靠行数去猜的话，一次行数相同的重新列出
  // 会把上一批已经脱离文档的旧 checkbox 返回出去，勾了也不会有任何反应。
  let boxCache = null;
  function checkboxes() {
    if (!boxCache) boxCache = Array.from($('fbe-tree').querySelectorAll('input[type=checkbox]'));
    return boxCache;
  }
  function invalidateBoxes() {
    boxCache = null;
  }

  function updatePreview() {
    const box = $('fbe-preview');
    if (!box) return;
    const selected = checkboxes().filter((cb) => cb.checked);
    let sample = selected.length ? rows[selected[0].dataset.i] : null;
    if (!sample) {
      sample = rows.find((r) => r.path.length > 0 && pickFormat(r.node.obj_type, 'auto'))
        || rows.find((r) => pickFormat(r.node.obj_type, 'auto'))
        || {
          node: {
            title: t('previewSampleDoc'),
            obj_type: 22,
            obj_token: 'doxcnAbC123',
            url_token: 'doxcnAbC123',
          },
          path: [t('previewSampleFolder')],
        };
    }

    const want = $('fbe-fmt').value;
    const fmt = pickFormat(sample.node.obj_type, want) || { api: 'docx', ext: 'md' };
    const keepTree = $('fbe-dirs').checked;
    const nameOpts = {
      number: $('fbe-num').checked,
      parent: $('fbe-parent').checked,
      token: $('fbe-token').checked,
    };
    const dirPrefix = buildDirPrefix(sample.path, keepTree);
    const stem = buildStem(
      1,
      sample.path[sample.path.length - 1],
      sample.node.title || t('untitled'),
      nameOpts,
    );
    const plainName = withExt(stem, fmt.ext);
    const tokenName = addTokenToFilename(
      plainName,
      sample.node.url_token || sample.node.obj_token,
      nameOpts.token,
    );
    const archivePath = dirPrefix + tokenName;
    const withImages = $('fbe-img').checked && fmt.ext === 'md';
    const imgPath = withImages ? `${dirPrefix}assets/${imageDirName(sample.node, stem)}/001.png` : '';

    box.textContent = '';
    const mainLine = document.createElement('div');
    mainLine.className = 'fbe-preview-path';
    mainLine.textContent = selected.length === 1 ? tokenName : archivePath;
    box.appendChild(mainLine);
    if (imgPath) {
      // 一篇 Markdown 只有实际保存了图片才会打包，否则直接下载文件本身。
      if (selected.length === 1) {
        const zipLine = document.createElement('div');
        zipLine.textContent = t('previewZipWithImages', archivePath);
        box.appendChild(zipLine);
      }
      const imgLine = document.createElement('div');
      imgLine.className = 'fbe-preview-img';
      imgLine.textContent = imgPath;
      box.appendChild(imgLine);
    }
  }

  function updateMetaSummary() {
    const el = $('fbe-meta-summary');
    if (!el) return;
    const fmt = $('fbe-fmt').value;
    const fmtHint = fmt === 'md' ? t('fmtHintMd')
      : fmt === 'docx' ? t('fmtHintDocx')
      : fmt === 'pdf' ? t('fmtHintPdf')
      : t('fmtHintAuto');
    const parts = [fmtHint];
    if ($('fbe-img').checked && (fmt === 'auto' || fmt === 'md')) parts.push(t('summaryImages'));
    if ($('fbe-comment').checked) parts.push(t('summaryComments'));
    if ($('fbe-dirs').checked) parts.push(t('summaryDirs'));
    if ($('fbe-token').checked) parts.push(t('summaryToken'));
    el.textContent = parts.join(' · ');
  }

  function syncFormatUI() {
    const fmt = $('fbe-fmt').value;
    const panel = $('fbe-panel');
    if (panel) {
      panel.querySelectorAll('.fbe-seg-btn').forEach((btn) => {
        const active = btn.dataset.fmt === fmt;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }
    const imgInactive = fmt === 'docx' || fmt === 'pdf';
    if ($('fbe-opt-img')) $('fbe-opt-img').classList.toggle('is-muted', imgInactive);
    if ($('fbe-img-note')) $('fbe-img-note').hidden = !imgInactive;
    const parentRedundant = $('fbe-dirs').checked;
    if ($('fbe-opt-parent')) $('fbe-opt-parent').classList.toggle('is-muted', parentRedundant);
    if ($('fbe-parent-note')) $('fbe-parent-note').hidden = !parentRedundant;
    updateMetaSummary();
    updatePreview();
  }

  function syncSettingsView() {
    const more = $('fbe-more');
    const panel = $('fbe-panel');
    if (!more || !panel) return;
    const isOpen = !!more.open;
    panel.classList.toggle('fbe-settings-open', isOpen);
    const btn = $('fbe-settings-btn');
    if (btn) btn.setAttribute('aria-expanded', String(isOpen));
    const body = $('fbe-body');
    if (body) body.scrollTop = 0;
    if (isOpen) updatePreview();
  }

  function sourceChanged() {
    if (!rows.length || running || scanning) return false;
    const src = $('fbe-src').value;
    if (src !== listedSource) return true;
    if (src === 'urls') return selectedUrlFile !== listedUrlFile;
    return src !== 'drive' && listedFor !== location.pathname;
  }

  function syncTally() {
    const boxes = checkboxes();
    const treeLines = $('fbe-tree').children;
    let n = 0, live = 0, hidden = 0, visible = 0;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      if (box.disabled) continue;
      live++;
      if (box.checked) n++;
      if (!treeLines[i].hidden) visible++;
      else if (box.checked) hidden++;
    }
    const count = $('fbe-count');
    count.textContent = rows.length && !scanning ? t('selectedCount', n, live) : '';
    count.dataset.action = selectedOnly ? t('backToList') : t('selectedOnly');
    count.setAttribute('aria-label', count.textContent + ' ' + count.dataset.action);
    count.setAttribute('aria-pressed', String(selectedOnly));
    count.disabled = scanning || (!selectedOnly && n === 0);
    const notice = $('fbe-hidden-count');
    notice.hidden = hidden === 0;
    notice.textContent = hidden ? t('hiddenSelected', hidden) : '';
    // 全选只操作筛选结果，导出仍包含所有已选项。
    const shown = n - hidden;
    const all = $('fbe-all');
    all.disabled = running || scanning || visible === 0;
    all.checked = visible > 0 && shown === visible;
    all.indeterminate = shown > 0 && shown < visible;
    return n;
  }

  function syncTaskLock() {
    // fieldset 禁用整组控件，仍保留每一行原本的可导出状态。
    $('fbe-selection').disabled = running;
    for (const id of SETTING_IDS) {
      if (id !== 'fbe-lang') $(id).disabled = running;
    }
    $('fbe-panel').querySelectorAll('.fbe-seg-btn, #fbe-settings-btn, #fbe-meta-summary')
      .forEach((button) => { button.disabled = running; });
    $('fbe-more').inert = running;
  }

  function refreshCount() {
    const boxes = checkboxes();
    const treeLines = $('fbe-tree').children;
    for (let i = 0; i < boxes.length; i++) {
      treeLines[i].classList.toggle('is-checked', boxes[i].checked);
    }
    if (selectedOnly && boxes.length) applyFilter();
    const n = syncTally();
    // 列出过程中旧列表还在 DOM 里（只是藏起来了），此时导出、换来源都会作用在旧树上。
    // 把会改变「正在列什么/导什么」的控件一起锁住，扫描结束再由这里统一放开。
    const startBtn = $('fbe-start');
    const stale = sourceChanged();
    $('fbe-panel').classList.toggle('fbe-stale', stale);
    $('fbe-source-notice').hidden = !stale;
    startBtn.disabled = running || scanning || stale || n === 0;
    $('fbe-retry').disabled = running || scanning || stale;
    startBtn.textContent = n > 0 ? t('btnStartCount', n) : t('btnStart');
    const scanBtn = $('fbe-scan');
    scanBtn.disabled = running || scanning;
    const scanLabel = $('fbe-scan-label');
    if (scanLabel) scanLabel.textContent = rows.length && !stale ? t('relistDocs') : t('listDocs');
    $('fbe-src').disabled = running || scanning;
    $('fbe-url-choose').disabled = running || scanning;
    $('fbe-url-file').disabled = running || scanning;
    // 没列表可筛、或正在列列表时，输入筛选只会得到「没有标题匹配」，
    // 看起来像已经列完但没有结果。跟着列表一起启用/禁用。
    $('fbe-q').disabled = scanning || rows.length === 0;
    if ($('fbe-q-clear')) $('fbe-q-clear').disabled = scanning || rows.length === 0;
    // 主按钮跟着当前这一步走：还没列出东西时，该点的是「列出文档」；
    // 列出来了，重心才移到「开始导出」。任何时刻只有一个显眼的下一步。
    scanBtn.classList.toggle('fbe-btn--go', (!rows.length || stale) && !running && !scanning);
    scanBtn.classList.toggle('fbe-btn--subtle', rows.length > 0 && !stale);
    // URL 列表没有修改时间（editTime=0），按时间勾选只会清空已有选择、勾中 0 篇。
    // 与其让用户白点一次再猜为什么全没了，不如直接禁用并说明。
    const hasEditTime = rows.some((row) => editTime(row.node) > 0);
    $('fbe-since').disabled = rows.length === 0 || scanning || running || !hasEditTime;
    $('fbe-since').title = rows.length && !hasEditTime ? t('recentNoTime') : t('recentTip');
    if ($('fbe-more') && $('fbe-more').open) updatePreview();
  }

  // 列表为空时，让位给一句「接下来做什么」，而不是留一片空白。
  // busy：扫描中的提示要呼吸（大知识库要跑几分钟，静帧和卡死无法区分）。
  function showEmpty(text, busy, state) {
    $('fbe-tree').hidden = !!text;
    $('fbe-empty').hidden = !text;
    $('fbe-empty').classList.toggle('busy', !!busy);
    if (text) {
      $('fbe-empty').textContent = text;
      $('fbe-empty').dataset.state = state || (busy ? 'busy' : 'invite');
    }
  }

  // 空态开场白跟着当前来源走：URL 模式的下一步是「选好 TXT」，不是「选好来源」。
  // 知识库首页/设置页没有文档 token，点什么都不会有结果 —— 开场就说清楚该去哪儿，
  // 不要等用户点了「列出文档」再抛一条错误。
  function emptyInviteText() {
    const src = $('fbe-src').value;
    if (src === 'urls') return t('emptyInviteUrls');
    if (src === 'wiki'
      && /\/wiki\//.test(location.pathname)
      && !wikiTokenFromPath(location.pathname)) return t('emptyWikiHome');
    if (listedEmpty && src === listedSource
      && listedFor === (src === 'urls' ? 'urls' : location.pathname)) return t('emptyNoDocs');
    return t('emptyInvite');
  }

  function setFoldState(line, collapsed, filtering) {
    const btn = line.querySelector('.fbe-fold');
    if (!btn) return;
    const label = collapsed ? t('expandGroup') : t('collapseGroup');
    btn.disabled = filtering;
    btn.classList.toggle('is-collapsed', collapsed);
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }

  function applyCollapse() {
    const lines = $('fbe-tree').children;
    const hideUntilDepth = [];
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i].depth;
      while (hideUntilDepth.length && d <= hideUntilDepth[hideUntilDepth.length - 1]) {
        hideUntilDepth.pop();
      }
      const line = lines[i];
      if (!line) continue;
      line.classList.toggle('fbe-collapsed-hide', hideUntilDepth.length > 0);
      const isCollapsed = collapsedRows.has(i);
      setFoldState(line, isCollapsed, false);
      if (isCollapsed && rowEnd(i) > i + 1) hideUntilDepth.push(d);
    }
  }

  // 过滤只管显示，不碰勾选状态 —— 行是 CSS 隐藏的，checkbox 还在 DOM 里，
  // checkboxes() 与 rows 的下标对应关系因此不受影响。
  function applyFilter() {
    const q = $('fbe-q').value.trim().toLowerCase();
    if ($('fbe-q-clear')) $('fbe-q-clear').hidden = !q;
    $('fbe-tree').classList.toggle('fbe-filtering', selectedOnly || !!q);
    // 「全选」在有筛选时只作用于可见行。标签必须说清楚，否则用户清掉筛选后
    // 才发现只勾了刚才看到的那几条 —— 备份少文件比多文件更难发现。
    $('fbe-all-label').textContent = selectedOnly ? t('clearSelected') : q ? t('selectAllFiltered') : t('selectAll');
    const lines = Array.from($('fbe-tree').children);
    if (selectedOnly) {
      const boxes = checkboxes();
      lines.forEach((line, i) => { line.hidden = !boxes[i].checked; });
      showEmpty(boxes.some((box) => box.checked) ? '' : t('emptySelected'), false, 'empty');
      return;
    }
    if (!q) {
      lines.forEach((l) => { l.hidden = false; });
      applyCollapse();
      showEmpty(rows.length ? '' : emptyInviteText(), false, listedEmpty ? 'empty' : 'invite');
      return;
    }

    // 深度优先列表中，下一条可见行若更深，当前行就是它的祖先，也要显示。
    let nextVisibleDepth = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const { node, depth } = rows[i];
      const hasVisibleChild = nextVisibleDepth > depth;
      const visible = hasVisibleChild || String(node.title || '').toLowerCase().includes(q);
      lines[i].hidden = !visible;
      if (!visible) continue;
      setFoldState(lines[i], !hasVisibleChild, true);
      nextVisibleDepth = depth;
    }
    showEmpty(nextVisibleDepth >= 0 ? '' : t('emptyNoMatch', $('fbe-q').value.trim()), false, 'nomatch');
  }

  // checked 永远精确等于「这篇会被导出」；indeterminate 只是「我自己没选、但下面还有货」
  // 的提示。两者语义不混，所以收集选中项的逻辑不受影响。
  function refreshMarks() {
    const boxes = checkboxes();
    for (let i = 0; i < rows.length; i++) {
      if (boxes[i].checked) { boxes[i].indeterminate = false; continue; }
      let any = false;
      for (let j = i + 1, end = rowEnd(i); j < end; j++) {
        if (boxes[j].checked) { any = true; break; }
      }
      boxes[i].indeterminate = any;
    }
  }

  function renderTree() {
    const tree = $('fbe-tree');
    invalidateBoxes(); // 下面的重建会换掉全部 checkbox
    tree.textContent = '';
    rows.forEach((row, i) => {
      const line = document.createElement('div');
      line.style.paddingLeft = `${14 + row.depth * 16}px`;
      line.style.setProperty('--depth', String(row.depth));
      const hasKids = rowEnd(i) > i + 1;
      let foldEl;
      if (hasKids) {
        foldEl = document.createElement('button');
        foldEl.type = 'button';
        foldEl.className = 'fbe-fold';
        foldEl.innerHTML = ICO_CHEVRON;
        foldEl.onclick = (e) => {
          e.stopPropagation();
          if (collapsedRows.has(i)) collapsedRows.delete(i);
          else collapsedRows.add(i);
          applyCollapse();
        };
      } else {
        foldEl = document.createElement('span');
        foldEl.className = 'fbe-fold-spacer';
        foldEl.setAttribute('aria-hidden', 'true');
      }

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.i = String(i);
      // 导不出来的类型（思维笔记）直接不给勾 —— 让人选中一个注定被跳过的东西，
      // 是把失败推迟到导出之后才告诉他。pickFormat 返回 null 只跟类型有关，
      // 跟当前选的格式无关，所以这里就能定。
      const exportable = !!pickFormat(row.node.obj_type, 'auto');
      // 目录不是「飞书在本地生成、扩展拿不到」，它只是没有自己的文件可导。
      // 用 notExportable 套在目录上会显示「类型 4导不出来……」，既是术语又给错原因。
      const folderLike = isFolder(row.node) || (row.node.has_child && !TYPES[row.node.obj_type]);
      if (folderLike) {
        line.classList.add('fbe-group');
        cb.disabled = true;
        line.title = t('notExportableFolder');
      } else if (!exportable) {
        cb.disabled = true;
        line.classList.add('fbe-dead');
        line.title = t('notExportable', typeName(row.node.obj_type));
      }

      const ico = document.createElement('span');
      const meta = kindMeta(row.node.obj_type, folderLike);
      ico.className = `fbe-ico ${meta.cls}`;
      ico.innerHTML = meta.svg;

      // 标题左、类型右，两列对齐 —— 这才让它读起来像一张装箱单，而不是文件选择器
      const label = document.createElement('label');
      label.className = 'fbe-name';
      label.textContent = row.node.title || t('untitled');
      cb.setAttribute('aria-label', label.textContent);
      // 截断的长标题要有全名可看；dead/group 行整行已挂提示，不抢它
      if (exportable && !folderLike) label.title = row.node.title || t('untitled');
      const tag = document.createElement('em');
      tag.className = 'fbe-kind';
      tag.textContent = folderLike ? t('typeFolder') : typeName(row.node.obj_type);
      // 默认连带子孙（「导出整个目录」是最常见的操作）；按住 Alt 只作用于这一条，
      // 于是「只要目录本身这篇」和「取消目录但保留已勾的子项」都是单次操作。
      const toggle = (cascade) => {
        if (cascade && !selectedOnly) {
          const boxes = checkboxes();
          const lines = $('fbe-tree').children;
          // 禁用的（导不出的类型）不能被级联带上 —— 程序化赋值绕得过 disabled
          for (let j = i + 1, end = rowEnd(i); j < end; j++) {
            if (!boxes[j].disabled && !lines[j].hidden) boxes[j].checked = cb.checked;
          }
        }
        refreshMarks();
        refreshCount();
      };
      cb.onclick = (e) => {
        toggle(!e.altKey);
        // 键盘取消勾选后，本行会消失。把焦点留在待复核的文档内。
        if (selectedOnly && !cb.checked && e.detail === 0) {
          const boxes = checkboxes();
          const next = boxes.find((box, index) => index > i && box.checked);
          (next || boxes.findLast((box) => box.checked) || $('fbe-count')).focus();
        }
      };
      // 程序化赋值绕得过 disabled —— 不挡住 label 点击，「导不出不给勾」就只是画给人看的
      label.onclick = (e) => {
        if (running) return;
        // 目录自己的框不能勾，但名字可以当「全选这个目录」的入口：
        // 任何一篇后代没勾就补齐，全勾了再点就清空。目录本身始终不进入导出集合。
        if (folderLike) {
          const boxes = checkboxes();
          const treeLines = $('fbe-tree').children;
          const end = rowEnd(i);
          let anyUnchecked = false;
          // 和「全选」同一口径：筛选时必须只看可见行，别把藏起来的文档也打包。
          for (let j = i + 1; j < end; j++) {
            if (!boxes[j].disabled && !treeLines[j].hidden && !boxes[j].checked) {
              anyUnchecked = true;
              break;
            }
          }
          for (let j = i + 1; j < end; j++) {
            if (!boxes[j].disabled && !treeLines[j].hidden) boxes[j].checked = anyUnchecked;
          }
          refreshMarks();
          refreshCount();
          return;
        }
        if (cb.disabled) return;
        cb.checked = !cb.checked;
        toggle(!e.altKey);
      };
      line.append(foldEl, cb, ico, label, tag);
      tree.appendChild(line);
    });
    applyFilter();
    refreshCount();
  }

  // 按修改时间批量勾选，做增量备份用。这是个动作，不是过滤器 —— 勾完就随你改。
  function selectRecent(days) {
    if (!days) return;
    const cutoff = Date.now() / 1000 - days * 86400;
    const boxes = checkboxes();
    let hit = 0;
    rows.forEach((row, i) => {
      boxes[i].checked = !boxes[i].disabled && editTime(row.node) >= cutoff;
      if (boxes[i].checked) hit++;
    });
    refreshMarks();
    refreshCount();
    log(t('selectedRecent', days, hit));
    // 这是个动作，不是过滤器：动作完成后控件弹回菜单位，
    // 停留在「7 天内」会让人以为还能切回去，而且同值再也触发不了。
    $('fbe-since').value = '0';
  }

  // ── 设置持久化 ──
  // fbe-src 不存：它该跟着当前页面走，存下来反而会在换页后是错的。
  // fbe-since 不存：那是个一次性动作，不是状态。
  const SETTINGS_KEY = 'fbe-settings';
  const SETTING_IDS = [
    'fbe-lang', 'fbe-fmt', 'fbe-img', 'fbe-comment', 'fbe-num', 'fbe-parent', 'fbe-token', 'fbe-dirs',
  ];

  // 语言得在建面板之前就知道 —— 面板的文案是建的时候一次性写死的。
  function readSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
  }

  function loadSettings() {
    const saved = readSettings();
    for (const id of SETTING_IDS) {
      if (!(id in saved)) continue;
      const el = $(id);
      if (el.type === 'checkbox') el.checked = !!saved[id];
      else { el.value = saved[id]; if (!el.value) el.value = 'auto'; } // 存的是已经删掉的选项时兜底
    }
  }

  function saveSettings() {
    const out = readSettings(); // 先读回来：里面还有不是控件的键（按钮位置），别覆盖没了
    for (const id of SETTING_IDS) {
      const el = $(id);
      if (!el) continue;
      out[id] = el.type === 'checkbox' ? el.checked : el.value;
    }
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(out)); } catch (e) { /* 无痕模式等，忽略 */ }
  }

  async function scanWiki(onFolder, onSkip) {
    const token = wikiTokenFromPath(location.pathname);
    // scan() 已把不匹配当前页面的来源自动切走，所以走到这里必然在 /wiki/ 下；
    // 取不到 token 的只剩一种：知识库首页/功能页。
    if (!token) throw new Error(t('errWikiNotDoc'));

    const { spaceId, rootToken, rootNode } = await findSpaceRoot(token, getNode);
    const walk = async (node) => {
      const item = {
        node: {
          ...node,
          url_token: node.wiki_token,
          source_url: sourceUrlForNode(location.origin, node, 'wiki'),
        },
        children: [],
      };
      if (node.has_child) {
        onFolder(node);
        let kids;
        try {
          kids = await getChildren(spaceId, node.wiki_token);
        } catch (e) { onSkip(node, e); return item; }
        for (const child of kids) item.children.push(await walk(child));
      }
      return item;
    };
    const tops = rootNode ? [rootNode] : await getChildren(spaceId, rootToken);
    const items = [];
    for (const node of tops) items.push(await walk(node));
    return items;
  }

  // 云空间往下一层永远是同一个接口，所以两个云空间来源共用这个递归。
  // onSkip：某个子文件夹列不开时回调。共享文件夹里各子目录权限可能不一致，
  // 一个打不开就把整棵树清零不对 —— 导出队列对单篇失败也是跳过继续，扫描同理。
  // 起点（顶层）列不开不在这儿兜底：那说明整个来源就不可用，该直接报错。
  function driveWalker(onFolder, onSkip) {
    const walk = async (node) => {
      const item = { node, children: [] };
      if (node.has_child) {
        onFolder(node);
        let kids;
        try {
          kids = await driveList('children/list/', `&token=${node.wiki_token}`);
        } catch (e) { onSkip(node, e); return item; }
        for (const child of kids) item.children.push(await walk(asNode(child, location.origin)));
      }
      return item;
    };
    return walk;
  }

  async function scanDrive(onFolder, onSkip) {
    const walk = driveWalker(onFolder, onSkip);
    // 根目录的文件夹和文档分两个接口，合起来才是完整的一层
    const roots = [
      ...await driveList('my_space/folder/'),
      ...await driveList('my_space/obj/'),
    ];
    const items = [];
    for (const n of roots) items.push(await walk(asNode(n, location.origin)));
    return items;
  }

  // 我正在看的这个文件夹。跟知识库那个来源对称 —— 都从你当前所在的位置往下扫。
  // my_space 那个来源只看你自己空间的根，别人分享给你的文件夹（哪怕你是管理员）
  // 压根不在里面，所以没有这个来源就没法导出共享文件夹。
  // 顶层直接用这个文件夹的子项：文件夹本身是导出的起点，不是要导的文档。
  async function scanFolder(onFolder, onSkip) {
    // 能走到这里说明 sourceForPath 已认出 /drive/folder/<token>（scan 的来源兜底在前），
    // token 必然存在，不再自备一条永远响不了的报错。
    const token = driveFolderTokenFromPath(location.pathname);
    const walk = driveWalker(onFolder, onSkip);
    const items = [];
    for (const n of await driveList('children/list/', `&token=${token}`)) {
      items.push(await walk(asNode(n, location.origin)));
    }
    return items;
  }

  async function scan() {
    if (scanning || running) return;
    scanning = true;
    listedEmpty = false;
    collapsedRows = new Set();
    selectedOnly = false;
    // 旧树的勾选马上就会被新列表替换；先清掉，扫描期间的「全选」才不会停在
    // 上一轮的已勾状态（计数这时已经为空，看起来像新列表全被选中了）。
    checkboxes().forEach((c) => { c.checked = false; c.indeterminate = false; });
    refreshCount(); // 立刻锁住导出/来源/TXT/勾选控件，不等第一次网络回包
    // 新列表是一次新的会话：上一轮导出的进度条、重试按钮和失败队列都指向旧树。
    // 日志马上要被清空，若把这些留着，用户会看到「7 / 7」和新列表并列，
    // 或者一个再也找不到失败原因的重试按钮。
    $('fbe-progress').hidden = true;
    $('fbe-progress').classList.remove('is-running');
    $('fbe-progress-text').textContent = '';
    $('fbe-progress-fill').style.width = '0%';
    $('fbe-retry').hidden = true;
    failed = [];
    lastProgress = { done: 0, total: 0 };
    setFabState('idle');
    $('fbe-log').textContent = '';
    $('fbe-log-details').open = false;
    $('fbe-log-latest').textContent = '';
    $('fbe-log-latest').title = '';
    logHasLines = false;
    $('fbe-log-wrap').hidden = true;
    $('fbe-log-wrap').classList.remove('fbe-log-tools-on');
    showEmpty(t('listing'), true, 'busy');
    try {
      let expanded = 0;
      // 进度句说的是「干了多久」（展开次数），不是「数出来几个目录」——
      // 一棵全是带子文档的普通文档的树（知识库常态）目录数恒为 0，报 0 看着像卡住。
      const onFolder = () => {
        expanded++;
        if (expanded % 10 === 0) showEmpty(t('listExpanded', expanded), true, 'busy');
      };
      // 子文件夹打不开只跳过它那棵子树，名字记下来列完报给用户 —— 备份工具最怕
      // 静默缺一块，也不能因为一块没权限就整块都不给。
      const skips = [];
      const onSkip = (node, e) => skips.push(`${node.title}: ${e.message}`);
      const srcSel = $('fbe-src');
      let src = srcSel.value;
      // 面板开着时站内跳转不会重算下拉，点「列出文档」时再兜一次：选的是 wiki/folder
      // 而当前页面根本不匹配，这两种是必错（drive 任何页面都能用，不拦），就切到当前
      // 页面对应的来源。下拉同步过去，日志说一声 —— 让人看到跑的就是显示的那个。
      const matched = sourceForPath(location.pathname);
      if (src !== 'urls'
        && ((src === 'wiki' && matched !== 'wiki') || (src === 'folder' && matched !== 'folder'))) {
        src = matched;
        srcSel.value = matched;
        updateSourceControls();
        const name = matched === 'wiki' ? t('srcWiki') : matched === 'folder' ? t('srcFolder') : t('srcDrive');
        $('fbe-log-details').open = true;
        log(t('srcAutoSwitched', name));
      }
      const scanPath = location.pathname;
      let items;
      if (src === 'urls') {
        if (!selectedUrlFile) throw new Error(t('errNoUrlFile'));
        items = await scanUrls(selectedUrlFile, (done, total) => {
          showEmpty(t('urlChecking', done, total), true, 'busy');
        });
      } else {
        const scanner = src === 'drive' ? scanDrive : (src === 'folder' ? scanFolder : scanWiki);
        items = await scanner(onFolder, onSkip);
      }
      rows = flatten(items);
      listedFor = src === 'urls' ? 'urls' : scanPath;
      listedUrlFile = src === 'urls' ? selectedUrlFile : null;
      listedSource = src;
      listedEmpty = rows.length === 0;
      renderTree();
      // 列完了但一个都没有：空态不能再邀请「点列出文档」，那正是用户刚做的事
      if (!rows.length) showEmpty(t('emptyNoDocs'), false, 'empty');
      // 「全选」只会选中可导出的行；日志说清总数里有多少真的能导，
      // 否则 500 条全选后只勾上 480 条，用户会以为漏了 20 条。
      const exportableCount = rows.filter((row) => !!pickFormat(row.node.obj_type, 'auto')).length;
      if (src === 'urls') log(t('urlListDone', rows.length));
      else if (rows.length > exportableCount) log(t('listDoneExportable', rows.length, exportableCount));
      else log(t('listDonePlain', rows.length));
      if (skips.length) {
        $('fbe-log-details').open = true;
        log(t('listSkipped', skips.length, skips.slice(0, 5).join('; ')));
      }
    } catch (e) {
      rows = [];
      renderTree();
      // 原因写进日志（内层消息本身就说清了发生什么，外面别再套一层「没能……」），
      // 空白区换成「接下来能试什么」—— 失败之后那块地方不该还在念通用的开场白。
      $('fbe-log-details').open = true;
      log(t('listFailed', e.message));
      showEmpty(t('emptyFailed'), false, 'error');
    } finally {
      scanning = false;
      refreshCount(); // 扫描期间被锁住的控件在这里统一放开
    }
  }

  function finishRun(items, startedAt) {
    running = false;
    syncTaskLock();
    $('fbe-progress').classList.remove('is-running');
    if (stopped) {
      // 停止 ≠ 完成：进度停在最后一次真实读数。
      // 无条件填满会把「1/7 时按的停止」画成「7/7 圆满收工」，和日志里的文件数直接打架。
      $('fbe-progress-text').textContent = `${lastProgress.done} / ${lastProgress.total} · ${t('stoppedTag')}`;
    } else {
      setProgress(items.length, items.length, Date.now() - startedAt);
    }
    $('fbe-stop').hidden = true;
    $('fbe-start').hidden = false;
    $('fbe-scan').disabled = false;
    $('fbe-retry').hidden = failed.length === 0;
    $('fbe-retry').textContent = t('btnRetry', failed.length); // 说清楚要重试几篇
    refreshCount();
  }

  async function run(items, startedAt = Date.now()) {
    running = true;
    syncTaskLock();
    stopped = false;
    failed = [];
    if ($('fbe-more')) $('fbe-more').open = false;
    // 运行中主行只留一个能按的：不可点的幽灵主键不该占住屏幕最重的位置
    $('fbe-start').hidden = true;
    $('fbe-stop').hidden = false;
    $('fbe-stop').disabled = false;
    $('fbe-retry').hidden = true;
    $('fbe-scan').disabled = true;
    $('fbe-progress').classList.add('is-running');
    $('fbe-log-details').open = true;
    refreshCount();

    const want = $('fbe-fmt').value;
    // 图片本地化跟格式选择解耦：只要这一篇最终产出的是 md 就抓图，
    // 所以「自动」模式下文档给 md 时也照样带图。docx/pdf/xlsx 是二进制、
    // 图片已内嵌在文件里，没有外链可转，这个开关对它们无意义。
    const withImages = $('fbe-img').checked;
    const nameOpts = {
      number: $('fbe-num').checked,
      parent: $('fbe-parent').checked,
      token: $('fbe-token').checked,
    };
    const keepTree = $('fbe-dirs').checked;
    const needComment = $('fbe-comment').checked;
    const used = new Set();
    const usedImgDirs = new Set();
    const seq = new Map();
    const files = [];   // {path, blob, crc, size}
    const done = new Set();

    for (let i = 0; i < items.length; i++) {
      if (stopped) { log(t('stopped')); break; }
      const { node, path } = items[i];
      setProgress(i, items.length, Date.now() - startedAt);
      try {
        const fmt = pickFormat(node.obj_type, want);
        if (!fmt) {
          log(appendSourceUrl(t('skipUnsupported', node.title, typeName(node.obj_type)), node.source_url));
          continue;
        }

        const result = await exportOne(node, fmt, needComment);
        const dirPrefix = buildDirPrefix(path, keepTree);
        const index = nextSeq(seq, dirPrefix);
        let responseFileName = '';
        if (result.ext === null && (!node.title || node.title === node.obj_token)) {
          try {
            responseFileName = await requestAttachmentFilename(
              node.obj_token,
              String(++fileNameRequestSeq),
              runtimeMessage,
              (request) => activeRequests.track(request),
            );
          } catch (error) {
            if (stopped) throw cancelledError();
            log(appendSourceUrl(t('fileNameFallback', error.message), node.source_url));
          }
        }
        // 最终产物和附件共用这个入口。只重试网络错误、408、429 与 5xx；
        // 权限、链接不存在等确定性 4xx 立即失败，避免无意义等待。
        const blob = await retryAsync(
          () => fetchBlob(result.url, true, 120000),
          2,
          interruptibleWait,
          1000,
          (error) => error.retryable === true,
        );
        const title = titleFromDownload(node.title, result.fileName, responseFileName, result.ext);
        const stem = buildStem(index, path[path.length - 1], title, nameOpts);
        const plainName = withExt(stem, result.ext);
        const tokenName = addTokenToFilename(plainName, node.url_token, nameOpts.token);
        const name = uniqueName(dirPrefix + tokenName, used);

        if (withImages && result.ext === 'md') {
          // 图片目录按 token 隔离；uniqueDir 只在退回标题命名时兜底去重。
          const imgDir = uniqueDir(imageDirName(node, stem), usedImgDirs);
          const localized = await localizeImages(await blob.text(), imgDir, dirPrefix);
          files.push(await toEntry(name, new Blob([localized.md], { type: 'text/markdown' })));
          files.push(...localized.entries);
          log(localized.entries.length ? t('okWithImages', name, localized.entries.length) : t('okPlain', name));
        } else {
          files.push(await toEntry(name, blob));
          log(t('okPlain', name));
        }
        done.add(items[i]);
      } catch (e) {
        if (e && e.cancelled && stopped) { log(t('stopped')); break; }
        failed.push(items[i]);
        log(appendSourceUrl(t('itemFailed', node.title, e.message), node.source_url));
      }
      try {
        await interruptibleWait(1500); // 导出是服务端排队任务，别并发压它
      } catch (e) {
        if (e && e.cancelled && stopped) { log(t('stopped')); break; }
        throw e;
      }
    }

    // 停止后把已完成的条目取消勾选：树里的勾选是「下一次会导出什么」，
    // 不取消的话再点开始会把刚导过的一批原样重做，用户还以为是在续传。
    if (stopped && done.size) {
      const boxes = checkboxes();
      rows.forEach((row, i) => {
        if (done.has(row) && boxes[i]) boxes[i].checked = false;
      });
      refreshMarks();
    }

    if (files.length === 1) {
      // 只有一个文件就不打包了。但 a.download 里的 '/' 会被浏览器清洗掉，
      // 带目录前缀的话文件名会变成一坨，所以这里只取最后一段。
      triggerBlobDownload(files[0].blob, files[0].path.split('/').pop());
      if (stopped) log(t('doneSinglePartial'));
      else log(t('doneSingle'));
    } else if (files.length > 1) {
      const stamp = localDateStamp();
      const zip = new Blob(zipParts(files), { type: 'application/zip' });
      triggerBlobDownload(zip, `${t('zipBaseName')}-${stamp}.zip`);
      // 停止时只说「已打包」，不要用「导出完成」冒充 7 篇都跑完了
      if (stopped) log(t('doneZipPartial', files.length, formatSize(zip.size)));
      else log(t('doneZip', files.length, formatSize(zip.size)));
    } else {
      log(t('doneNothing'));
    }
    if (failed.length) log(t('summaryFailed', failed.length));
    return files.length;
  }

  async function runSafely(items) {
    if (running || scanning || !items.length) return;
    if (sourceChanged()) {
      refreshCount();
      return;
    }
    const startedAt = Date.now();
    try {
      const fileCount = await withCleanup(
        () => run(items, startedAt),
        () => finishRun(items, startedAt),
      );
      if (stopped) setFabState('stopped');
      else setFabState(failed.length || !fileCount ? 'failed' : 'success');
    } catch (e) {
      setFabState('failed');
      const detail = e && e.code === 'zip_limit' ? t('errZipLimit') : ((e && e.message) || String(e));
      log(t('batchFailed', detail));
    }
  }

  // CSS 将默认按钮放在飞书右下角控件的上方。
  // 自定义位置沿用距右、下边缘的存储格式。
  const FAB_POS_KEY = 'fbe-fab-pos';
  const FAB_COMPACT_KEY = 'fbe-fab-compact';
  let fabState = 'idle';
  let fabTimer;

  function setFabState(state) {
    fabState = state;
    clearTimeout(fabTimer);
    if (state === 'success') fabTimer = setTimeout(() => setFabState('idle'), 4000);
    renderFab();
  }

  function renderFab() {
    const fab = $('fbe-fab');
    fab.dataset.state = fabState;
    let label = t('fab');
    if (fabState === 'running') {
      const percent = Math.floor(100 * lastProgress.done / lastProgress.total);
      fab.style.setProperty('--fbe-progress', percent + '%');
      label = percent + '%';
    } else if (fabState === 'failed') {
      label = failed.length ? t('fabFailed', failed.length) : t('fabError');
    } else if (fabState === 'success') label = t('fabDone');
    else if (fabState === 'stopped') label = t('stoppedTag');
    fab.querySelector('.fbe-fab-label').textContent = label;
    fab.setAttribute('aria-label', fabState === 'idle' ? label : t('fab') + ' · ' + label);
  }

  function placeFab(fab, right, bottom) {
    const { clientWidth, clientHeight } = document.documentElement;
    const w = fab.offsetWidth || 38;
    const h = fab.offsetHeight || 38;
    fab.style.setProperty('--fbe-right', `${Math.max(4, Math.min(right, clientWidth - w - 4))}px`);
    fab.style.bottom = `${Math.max(4, Math.min(bottom, clientHeight - h - 4))}px`;
  }

  function makeFabDraggable(fab, onClick) {
    const pos = () => ({
      right: document.documentElement.clientWidth - fab.offsetLeft - fab.offsetWidth,
      bottom: document.documentElement.clientHeight - fab.offsetTop - fab.offsetHeight,
    });
    let drag = null;
    function savePosition() {
      const saved = readSettings();
      saved[FAB_POS_KEY] = pos();
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved)); } catch {}
    }

    fab.addEventListener('keydown', (e) => {
      if (drag || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const delta = { ArrowLeft: [12, 0], ArrowRight: [-12, 0], ArrowUp: [0, 12], ArrowDown: [0, -12] }[e.key];
      if (!delta) return;
      e.preventDefault();
      e.stopPropagation();
      const { right, bottom } = pos();
      placeFab(fab, right + delta[0], bottom + delta[1]);
      savePosition();
    });

    fab.addEventListener('pointerdown', (e) => {
      if (drag || e.button !== 0 || !e.isPrimary) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ...pos(), moved: false };
      try { fab.setPointerCapture(e.pointerId); } catch {}
    });
    fab.addEventListener('pointermove', (e) => {
      if (drag?.id !== e.pointerId) return;
      const dx = drag.x - e.clientX;
      const dy = drag.y - e.clientY;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return; // 4px 以内还算点击，手抖不该变成拖拽
      drag.moved = true;
      fab.classList.add('fbe-dragging');
      placeFab(fab, drag.right + dx, drag.bottom + dy);
    });
    const finishDrag = (e, isCancel) => {
      if (drag?.id !== e.pointerId) return;
      const { moved, right, bottom } = drag;
      drag = null;
      fab.classList.remove('fbe-dragging');
      if (isCancel && moved) placeFab(fab, right, bottom);
      else if (!isCancel && moved) savePosition();
      else if (!isCancel && e.button === 0) onClick();
    };
    fab.addEventListener('pointerup', (e) => finishDrag(e, false));
    fab.addEventListener('pointercancel', (e) => finishDrag(e, true));
    fab.addEventListener('lostpointercapture', (e) => finishDrag(e, true));
    // 指针点击在 pointerup 里已经处理；键盘（Enter/Space）和辅助技术触发的是
    // detail=0 的 click，没有这条，Tab 到浮标后按回车什么也不会发生。
    fab.addEventListener('click', (e) => {
      if (e.detail === 0) onClick();
    });
  }

  // 窗口变小后，存下来的位置可能已经在屏幕外了（全局注册一次，避免面板重建反复泄漏）
  window.addEventListener('resize', () => {
    const fab = $('fbe-fab');
    const right = fab?.style.getPropertyValue('--fbe-right');
    if (right) placeFab(fab, parseFloat(right), parseFloat(fab.style.bottom));
  });

  function updateSourceControls() {
    const urlMode = $('fbe-src').value === 'urls';
    $('fbe-url-row').hidden = !urlMode;
    $('fbe-url-row').classList.toggle('has-file', !!selectedUrlFile);
    $('fbe-url-name').textContent = selectedUrlFile ? selectedUrlFile.name : t('urlNoFile');
    // 还没列出东西时，开场白跟着来源改：URL 模式的下一步是选文件。
    // 但列出过程中来源自动切换也会走到这里，不能把「正在列出…」擦掉换成开场白。
    if (!rows.length && !scanning) showEmpty(emptyInviteText(), false, listedEmpty ? 'empty' : 'invite');
    if ($('fbe-tree').childElementCount && !scanning) refreshCount();
  }

  window.navigation?.addEventListener('currententrychange', () => {
    const panel = $('fbe-panel');
    if (panel && !panel.hidden && rows.length && !scanning && !running) refreshCount();
  });

  function openPanel() {
    const fab = $('fbe-fab');
    const panel = $('fbe-panel');
    if (!fab || !panel) return;
    fab.hidden = true;
    if (!fab.classList.contains('fbe-compact')) {
      fab.classList.add('fbe-compact');
      const saved = readSettings();
      saved[FAB_COMPACT_KEY] = true;
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved)); } catch {}
    }
    panel.hidden = false;
    // 站内跳转不重载脚本，打开时重算一次，来源才真的「跟着页面走」。
    // 但如果当前页面上已经列出了一批文档，下拉必须改成那批文档的真实来源：
    // 在知识库页列「我的云空间」、收起再打开时，不能显示成「当前知识库」；
    // 切到 URL 模式但还没列出时收起再打开，也不能让下拉说 URL、树里是旧来源。
    const currentSrc = $('fbe-src').value;
    const pathSrc = sourceForPath(location.pathname);
    // 页面本身值不值得自动重列：知识库文档页/文件夹页明确，首页和云空间首页不明确。
    const pageConcrete = pathSrc === 'folder'
      || (pathSrc === 'wiki' && !!wikiTokenFromPath(location.pathname));
    // URL 列表的 listedFor 是 'urls'（不跟页面路径）；它同样应该锁住真实来源。
    const hasListed = (rows.length || listedEmpty) && listedSource
      && (listedFor === 'urls' || listedFor === location.pathname);
    let src;
    if (running || scanning) {
      src = currentSrc;
    } else if (hasListed) {
      src = listedSource;
    } else if (rows.length && listedSource && (currentSrc === 'urls' || !pageConcrete)) {
      // 列表来自别的页面，而当前页面不会（或因 URL 模式不会）自动重列：
      // 保留下拉跟可见树一致，别让「我的云空间」下挂着知识库的树。
      src = listedSource;
    } else {
      src = currentSrc === 'urls' ? 'urls' : pathSrc;
    }
    $('fbe-src').value = src;
    updateSourceControls();
    // 只有当前页面本身是知识库文档/文件夹、且下拉确实指向本页来源时才自动重列；
    // 否则树来自别的页面时会被误扫成当前页的文件夹/知识库。
    const concrete = pageConcrete && src === pathSrc;
    if (concrete && !running && !scanning && listedFor !== location.pathname) scan();
    panel.focus({ preventScroll: true });
  }

  function closePanel() {
    const fab = $('fbe-fab');
    const panel = $('fbe-panel');
    if (!fab || !panel) return;
    panel.hidden = true;
    fab.hidden = false;
    fab.focus({ preventScroll: true });
  }

  function togglePanel() {
    const panel = $('fbe-panel');
    if (!panel) return;
    if (panel.hidden) openPanel();
    else closePanel();
  }

  // 工具栏图标是第二个入口，走 background 转发过来的消息（全局注册一次）
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'fbe-toggle') togglePanel();
    });
  }

  function buildPanel() {
    const fab = document.createElement('button');
    fab.id = 'fbe-fab';
    fab.innerHTML = `${BRAND_SVG}<span class="fbe-fab-label"></span>`;
    fab.title = t('fabTip');
    fab.setAttribute('aria-controls', 'fbe-panel');
    fab.setAttribute('aria-description', fab.title);

    const panel = document.createElement('div');
    panel.id = 'fbe-panel';
    panel.hidden = true;
    // 焦点要能落进面板本身：容器 tabIndex=-1 不可 Tab 到达，但可被 JS 聚焦
    panel.tabIndex = -1;
    panel.innerHTML = `
      <header>
        <span class="fbe-brand">${BRAND_SVG}<span>${t('panelTitle')}</span></span>
        <span class="fbe-head-right">
          <select id="fbe-lang" title="${t('langTip')}" aria-label="${t('langLabel')}">
            <option value="auto">${t('langAuto')}</option>
            <option value="zh_CN">中文</option>
            <option value="en">English</option>
          </select>
          <a id="fbe-repo" href="${REPO}" target="_blank" rel="noopener noreferrer"
             title="${t('repoTip')}" aria-label="${t('repoTip')}">
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
          </a>
          <button type="button" id="fbe-close" title="${t('collapse')}"
                  aria-label="${t('collapse')}">×</button>
        </span>
      </header>
      <div id="fbe-body">
        <div id="fbe-main-view">
          <div class="fbe-source-bar">
            <select id="fbe-src" title="${t('srcTip')}" aria-label="${t('srcTip')}">
              <option value="wiki">${t('srcWiki')}</option>
              <option value="folder">${t('srcFolder')}</option>
              <option value="drive">${t('srcDrive')}</option>
              <option value="urls">${t('srcUrls')}</option>
            </select>
            <button id="fbe-scan" class="fbe-btn">${ICO_REFRESH}<span id="fbe-scan-label">${t('listDocs')}</span></button>
          </div>
          <div id="fbe-url-row" class="fbe-url-drop" hidden>
            <input type="file" id="fbe-url-file" accept=".txt,text/plain" hidden>
            <button type="button" id="fbe-url-choose" class="fbe-btn">${ICO_UPLOAD}<span>${t('urlChooseFile')}</span></button>
            <span class="fbe-url-meta">
              <span id="fbe-url-name" class="fbe-file-name"></span>
              <span class="fbe-url-hint">${t('urlDropHint')}</span>
            </span>
          </div>
          <p id="fbe-source-notice" role="status" hidden>${t('sourceChanged')}</p>
          <div class="fbe-tree-card">
            <div class="fbe-tree-head">
              <div class="fbe-search-wrap">
                <span class="fbe-search-ico">${ICO_SEARCH}</span>
                <input type="search" id="fbe-q" placeholder="${t('filterPlaceholder')}" aria-label="${t('filterPlaceholder')}">
                <button type="button" id="fbe-q-clear" class="fbe-q-clear" title="${t('clearFilter')}" aria-label="${t('clearFilter')}" hidden>${ICO_CLEAR}</button>
              </div>
              <div class="fbe-tally-bar">
                <label class="fbe-check"><input type="checkbox" id="fbe-all"><span id="fbe-all-label">${t('selectAll')}</span></label>
                <select id="fbe-since" title="${t('recentTip')}" aria-label="${t('recentHead')}">
                  <option value="0">${t('recentHead')}</option>
                  <option value="7">${t('recentDays', 7)}</option>
                  <option value="30">${t('recentDays', 30)}</option>
                  <option value="90">${t('recentDays', 90)}</option>
                </select>
                <button type="button" id="fbe-count" aria-pressed="false" aria-controls="fbe-tree"></button>
              </div>
              <div id="fbe-hidden-count" role="status" hidden></div>
            </div>
            <fieldset id="fbe-selection"><div id="fbe-tree"></div></fieldset>
            <p id="fbe-empty" data-state="invite">${t('emptyInvite')}</p>
          </div>
        </div>

        <details id="fbe-more">
          <summary class="fbe-sr-summary">${t('moreSettings')}</summary>
          <div class="fbe-settings-head">
            <button type="button" id="fbe-settings-back" class="fbe-btn fbe-btn--ghost">${ICO_BACK}<span>${t('backToList')}</span></button>
            <span class="fbe-settings-title">${t('settingsTitle')}</span>
          </div>
          <div class="fbe-preview-card">
            <div class="fbe-preview-label">${t('previewLabel')}</div>
            <div id="fbe-preview"></div>
          </div>
          <div class="fbe-opt-group">
            <div class="fbe-opt-group-title">${t('settingsGroupContent')}</div>
            <label class="fbe-opt" id="fbe-opt-img"><input type="checkbox" id="fbe-img" checked>
              <span>${t('optImages')}<em>${t('optImagesTip')}</em><em class="fbe-opt-note" id="fbe-img-note" hidden>${t('optImagesInactive')}</em></span></label>
            <label class="fbe-opt"><input type="checkbox" id="fbe-comment">
              <span>${t('optComment')}<em>${t('optCommentTip')}</em></span></label>
          </div>
          <div class="fbe-opt-group">
            <div class="fbe-opt-group-title">${t('settingsGroupNaming')}</div>
            <label class="fbe-opt"><input type="checkbox" id="fbe-dirs" checked>
              <span>${t('optDirs')}<em>${t('optDirsTip')}</em></span></label>
            <label class="fbe-opt"><input type="checkbox" id="fbe-num">
              <span>${t('optNum')}<em>${t('optNumTip')}</em></span></label>
            <label class="fbe-opt" id="fbe-opt-parent"><input type="checkbox" id="fbe-parent">
              <span>${t('optParent')}<em>${t('optParentTip')}</em><em class="fbe-opt-note" id="fbe-parent-note" hidden>${t('optParentRedundant')}</em></span></label>
            <label class="fbe-opt"><input type="checkbox" id="fbe-token" checked>
              <span>${t('optToken')}<em>${t('optTokenTip')}</em></span></label>
          </div>
          <p id="fbe-hint">${t('hintCascade')}<br>${t('hintTri')}</p>
        </details>
      </div>

      <div class="fbe-dock">
        <div class="fbe-format-bar">
          <span class="fbe-lede">${t('formatLabel')}</span>
          <select id="fbe-fmt" title="${t('fmtAutoTip')}" hidden>
            <option value="auto">${t('fmtAuto')}</option>
            <option value="md">Markdown</option>
            <option value="docx">Word</option>
            <option value="pdf">PDF</option>
          </select>
          <div class="fbe-seg" role="group" aria-label="${t('formatLabel')}">
            <button type="button" class="fbe-seg-btn" data-fmt="auto" title="${t('fmtAutoTip')}">${t('fmtAuto')}</button>
            <button type="button" class="fbe-seg-btn" data-fmt="md">MD</button>
            <button type="button" class="fbe-seg-btn" data-fmt="docx">Word</button>
            <button type="button" class="fbe-seg-btn" data-fmt="pdf">PDF</button>
          </div>
          <button type="button" id="fbe-settings-btn" class="fbe-btn fbe-btn--icon" aria-expanded="false">${ICO_GEAR}<span>${t('settingsBtn')}</span></button>
        </div>
        <button type="button" id="fbe-meta-summary" class="fbe-meta-summary"></button>

        <div class="fbe-row fbe-row--go">
          <button id="fbe-start" class="fbe-btn fbe-btn--go" disabled>${t('btnStart')}</button>
          <button id="fbe-stop" class="fbe-btn" hidden>${t('btnStop')}</button>
          <button id="fbe-retry" class="fbe-btn" hidden></button>
        </div>

        <div id="fbe-progress" hidden>
          <div class="track"><div id="fbe-progress-fill"></div></div>
          <span id="fbe-progress-text"></span>
        </div>
        <div id="fbe-log-wrap" hidden>
          <details id="fbe-log-details">
            <summary class="fbe-log-head">
              <span class="fbe-log-title">${t('logTitle')}</span>
              <span id="fbe-log-latest"></span>
            </summary>
            <pre id="fbe-log"></pre>
          </details>
          <button type="button" id="fbe-log-copy" class="fbe-log-copy"
                  title="${t('copyLog')}">${ICO_COPY}<span class="fbe-log-copy-txt">${t('copyLog')}</span></button>
        </div>
      </div>`;

    document.body.append(fab, panel);
    renderFab();

    const more = $('fbe-more');
    function openSettings(event) {
      if (!more.open) settingsOpenerId = event.currentTarget.id;
      more.open = true;
      $('fbe-settings-back').focus();
    }
    function closeSettings() {
      more.open = false;
      $(settingsOpenerId).focus();
    }

    // 浮层的标准预期。只在焦点确实在面板里时才响应，免得抢了页面自己的 Esc。
    // 设置视图打开时 Esc 先退回文档列表，不直接关面板；输入框和下拉框保留自己的 Esc 语义。
    panel.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const tag = e.target && e.target.tagName;
      const formControl = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
      if (formControl && e.target.type !== 'checkbox') return;
      e.stopPropagation();
      if (more.open) closeSettings();
      else closePanel();
    });
    const saved = readSettings();
    fab.classList.toggle('fbe-compact', !!saved[FAB_COMPACT_KEY]);
    const savedPos = saved[FAB_POS_KEY];
    if (Number.isFinite(savedPos?.right) && Number.isFinite(savedPos?.bottom)) {
      placeFab(fab, savedPos.right, savedPos.bottom);
    }
    makeFabDraggable(fab, openPanel);
    $('fbe-close').onclick = closePanel;

    $('fbe-scan').onclick = scan;
    function updateFilter() {
      applyFilter();
      syncTally();
    }
    $('fbe-q').oninput = updateFilter;
    $('fbe-count').onclick = () => {
      selectedOnly = !selectedOnly;
      updateFilter();
      $('fbe-tree').scrollTop = 0;
      if ($('fbe-count').disabled) $('fbe-q').focus();
    };
    $('fbe-q-clear').onclick = () => {
      $('fbe-q').value = '';
      updateFilter();
      $('fbe-q').focus();
    };
    $('fbe-since').onchange = (e) => selectRecent(Number(e.target.value));
    // 来源跟着当前页面走（首次打开；之后每次 open 都会按当前 URL 重算）
    $('fbe-src').value = listedFor === 'urls' ? 'urls' : sourceForPath(location.pathname);
    loadSettings();
    syncTaskLock();
    syncFormatUI();
    syncSettingsView();
    updateSourceControls();
    SETTING_IDS.forEach((id) => {
      $(id).addEventListener('change', () => {
        saveSettings();
        syncFormatUI();
      });
    });
    panel.querySelectorAll('.fbe-seg-btn').forEach((btn) => {
      btn.onclick = () => {
        const fmtSel = $('fbe-fmt');
        if (fmtSel.value === btn.dataset.fmt) return;
        fmtSel.value = btn.dataset.fmt;
        fmtSel.dispatchEvent(new Event('change', { bubbles: true }));
      };
    });
    more.addEventListener('toggle', syncSettingsView);
    $('fbe-settings-btn').onclick = (event) => {
      if (more.open) closeSettings();
      else openSettings(event);
    };
    $('fbe-meta-summary').onclick = openSettings;
    $('fbe-settings-back').onclick = closeSettings;

    $('fbe-src').onchange = updateSourceControls;
    $('fbe-url-choose').onclick = () => $('fbe-url-file').click();
    $('fbe-url-file').onchange = (e) => {
      selectedUrlFile = e.target.files[0] || null;
      updateSourceControls();
    };
    const urlRow = $('fbe-url-row');
    urlRow.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!scanning && !running) urlRow.classList.add('is-dragover');
    });
    urlRow.addEventListener('dragleave', () => { urlRow.classList.remove('is-dragover'); });
    urlRow.addEventListener('drop', (e) => {
      e.preventDefault();
      urlRow.classList.remove('is-dragover');
      if (scanning || running) return;
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) {
        $('fbe-url-file').value = '';
        selectedUrlFile = file;
        updateSourceControls();
      }
    });
    $('fbe-all').onchange = (e) => {
      // 全选只作用于「可见且可勾」的行：被筛选藏起来的行不该被顺手打包。
      // 直接赋值不走 click —— click 会触发级联，把隐藏的子行也勾上。
      const boxes = checkboxes();
      boxes.forEach((c, i) => {
        if (c.disabled || $('fbe-tree').children[i].hidden) return;
        c.checked = e.target.checked;
      });
      refreshMarks();
      refreshCount();
      if (selectedOnly) $('fbe-count').focus();
    };
    $('fbe-start').onclick = () => runSafely(checkboxes().flatMap((c, i) => (c.checked ? [rows[i]] : [])));
    $('fbe-stop').onclick = () => {
      stopped = true;
      $('fbe-stop').disabled = true;
      activeRequests.abortAll();
    };
    $('fbe-retry').onclick = () => runSafely(failed.slice());
    $('fbe-log-copy').onclick = copyCurrentLog;
    $('fbe-log-details').ontoggle = (event) => {
      if (event.currentTarget.open) {
        const el = $('fbe-log');
        el.scrollTop = el.scrollHeight;
      }
    };
    $('fbe-lang').onchange = async (e) => {
      await loadLocale(e.target.value);
      rebuildPanel();
    };
    showEmpty(rows.length ? '' : emptyInviteText(), false, listedEmpty ? 'empty' : 'invite');
    refreshCount();
  }

  // 面板的文案是建的时候一次性写进 DOM 的，所以换语言只能重建。
  // 重建会丢掉展开的树、勾选状态和日志 —— 那都是用户的活儿，不能因为换个显示语言就没了。
  function rebuildPanel() {
    const panel = $('fbe-panel');
    const wasOpen = panel && !panel.hidden;
    const wasSettingsOpen = $('fbe-more') ? $('fbe-more').open : false;
    const logText = $('fbe-log') ? $('fbe-log').textContent : '';
    const latest = $('fbe-log-latest')?.textContent || '';
    const logOpen = $('fbe-log-details')?.open || false;
    const checkedBefore = checkboxes().map((c) => c.checked);
    const query = $('fbe-q') ? $('fbe-q').value : '';
    const currentSource = $('fbe-src') ? $('fbe-src').value : sourceForPath(location.pathname);
    // 重建也要跟可见列表的真实来源走；只跟当前下拉走会保留一个未列出的 URL 模式，
    // 树里却是上一次列出的云空间/知识库内容。
    const hasListed = (rows.length || listedEmpty) && listedSource
      && (listedFor === 'urls' || listedFor === location.pathname);
    const source = hasListed ? listedSource : currentSource;
    // 换语言时新面板默认是空闲态：运行中的「停止」、进度条、以及结束后的
    // 重试按钮都会消失。后台的活儿和已经跑完的结果都还在，界面不能假装没有。
    const progressBefore = !$('fbe-progress').hidden
      ? {
          text: $('fbe-progress-text').textContent,
          width: $('fbe-progress-fill').style.width,
        }
      : null;
    // 列出可能跑上几分钟（大知识库）。换语言不能把「正在列出…」换成开场白、
    // 也不能让「列出文档」重新变成可点 —— 那会看起来像没在跑，或者再起一个扫描。
    const scanBefore = scanning
      ? {
          visible: !$('fbe-empty').hidden,
          text: $('fbe-empty').textContent,
          busy: $('fbe-empty').classList.contains('busy'),
        }
      : null;

    // 上面读的是旧面板的勾选状态，下面整个面板连同 fbe-tree 都会被换掉 ——
    // 缓存里那批 checkbox 此时已经脱离文档，不作废的话后面会拿着它们去数新面板。
    invalidateBoxes();
    if (panel) panel.remove();
    if ($('fbe-fab')) $('fbe-fab').remove();
    buildPanel();

    $('fbe-log').textContent = logText;
    $('fbe-log-latest').textContent = latest;
    $('fbe-log-latest').title = latest;
    $('fbe-log-details').open = logOpen;
    logHasLines = !!logText; // 内容是搬过来的，首行该不该带换行跟着它走
    $('fbe-log-wrap').hidden = !logText;
    $('fbe-log-wrap').classList.toggle('fbe-log-tools-on', LOG_TOOLS_ON_RE.test(logText));
    $('fbe-q').value = query;
    $('fbe-src').value = source;
    updateSourceControls();
    if (rows.length) {
      renderTree();
      checkboxes().forEach((c, i) => { c.checked = !!checkedBefore[i]; });
      refreshMarks();
      refreshCount();
      applyFilter();
    }
    if (progressBefore) {
      $('fbe-progress').hidden = false;
      $('fbe-progress-text').textContent = progressBefore.text;
      $('fbe-progress-fill').style.width = progressBefore.width;
    }
    if (running) {
      $('fbe-start').hidden = true;
      $('fbe-stop').hidden = false;
      $('fbe-scan').disabled = true;
      $('fbe-progress').classList.add('is-running');
    } else if (failed.length) {
      $('fbe-retry').hidden = false;
      $('fbe-retry').textContent = t('btnRetry', failed.length);
    }
    if (scanning) {
      showEmpty(scanBefore && scanBefore.visible ? scanBefore.text : t('listing'),
        scanBefore ? scanBefore.busy : true, 'busy');
    }
    if (wasSettingsOpen) {
      $('fbe-more').open = true;
      syncSettingsView();
    }
    if (wasOpen) {
      $('fbe-fab').hidden = true;
      $('fbe-panel').hidden = false;
      // 面板刚刚被整个换掉，焦点会掉回 body；键盘用户换完语言就找不到原来的位置了
      const lang = $('fbe-lang');
      if (lang) lang.focus();
    }
  }

  async function boot() {
    if ($('fbe-fab') || $('fbe-panel')) return;
    await loadLocale(readSettings()['fbe-lang']); // 语言得先定下来，面板才能建
    buildPanel();
  }

  boot();
})();
