// node --test test.mjs
// 直接把 content script 源码读进来求值，避免出现两份实现漂移。
// 脚本在 typeof document === 'undefined' 时会在导出纯函数后提前 return，所以 Node 里不会碰 UI。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./extension/content.js', import.meta.url), 'utf8');
const backgroundSrc = readFileSync(new URL('./extension/background.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', src)(mod);
const {
  pickFormat, sanitizeName, uniqueName, uniqueDir, imageDirName, flatten, findSpaceRoot,
  crc32, zipParts, imageExt, mdImageUrls, rewriteImageLinks, safeSlug, buildStem,
  descendantEnd, buildDescendantEnds, buildDirPrefix, nextSeq, etaSeconds, isFolder, asNode, editTime,
  withExt, formatSize, localDateStamp, readCookie, wikiTokenFromPath, driveFolderTokenFromPath, sourceForPath,
  sourceUrlForNode,
  parseDocumentUrl, parseUrlText, buildDirectNode, resolveUrlItem,
  addTokenToFilename,
  normalizeExportResult, titleFromExportResult, titleFromDownload,
  requestAttachmentFilename, copyLogText, appendSourceUrl, retryAsync,
  isRetryableDownloadStatus, collectDrivePages, withCleanup, createRequestTracker,
  createInterruptibleWait, pollBeforeDeadline, filenameFromContentDisposition,
} = mod.exports;

function loadBackground(fetchImpl) {
  let onMessage;
  const chromeMock = {
    action: { onClicked: { addListener() {} } },
    tabs: { sendMessage: async () => {} },
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener(listener) { onMessage = listener; } },
    },
  };
  new Function('chrome', 'fetch', backgroundSrc)(chromeMock, fetchImpl);
  return onMessage;
}

function callBackground(listener, message, sender) {
  let keepOpen;
  const response = new Promise((resolve) => {
    keepOpen = listener(message, sender, resolve);
  });
  return { keepOpen, response };
}

test('background: 从飞书 file token 发起固定下载路径的 HEAD 并返回响应头', async () => {
  const calls = [];
  const header = 'attachment; filename*=UTF-8\'\'%E6%B5%8B%E8%AF%95.docx';
  const listener = loadBackground(async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-disposition' ? header : null) },
    };
  });

  const pending = callBackground(
    listener,
    { type: 'fbe-file-name', token: 'boxcnFileToken123', requestId: '1' },
    { url: 'https://acme.feishu.cn/file/boxcnFileToken123', tab: { id: 7 } },
  );

  assert.equal(pending.keepOpen, true);
  assert.deepEqual(await pending.response, { contentDisposition: header });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://acme.feishu.cn/space/api/box/stream/download/all/boxcnFileToken123',
  );
  assert.equal(calls[0].options.method, 'HEAD');
  assert.equal(calls[0].options.credentials, 'include');
});

test('background: 拒绝非法 token 和非飞书来源且不发请求', () => {
  let calls = 0;
  const listener = loadBackground(async () => { calls++; });
  const unsafe = [
    [{ type: 'fbe-file-name', token: '../secret', requestId: '1' }, { url: 'https://acme.feishu.cn/file/x', tab: { id: 7 } }],
    [{ type: 'fbe-file-name', token: 'boxcnSafeToken', requestId: '1' }, { url: 'https://evil.example/file/x', tab: { id: 7 } }],
  ];

  for (const [message, sender] of unsafe) {
    let response;
    const keepOpen = listener(message, sender, (value) => { response = value; });
    assert.notEqual(keepOpen, true);
    assert.deepEqual(response, { error: 'invalid file request' });
  }
  assert.equal(calls, 0);
});

test('background: 取消消息会中止同一标签页中的文件名 HEAD 请求', async () => {
  let signal;
  const listener = loadBackground((_url, options) => new Promise((_resolve, reject) => {
    signal = options.signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const sender = { url: 'https://acme.feishu.cn/file/boxcnFileToken123', tab: { id: 7 } };
  const pending = callBackground(
    listener,
    { type: 'fbe-file-name', token: 'boxcnFileToken123', requestId: '1' },
    sender,
  );
  await Promise.resolve();

  let cancelResponse;
  const keepOpen = listener(
    { type: 'fbe-file-name-cancel', requestId: '1' },
    sender,
    (value) => { cancelResponse = value; },
  );

  assert.notEqual(keepOpen, true);
  assert.deepEqual(cancelResponse, { cancelled: true });
  assert.equal(signal.aborted, true);
  assert.equal(typeof (await pending.response).error, 'string');
});

test('background: 读取合法语言包返回内容，非法或不存在的语言返回 null', async () => {
  const calls = [];
  const listener = loadBackground(async (url) => {
    calls.push(url);
    if (url.includes('_locales/zh_CN/messages.json')) {
      return { ok: true, json: async () => ({ extName: { message: '飞书导出' } }) };
    }
    return { ok: false, status: 404 };
  });

  const valid = callBackground(listener, { type: 'fbe-locale', lang: 'zh_CN' });
  assert.equal(valid.keepOpen, true);
  assert.deepEqual(await valid.response, { extName: { message: '飞书导出' } });
  assert.equal(calls[0], 'chrome-extension://test/_locales/zh_CN/messages.json');

  const unsafe = callBackground(listener, { type: 'fbe-locale', lang: '../manifest' });
  assert.equal(unsafe.keepOpen, true);
  assert.equal(await unsafe.response, null);
  assert.equal(calls.length, 1, '非法语言名不应发出 fetch 请求');

  const missing = callBackground(listener, { type: 'fbe-locale', lang: 'fr' });
  assert.equal(missing.keepOpen, true);
  assert.equal(await missing.response, null);
});

test('driveFolderTokenFromPath: 认出「我正在看的文件夹」', () => {
  // 别人分享给你的文件夹不在你自己空间的根下，my_space 那两个接口扫不到它，
  // 只能从当前 URL 里取 token 再走 children/list/
  assert.equal(driveFolderTokenFromPath('/drive/folder/fldcnExampleFolderToken'),
    'fldcnExampleFolderToken');
  assert.equal(driveFolderTokenFromPath('/drive/folder/fldcn123?from=space'), 'fldcn123');
  assert.equal(driveFolderTokenFromPath('/drive/home/'), null, '云空间首页不是某个文件夹');
  assert.equal(driveFolderTokenFromPath('/wiki/wikcnAbC123'), null, '知识库文档不是文件夹');
  assert.equal(driveFolderTokenFromPath(''), null);
  assert.equal(driveFolderTokenFromPath(undefined), null);
});

test('sourceForPath: 来源跟着页面走；知识库首页也算 wiki，文件夹页算 folder', () => {
  // 飞书是 pushState 单页应用，站内跳转不重载内容脚本，这个函数在每次打开面板时重算。
  // /wiki/ 宽匹配是故意的：停在知识库首页时也要选中 wiki，才轮得到 errWikiNotDoc
  // 那句「点开任意一篇文档」的提示。
  assert.equal(sourceForPath('/wiki/space/7123456789'), 'wiki', '知识库首页宽匹配到 wiki');
  assert.equal(sourceForPath('/wiki/wikcnAbC123?sheet_index=0'), 'wiki');
  assert.equal(sourceForPath('/drive/folder/fldcn123?from=space'), 'folder');
  assert.equal(sourceForPath('/drive/home/'), 'drive');
  assert.equal(sourceForPath(''), 'drive');
  assert.equal(sourceForPath(undefined), 'drive');
});

test('wikiTokenFromPath: 知识库首页不是文档页，`space` 不能当成 token', () => {
  // 打开别人的知识库时落地页往往是空间首页。原来的 /\/wiki\/([A-Za-z0-9]+)/ 会取到
  // 字符串 space 并拿它去 get_node，接口报错 —— 表现是「我有权限却一篇也列不出来」。
  assert.equal(wikiTokenFromPath('/wiki/space/7123456789'), null);
  assert.equal(wikiTokenFromPath('/wiki/settings/7123456789'), null);
  assert.equal(wikiTokenFromPath('/wiki/recent'), null);
  assert.equal(wikiTokenFromPath('/wiki/SPACE/7123'), null, '大小写不同也是保留段');
});

test('wikiTokenFromPath: 真正的文档页照样取得到', () => {
  // 飞书的 wiki token 带 wikcn 前缀，Lark 的没有 —— 两边都得认
  assert.equal(wikiTokenFromPath('/wiki/wikcnAbC123'), 'wikcnAbC123');
  assert.equal(wikiTokenFromPath('/wiki/Ddv2dVdbLosqyWxKru0cziAQnjf'), 'Ddv2dVdbLosqyWxKru0cziAQnjf');
  assert.equal(wikiTokenFromPath('/wiki/wikcnAbC123?sheet_index=0'), 'wikcnAbC123', '查询串不参与');
  assert.equal(wikiTokenFromPath('/drive/folder/fldcn123'), null, '压根不在 /wiki/ 下');
  assert.equal(wikiTokenFromPath(''), null);
  assert.equal(wikiTokenFromPath(undefined), null);
});

test('parseDocumentUrl: 解析同域云文档并保留完整 URL', () => {
  assert.deepEqual(
    parseDocumentUrl(
      'https://acme.feishu.cn/docx/DoxExample123?from=copy#heading',
      'https://acme.feishu.cn',
    ),
    {
      url: 'https://acme.feishu.cn/docx/DoxExample123?from=copy#heading',
      kind: 'docx', urlToken: 'DoxExample123', objType: 22,
    },
  );
  assert.equal(
    parseDocumentUrl(
      'https://acme.feishu.cn/wiki/WikiExample123/',
      'https://acme.feishu.cn',
    ).objType,
    null,
  );
  assert.equal(
    parseDocumentUrl('https://acme.feishu.cn/docs/LegacyDoc123', 'https://acme.feishu.cn').objType,
    2,
  );
});

test('parseDocumentUrl: 把表格、多维表格和附件 URL 映射到现有导出类型', () => {
  const origin = 'https://acme.feishu.cn';
  assert.deepEqual(parseDocumentUrl(`${origin}/sheets/SheetToken`, origin), {
    url: `${origin}/sheets/SheetToken`, kind: 'sheets', urlToken: 'SheetToken', objType: 3,
  });
  assert.deepEqual(parseDocumentUrl(`${origin}/base/BaseToken`, origin), {
    url: `${origin}/base/BaseToken`, kind: 'base', urlToken: 'BaseToken', objType: 8,
  });
  assert.deepEqual(parseDocumentUrl(`${origin}/bitable/BitableToken`, origin), {
    url: `${origin}/bitable/BitableToken`, kind: 'bitable', urlToken: 'BitableToken', objType: 8,
  });
  assert.deepEqual(parseDocumentUrl(`${origin}/file/FileToken`, origin), {
    url: `${origin}/file/FileToken`, kind: 'file', urlToken: 'FileToken', objType: 12,
  });
});

test('parseDocumentUrl: 拒绝不安全、跨域和不支持的链接', () => {
  const origin = 'https://acme.feishu.cn';
  assert.throws(() => parseDocumentUrl('javascript:alert(1)', origin), /protocol/);
  assert.throws(() => parseDocumentUrl('https://other.feishu.cn/docx/ABC', origin), /origin/);
  assert.throws(() => parseDocumentUrl(`${origin}/slides/ABC`, origin), /path/);
  assert.throws(() => parseDocumentUrl(`${origin}/drive/folder/ABC`, origin), /path/);
  assert.throws(() => parseDocumentUrl(`${origin}/docx/`, origin), /path/);
});

test('parseUrlText: 忽略空行并保留原始行号', () => {
  const parsed = parseUrlText(
    '\uFEFFhttps://acme.feishu.cn/docx/A?x=1\r\n'
      + '\r\n'
      + '  https://acme.feishu.cn/docx/B?x=1  \r\n'
      + 'not-a-url\r\n',
    'https://acme.feishu.cn',
  );
  assert.deepEqual(parsed.items.map((x) => x.lineNumber), [1, 3]);
  assert.deepEqual(parsed.items.map((x) => x.urlToken), ['A', 'B']);
  assert.deepEqual(parsed.errors.map((x) => [x.lineNumber, x.reason]), [[4, 'invalid']]);
  assert.equal(parsed.errors[0].raw, 'not-a-url');
  assert.deepEqual(parsed.duplicates, []);
});

test('parseUrlText: 按文档类型和 token 去重并保留首次出现项', () => {
  const origin = 'https://acme.feishu.cn';
  const parsed = parseUrlText([
    `${origin}/docx/A?from=copy`,
    `${origin}/docx/A#heading`,
    `${origin}/docs/A`,
    `${origin}/wiki/A?from=copy`,
    `${origin}/wiki/A#heading`,
  ].join('\n'), origin);

  assert.deepEqual(parsed.items.map((x) => [x.kind, x.urlToken, x.lineNumber]), [
    ['docx', 'A', 1],
    ['docs', 'A', 3],
    ['wiki', 'A', 4],
  ]);
  assert.equal(parsed.items[0].url, `${origin}/docx/A?from=copy`);
  assert.equal(parsed.items[2].url, `${origin}/wiki/A?from=copy`);

  // 被丢掉的行要留下行号和原文，用户才知道 TXT 里哪几条没进来
  assert.deepEqual(parsed.duplicates.map((d) => d.lineNumber), [2, 5]);
  assert.equal(parsed.duplicates[0].raw, `${origin}/docx/A#heading`);
  assert.equal(parsed.duplicates[1].raw, `${origin}/wiki/A#heading`);
});

test('buildDirectNode: 普通文档使用 URL token 且保留导出字段', () => {
  assert.deepEqual(buildDirectNode({
    url: 'https://acme.feishu.cn/docx/DoxToken', urlToken: 'DoxToken', objType: 22,
  }), {
    title: 'DoxToken', obj_token: 'DoxToken', obj_type: 22,
    wiki_token: 'DoxToken', url_token: 'DoxToken', has_child: false, edit_time: 0,
    source_url: 'https://acme.feishu.cn/docx/DoxToken',
  });
});

test('resolveUrlItem: 普通文档直接生成节点，不调用 wiki token 转换接口', async () => {
  let networkCalls = 0;
  const node = await resolveUrlItem(
    {
      kind: 'docx', url: 'https://acme.feishu.cn/docx/DoxToken',
      urlToken: 'DoxToken', objType: 22,
    },
    async () => { networkCalls++; throw new Error('不应调用'); },
  );
  assert.equal(networkCalls, 0);
  assert.deepEqual(node, {
    title: 'DoxToken', obj_token: 'DoxToken', obj_type: 22,
    wiki_token: 'DoxToken', url_token: 'DoxToken', has_child: false, edit_time: 0,
    source_url: 'https://acme.feishu.cn/docx/DoxToken',
  });
});

test('resolveUrlItem: 知识库链接仍转换 wiki token', async () => {
  const requested = [];
  const node = await resolveUrlItem(
    {
      kind: 'wiki', url: 'https://acme.feishu.cn/wiki/WikiToken', urlToken: 'WikiToken',
    },
    async (token) => {
      requested.push(token);
      return { title: '知识库文档', obj_token: 'DoxToken', obj_type: 22, has_child: true };
    },
  );
  assert.deepEqual(requested, ['WikiToken']);
  assert.deepEqual(node, {
    title: '知识库文档', obj_token: 'DoxToken', obj_type: 22,
    url_token: 'WikiToken', source_url: 'https://acme.feishu.cn/wiki/WikiToken', has_child: false,
  });
});

test('readCookie: 按 cookie 名精确匹配，不被同后缀的名字骗到', () => {
  // 线上就栽在这里：原来是 document.cookie.match(/_csrf_token=([^;]+)/)，而
  // `_csrf_token=` 是 `passport_csrf_token=` 的后缀，飞书页面上后者就在。子串匹配取到
  // 它的值，/export/create/ 一律 403 csrf token error；列文档是 GET、不带这个头，
  // 所以现象是「能列出来、一篇也导不出」。
  const real = 'a1b2c3d4';
  assert.equal(readCookie(`passport_csrf_token=WRONG; _csrf_token=${real}`, '_csrf_token'), real);
  assert.equal(readCookie(`_csrf_token=${real}; passport_csrf_token=WRONG`, '_csrf_token'), real);
  // 撞车的不止 passport 一个：维护者自己的飞书页面上就带着 swp_csrf_token，同样以
  // _csrf_token 结尾。他一直没中招，只是排序侥幸把真的那个排在了前面。
  assert.equal(readCookie(`swp_csrf_token=WRONG; _csrf_token=${real}`, '_csrf_token'), real);
  assert.equal(readCookie('swp_csrf_token=WRONG; x_csrf_token=WRONG', '_csrf_token'), '',
    '没有就返回空串，绝不能退回一个别人的值 —— 那会发出一个注定 403 的请求');
});

test('readCookie: 边界不出怪话', () => {
  assert.equal(readCookie('', '_csrf_token'), '');
  assert.equal(readCookie(undefined, '_csrf_token'), '');
  assert.equal(readCookie('_csrf_token=', '_csrf_token'), '', '空值等于没有');
  assert.equal(readCookie('=orphan', '_csrf_token'), '', '没有名字的段落跳过，不能崩');
  // 值里的 = 不能被截断（base64 的 padding）
  assert.equal(readCookie('_csrf_token=YWJjZA==', '_csrf_token'), 'YWJjZA==');
  // 分隔符后面没空格也认，前后空白要去掉
  assert.equal(readCookie('a=1;_csrf_token=v;b=2', '_csrf_token'), 'v');
  assert.equal(readCookie('a=1;   _csrf_token=v   ', '_csrf_token'), 'v');
});

test('withExt: 标题已经带着目标扩展名就不再加一遍', () => {
  assert.equal(withExt('文案套路', 'md'), '文案套路.md');
  assert.equal(withExt('笔记.md', 'md'), '笔记.md', '不能变成 笔记.md.md');
  assert.equal(withExt('README.MD', 'md'), 'README.MD', '大小写不同也算同一个扩展名');
  assert.equal(withExt('体检.docx', null), '体检.docx', '附件沿用原标题，不加扩展名');
  assert.equal(withExt('年报.docx', 'pdf'), '年报.docx.pdf', '扩展名不同就该加');
});

test('addTokenToFilename: 开关打开时把完整 token 插在扩展名前', () => {
  assert.equal(addTokenToFilename('标题.md', 'DoxToken', false), '标题.md');
  assert.equal(addTokenToFilename('标题.md', 'DoxToken', true), '标题-DoxToken.md');
  assert.equal(addTokenToFilename('报告.pdf', 'FileToken', true), '报告-FileToken.pdf');
  assert.equal(addTokenToFilename('无后缀', 'FileToken', true), '无后缀-FileToken');
  assert.equal(addTokenToFilename('README.MD', 'DoxToken', true), 'README-DoxToken.MD');
});

test('addTokenToFilename: token 已是标题时不重复，长标题让位给完整 token', () => {
  assert.equal(addTokenToFilename('DoxToken.md', 'DoxToken', true), 'DoxToken.md');
  assert.equal(addTokenToFilename('001-DoxToken.md', 'DoxToken', true), '001-DoxToken.md');
  const name = addTokenToFilename(`${'很长'.repeat(40)}.md`, 'DoxToken123456', true);
  assert.equal(name.endsWith('-DoxToken123456.md'), true);
  assert.equal(name.slice(0, -3).length, 80, '文件名主干（含 token）仍保持最多 80 字符');
});

test('normalizeExportResult: 使用导出结果中的真实文件名，缺失时允许调用方回退', () => {
  assert.deepEqual(normalizeExportResult({
    file_token: 'ExportFileToken', file_extension: 'md', file_name: '真实标题.md',
  }, 'pdf'), {
    fileToken: 'ExportFileToken', ext: 'md', fileName: '真实标题.md',
  });
  assert.deepEqual(normalizeExportResult({ file_token: 'ExportFileToken' }, 'pdf'), {
    fileToken: 'ExportFileToken', ext: 'pdf', fileName: '',
  });
  assert.equal(titleFromExportResult('列表兜底标题', '真实标题.md', 'md'), '真实标题');
  assert.equal(titleFromExportResult('列表兜底标题', '真实标题', 'md'), '真实标题');
  assert.equal(titleFromExportResult('列表兜底标题', '', 'md'), '列表兜底标题');
});

test('filenameFromContentDisposition: 优先解码 UTF-8 filename*', () => {
  const header = 'attachment; filename="%E7%A4%BA%E4%BE%8B%E9%99%84%E4%BB%B6.docx"; filename*=UTF-8\'\'%E7%A4%BA%E4%BE%8B%E9%99%84%E4%BB%B6.docx';
  assert.equal(filenameFromContentDisposition(header), '示例附件.docx');
});

test('filenameFromContentDisposition: filename* 缺失时解码 filename', () => {
  assert.equal(
    filenameFromContentDisposition('attachment; filename="%E6%B5%8B%E8%AF%95.docx"'),
    '测试.docx',
  );
});

test('filenameFromContentDisposition: filename* 损坏时退回有效的 filename', () => {
  assert.equal(
    filenameFromContentDisposition('attachment; filename="good.docx"; filename*=UTF-8\'\'bad%ZZ'),
    'good.docx',
  );
});

test('filenameFromContentDisposition: 普通 filename 中的字面百分号保持原样', () => {
  assert.equal(
    filenameFromContentDisposition('attachment; filename="100%complete.docx"'),
    '100%complete.docx',
  );
});

test('filenameFromContentDisposition: 普通 filename 中的单引号不被当成字符集前缀', () => {
  assert.equal(
    filenameFromContentDisposition('attachment; filename="O\'Reilly\'s Guide.docx"'),
    'O\'Reilly\'s Guide.docx',
  );
});

test('titleFromDownload: 附件采用响应头文件名，缺失时回退节点标题', () => {
  assert.equal(
    titleFromDownload('boxcnToken', '', '示例附件.docx', null),
    '示例附件.docx',
  );
  assert.equal(titleFromDownload('boxcnToken', '', '', null), 'boxcnToken');
});

test('requestAttachmentFilename: 只发送 token 并解析后台响应头', async () => {
  const messages = [];
  let released = 0;
  const fileName = await requestAttachmentFilename(
    'boxcnFileToken123',
    '1',
    async (message) => {
      messages.push(message);
      return {
        contentDisposition: 'attachment; filename*=UTF-8\'\'%E6%B5%8B%E8%AF%95.docx',
      };
    },
    () => () => { released++; },
  );
  assert.equal(fileName, '测试.docx');
  assert.deepEqual(messages, [{ type: 'fbe-file-name', token: 'boxcnFileToken123', requestId: '1' }]);
  assert.equal(released, 1);
});

test('requestAttachmentFilename: 后台失败时保留错误原因', async () => {
  await assert.rejects(
    requestAttachmentFilename(
      'boxcnFileToken123',
      '1',
      async () => ({ error: 'HTTP 403' }),
      () => () => {},
    ),
    /HTTP 403/,
  );
});

test('requestAttachmentFilename: 活动请求中止时通知后台并释放登记', async () => {
  const messages = [];
  let abort;
  let finishHead;
  let released = 0;
  const pending = requestAttachmentFilename(
    'boxcnFileToken123',
    '1',
    (message) => {
      messages.push(message);
      if (message.type === 'fbe-file-name-cancel') {
        finishHead({ error: 'HEAD aborted' });
        return Promise.resolve({ cancelled: true });
      }
      return new Promise((resolve) => { finishHead = resolve; });
    },
    (request) => {
      abort = request.abort;
      return () => { released++; };
    },
  );
  await Promise.resolve();

  await abort();

  await assert.rejects(pending, /HEAD aborted/);
  assert.deepEqual(messages, [
    { type: 'fbe-file-name', token: 'boxcnFileToken123', requestId: '1' },
    { type: 'fbe-file-name-cancel', requestId: '1' },
  ]);
  assert.equal(released, 1);
});

test('formatSize: 小体积不报 0.0 MB', () => {
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(4096), '4 KB');
  // 几个 md 文件本来就到不了 1 MB，报 0.0 MB 看着像什么都没导出来
  assert.equal(formatSize(300 * 1024), '300 KB');
  assert.equal(formatSize(3 * 1048576), '3.0 MB');
  assert.equal(formatSize(12.34 * 1048576), '12.3 MB');
});

test('localDateStamp: 用本地日历日期，不用 UTC 日期', () => {
  // 用本地时间构造，避免测试机时区影响；凌晨 0:30 仍应属于当天
  assert.equal(localDateStamp(new Date(2026, 9, 27, 0, 30)), '2026-10-27');
  assert.equal(localDateStamp(new Date(2026, 0, 1, 23, 59)), '2026-01-01');
});

test('copyLogText: 完整复制多行日志', async () => {
  const copied = [];
  const result = await copyLogText('第一行\n✗ 第二行失败', async (text) => copied.push(text));
  assert.equal(result, true);
  assert.deepEqual(copied, ['第一行\n✗ 第二行失败']);
});

test('appendSourceUrl: 在错误正文后追加来源链接', () => {
  assert.equal(
    appendSourceUrl('−  第 18 行已跳过：不是支持的文档链接', 'https://acme.feishu.cn/sheets/ABC'),
    '−  第 18 行已跳过：不是支持的文档链接 · https://acme.feishu.cn/sheets/ABC',
  );
  assert.equal(appendSourceUrl('✗  原有来源失败', ''), '✗  原有来源失败');
});

test('retryAsync: 前两次失败后第三次成功，只在重试前等待', async () => {
  let attempts = 0;
  const waits = [];
  const result = await retryAsync(
    async () => {
      attempts++;
      if (attempts < 3) throw new Error(`第 ${attempts} 次失败`);
      return '下载成功';
    },
    2,
    async (ms) => { waits.push(ms); },
    1000,
  );
  assert.equal(result, '下载成功');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 1000]);
});

test('retryAsync: 用完两次重试后抛出最后一次错误', async () => {
  let attempts = 0;
  const waits = [];
  await assert.rejects(
    retryAsync(
      async () => {
        attempts++;
        throw new Error(`最终错误 ${attempts}`);
      },
      2,
      async (ms) => { waits.push(ms); },
      1000,
    ),
    /最终错误 3/,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 1000]);
});

test('isRetryableDownloadStatus: 只把临时下载故障判为可重试', () => {
  for (const status of [0, 408, 429, 500, 503]) {
    assert.equal(isRetryableDownloadStatus(status), true, `HTTP ${status} 应重试`);
  }
  for (const status of [200, 400, 401, 403, 404]) {
    assert.equal(isRetryableDownloadStatus(status), false, `HTTP ${status} 不应重试`);
  }
});

test('retryAsync: 不可重试错误立即抛出', async () => {
  let attempts = 0;
  const waits = [];
  await assert.rejects(
    retryAsync(
      async () => {
        attempts++;
        const error = new Error('HTTP 403');
        error.retryable = false;
        throw error;
      },
      2,
      async (ms) => { waits.push(ms); },
      1000,
      (error) => error.retryable === true,
    ),
    /HTTP 403/,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(waits, []);
});

test('retryAsync: 错误带 retryAfterMs（Retry-After 响应头）时按服务端节奏等待', async () => {
  const waits = [];
  let attempts = 0;
  await assert.rejects(
    retryAsync(
      async () => {
        attempts++;
        const error = new Error('HTTP 429');
        error.retryable = true;
        error.retryAfterMs = 2500;
        throw error;
      },
      1,
      async (ms) => { waits.push(ms); },
      1000,
      (error) => error.retryable === true,
    ),
    /HTTP 429/,
  );
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [2500]);
});

test('retryAsync: 非法 retryAfterMs 回退到固定间隔，且服务端值封顶 30 秒', async () => {
  const waitFor = async (retryAfterMs) => {
    const waits = [];
    await assert.rejects(
      retryAsync(
        async () => {
          const error = new Error('HTTP 503');
          error.retryable = true;
          error.retryAfterMs = retryAfterMs;
          throw error;
        },
        1,
        async (ms) => { waits.push(ms); await Promise.resolve(); },
        1000,
        (error) => error.retryable === true,
      ),
      /HTTP 503/,
    );
    return waits[0];
  };
  assert.equal(await waitFor(0), 1000);
  assert.equal(await waitFor(undefined), 1000);
  assert.equal(await waitFor(120000), 30000);
});

test('retryAsync: 用户取消后不重试也不等待', async () => {
  const cancelled = new Error('cancelled');
  cancelled.cancelled = true;
  let attempts = 0;
  let waits = 0;

  await assert.rejects(
    () => retryAsync(
      async () => { attempts++; throw cancelled; },
      2,
      async () => { waits++; },
      1000,
    ),
    (error) => error === cancelled,
  );
  assert.equal(attempts, 1);
  assert.equal(waits, 0);
});

test('createRequestTracker: 只中止仍在进行的请求并清空登记', () => {
  const aborted = [];
  const tracker = createRequestTracker();
  const releaseFirst = tracker.track({ abort: () => aborted.push('first') });
  tracker.track({ abort: () => aborted.push('second') });

  releaseFirst();
  tracker.abortAll();
  tracker.abortAll();

  assert.deepEqual(aborted, ['second']);
});

test('createInterruptibleWait: 正常到期解析，且被中止时立即抛出取消错误并清理定时器', async () => {
  const tracker = createRequestTracker();
  let stopped = false;
  const cleared = [];
  const wait = createInterruptibleWait(
    tracker,
    () => stopped,
    () => { const err = new Error('cancelled'); err.cancelled = true; return err; },
    (fn) => setTimeout(fn, 10),
    (timer) => { cleared.push(timer); clearTimeout(timer); },
  );

  // 1. 正常等待完成
  await wait(10);

  // 2. 途中收到 abortAll 立即拒绝
  const pending = wait(10000);
  tracker.abortAll();
  await assert.rejects(pending, (e) => e && e.cancelled === true);
  assert.equal(cleared.length >= 1, true, '应当清理定时器');

  // 3. 已停止状态下直接拒绝
  stopped = true;
  await assert.rejects(wait(100), (e) => e && e.cancelled === true);
});

test('pollBeforeDeadline: 请求耗时计入总时限并限制最后一次请求时间', async () => {
  let now = 0;
  const requestTimeouts = [];
  const result = await pollBeforeDeadline(
    async (timeoutMs) => {
      requestTimeouts.push(timeoutMs);
      now += timeoutMs - 1000;
      return null;
    },
    async (ms) => { now += ms; },
    () => now,
    120000,
  );

  assert.equal(result, null);
  assert.deepEqual(requestTimeouts, [30000, 30000, 30000, 29000]);
  assert.equal(now, 120000);
});

test('pollBeforeDeadline: 剩余时长不足一次请求时判总超时，不发注定被掐断的请求', async () => {
  let now = 0;
  const requestTimeouts = [];
  const result = await pollBeforeDeadline(
    async (timeoutMs) => {
      requestTimeouts.push(timeoutMs);
      // 请求耗时不落在整秒上，末尾才会剩下不足 1 秒的余数
      now += 1001;
      return null;
    },
    async (ms) => { now += ms; },
    () => now,
    120000,
  );

  assert.equal(result, null);
  assert.equal(requestTimeouts.length, 59);
  for (const timeoutMs of requestTimeouts) {
    assert.ok(timeoutMs >= 1000, `不该发预算不足 1 秒的请求：${timeoutMs}`);
  }
  // 剩 941ms 时直接判总超时，而不是发一次只活 941ms 的请求再报「请求超过 1 秒没有响应」
  assert.equal(now, 119059);
});

test('withCleanup: 任务抛错时仍执行清理并保留原始错误', async () => {
  const failure = new Error('打包失败');
  let cleaned = false;

  await assert.rejects(
    () => withCleanup(async () => { throw failure; }, () => { cleaned = true; }),
    (error) => error === failure,
  );
  assert.equal(cleaned, true);
});

test('collectDrivePages: 超过 40 页仍继续读取到 has_more=false', async () => {
  const labels = [];
  const items = await collectDrivePages(async (label) => {
    labels.push(label);
    const page = labels.length;
    const token = `node-${page}`;
    return {
      has_more: page < 41,
      last_label: `cursor-${page}`,
      node_list: [token],
      entities: { nodes: { [token]: { token } } },
    };
  });

  assert.equal(items.length, 41);
  assert.equal(items[40].token, 'node-41');
  assert.equal(labels[0], '');
  assert.equal(labels[40], 'cursor-40');
});

test('collectDrivePages: has_more=true 时缺失或重复游标必须报错，不能返回部分结果', async () => {
  for (const pages of [
    [{ has_more: true, last_label: '', node_list: [], entities: { nodes: {} } }],
    [
      { has_more: true, last_label: 'same', node_list: [], entities: { nodes: {} } },
      { has_more: true, last_label: 'same', node_list: [], entities: { nodes: {} } },
    ],
  ]) {
    let index = 0;
    await assert.rejects(
      () => collectDrivePages(async () => pages[index++]),
      (error) => error && error.code === 'drive_pagination_cursor',
    );
  }
});

test('collectDrivePages: 达到分页熔断上限时明确报错', async () => {
  let page = 0;
  await assert.rejects(
    () => collectDrivePages(async () => {
      page++;
      return {
        has_more: true,
        last_label: `cursor-${page}`,
        node_list: [],
        entities: { nodes: {} },
      };
    }, 2),
    (error) => error && error.code === 'drive_pagination_limit',
  );
  assert.equal(page, 2);
});

test('asNode: 把云空间节点归一成知识库节点的形状', () => {
  // 云空间的字段叫 name/type/token，知识库叫 title/obj_type/wiki_token
  const drive = {
    name: '365 开源计划', type: 22, token: 'nodxxx',
    obj_token: 'Q9kAdvXY3oqr', edit_time: '1784289526',
  };
  assert.deepEqual(asNode(drive), {
    title: '365 开源计划', obj_token: 'Q9kAdvXY3oqr', obj_type: 22,
    wiki_token: 'nodxxx', url_token: 'Q9kAdvXY3oqr', has_child: false, edit_time: 1784289526,
  });
  // 归一之后 pickFormat 就能直接吃 —— 整条流水线不用管来源
  assert.deepEqual(pickFormat(asNode(drive).obj_type, 'md'), { api: 'docx', ext: 'md' });
});

test('sourceUrlForNode: 为知识库、云空间文档和文件夹生成可访问链接', () => {
  const origin = 'https://acme.feishu.cn';
  assert.equal(
    sourceUrlForNode(origin, { wiki_token: 'WikiToken', obj_token: 'DocToken' }, 'wiki'),
    `${origin}/wiki/WikiToken`,
  );
  assert.equal(
    sourceUrlForNode(origin, { type: 22, obj_token: 'DocxToken' }, 'drive'),
    `${origin}/docx/DocxToken`,
  );
  assert.equal(
    sourceUrlForNode(origin, { type: 12, obj_token: 'FileToken' }, 'drive'),
    `${origin}/file/FileToken`,
  );
  assert.equal(
    sourceUrlForNode(origin, { type: 0, token: 'FolderToken' }, 'drive'),
    `${origin}/drive/folder/FolderToken`,
  );
});

test('asNode: 扫描云空间时把来源链接带入导出节点', () => {
  assert.equal(
    asNode(
      { name: '附件', type: 12, token: 'NodeToken', obj_token: 'FileToken' },
      'https://acme.feishu.cn',
    ).source_url,
    'https://acme.feishu.cn/file/FileToken',
  );
});

test('asNode: obj_token 缺失时退回 token，不能留 undefined', () => {
  // JSON.stringify 会把值为 undefined 的键整个丢掉，于是 /export/create/ 收到一个
  // 没有 token 的请求体，飞书回 1002 no permission —— 看着像权限问题，其实是漏发了
  const n = asNode({ name: '共享文档', type: 22, token: 'doxcnAbC123' });
  assert.equal(n.obj_token, 'doxcnAbC123');
  assert.ok(JSON.stringify({ token: n.obj_token }).includes('doxcnAbC123'),
    'token 必须真的出现在请求体里');
  assert.equal(JSON.stringify({ token: undefined }), '{}',
    '这就是原来的行为：整个键消失，飞书那边等于没收到 token');
});

test('isFolder: 云空间里文件夹是 0（子文件夹）或 4（空间根）', () => {
  assert.equal(isFolder({ type: 0 }), true);
  assert.equal(isFolder({ type: 4 }), true);
  assert.equal(isFolder({ type: 22 }), false, 'docx 不是文件夹');
  assert.equal(isFolder({ type: 8 }), false, '多维表格不是文件夹');
  assert.equal(asNode({ type: 0, name: 'life os', token: 'fldxxx' }).has_child, true);
});

test('editTime: 两种来源的修改时间都取得到', () => {
  assert.equal(editTime({ edit_time: '1784289526' }), 1784289526, '云空间放顶层');
  assert.equal(editTime({ detail_info: { edit_time: '1642318440' } }), 1642318440, '知识库放 detail_info');
  assert.equal(editTime({}), 0);
  assert.equal(editTime(undefined), 0, '拿不到时间就当最老，不会被「N 天内」误选');
});

test('etaSeconds: 按实测均速估，边界不出怪话', () => {
  assert.equal(etaSeconds(0, 0, 10), null, '一篇都没完成时估不出来，不猜');
  assert.equal(etaSeconds(10, 5000, 10), null, '做完了就不显示');
  assert.equal(etaSeconds(2, 4000, 12), 20, '2 篇 4 秒 → 剩 10 篇 20 秒');
  assert.equal(etaSeconds(1, 3000, 101), 300);
});

// ── i18n ──
// 两份 messages.json 迟早会漂，而漂了之后英文界面只会露出一个 key，
// 不报错也不崩 —— 只有测试能抓住。
const locale = (lang) => JSON.parse(
  readFileSync(new URL(`./extension/_locales/${lang}/messages.json`, import.meta.url), 'utf8'));
const zh = locale('zh_CN');
const en = locale('en');

test('i18n: 两份 messages.json 的 key 完全一致', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
});

test('i18n: 同一个 key 两边的占位符个数要一样', () => {
  for (const key of Object.keys(zh)) {
    const count = (s) => new Set(s.match(/\$\d/g) || []).size;
    assert.equal(count(en[key].message), count(zh[key].message), `${key} 的占位符对不上`);
  }
});

test('i18n: 代码和 manifest 用到的 key 都存在，messages 里也没有没人用的', () => {
  const manifestSrc = readFileSync(new URL('./extension/manifest.json', import.meta.url), 'utf8');
  const used = new Set([
    ...[...src.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((m) => m[1]),          // t('key')
    ...[...src.matchAll(/key:\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]),        // TYPES 里的间接引用
    ...[...manifestSrc.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)].map((m) => m[1]), // manifest 里的引用
  ]);

  const declared = new Set(Object.keys(zh));
  const missing = [...used].filter((k) => !declared.has(k));
  const unused = [...declared].filter((k) => !used.has(k));
  assert.deepEqual(missing, [], '代码里用了但 messages.json 没有的 key');
  assert.deepEqual(unused, [], 'messages.json 里没人用的 key');
});

test('i18n: 商店字段不能超 Chrome 的长度上限', () => {
  // 超限是静默的 —— 装的时候才发现名字被截或者扩展加载不了
  for (const [lang, m] of [['zh_CN', zh], ['en', en]]) {
    assert.ok(m.extName.message.length <= 45, `${lang} 的扩展名超过 45 字符`);
    assert.ok(m.extDesc.message.length <= 132,
      `${lang} 的描述 ${m.extDesc.message.length} 字符，超过 132`);
  }
});

// ── 颜色对比度 ──
// 主按钮和次级文字都实测过低于 4.5:1 的地板（白字压琥珀 3.24、--dim 压纸底 2.56）。
// 这个证人钉住 token 配对：谁再把这几个色改浅，先在这里红，而不是在用户屏幕上才发现。
const cssText = readFileSync(new URL('./extension/panel.css', import.meta.url), 'utf8');
const cssToken = (name) => {
  const m = cssText.match(new RegExp(`--${name}: (#[0-9A-Fa-f]{6})`));
  assert.ok(m, `panel.css 里找不到 token --${name}`);
  return m[1];
};
const relLum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrastRatio = (a, b) => {
  const [x, y] = [relLum(a), relLum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

test('contrast: 面板正文色对不低于 WCAG AA 的 4.5:1', () => {
  const pairs = [
    ['主按钮白字 / 强调色', '#ffffff', cssToken('accent')],
    ['计数 / 白底', cssToken('accent'), cssToken('card-pure')],
    ['正文 / 纸底', cssToken('text'), cssToken('paper')],
    ['次级文字 / 纸底', cssToken('dim'), cssToken('paper')],
    ['页眉纸色字 / 墨底', cssToken('paper'), cssToken('ink')],
    ['失败行 / 纸底', cssToken('danger'), cssToken('paper')],
  ];
  for (const [name, fg, bg] of pairs) {
    const r = contrastRatio(fg, bg);
    assert.ok(r >= 4.5, `${name} 对比度只有 ${r.toFixed(2)}，低于 4.5`);
  }
});

test('i18n: 界面上不该再有写死的中文', () => {
  // 语言选择器里的语言名按惯例用该语言自己的写法，不翻译 —— 看不懂当前界面语言的人
  // 正是要靠这个找到自己的语言。
  const ALLOWED = new Set(['中文']);

  // 注释里的中文不算。块注释也要去掉，否则行内的 /* 存坏了就用默认值 */ 会误报。
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  const stray = [...new Set([...code.matchAll(/[一-鿿]+/g)].map((m) => m[0]))]
    .filter((s) => !ALLOWED.has(s));
  assert.deepEqual(stray, [], '这些中文还没进 _locales');
});

test('nextSeq: 按目录分别计数，平铺时退化成全局计数', () => {
  const c = new Map();
  // 保留目录结构：每个文件夹各自从 1 开始，不会出现 007、019 这种跳号
  assert.equal(nextSeq(c, '父/'), 1);
  assert.equal(nextSeq(c, '父/'), 2);
  assert.equal(nextSeq(c, '另一个/'), 1);
  assert.equal(nextSeq(c, '父/'), 3);

  // 平铺时 dirPrefix 恒为 ''，同一个计数器，等价于全局序号
  const flat = new Map();
  assert.deepEqual([1, 2, 3].map(() => nextSeq(flat, '')), [1, 2, 3]);
});

test('buildDirPrefix: 关掉就是空串，开了每段都过 safeSlug', () => {
  assert.equal(buildDirPrefix(['父', '子'], false), '');
  assert.equal(buildDirPrefix([], true), '', '顶层文档没有祖先');
  assert.equal(buildDirPrefix(['父', '子'], true), '父/子/');
  // 目录名会进 md 的相对路径，空格照样会弄断 ![](…)
  assert.equal(buildDirPrefix(['✒️Blog 文章发布', '文案 (旧)'], true), '✒️Blog_文章发布/文案_旧_/');
});

test('uniqueName: 带目录时只给最后一段加序号', () => {
  const used = new Set();
  assert.equal(uniqueName('父/子/标题.md', used), '父/子/标题.md');
  assert.equal(uniqueName('父/子/标题.md', used), '父/子/标题 (2).md');
  // 目录名里带点时，不能把 (2) 插进目录名里去
  const used2 = new Set();
  assert.equal(uniqueName('v1.0/标题.md', used2), 'v1.0/标题.md');
  assert.equal(uniqueName('v1.0/标题.md', used2), 'v1.0/标题 (2).md');
});

test('descendantEnd: 后代是紧随其后 depth 更大的连续一段', () => {
  //  0 根
  //  1   子1
  //  2     孙
  //  3   子2
  //  4 另一个根
  const rows = [0, 1, 2, 1, 0].map((depth) => ({ depth }));
  assert.equal(descendantEnd(rows, 0), 4, '根的后代到「另一个根」之前为止');
  assert.equal(descendantEnd(rows, 1), 3, '子1 只含孙');
  assert.equal(descendantEnd(rows, 2), 3, '叶子没有后代');
  assert.equal(descendantEnd(rows, 3), 4, '子2 是叶子');
  assert.equal(descendantEnd(rows, 4), 5, '最后一项');
});

test('buildDescendantEnds: 一次算出来的表和逐行现扫的 descendantEnd 完全一致', () => {
  // 表是 descendantEnd 的替代实现（用来把勾选/过滤里的平方级重扫降成查表），
  // 所以它必须对每一种树形都给出同样的答案 —— 拿原函数当基准逐项比。
  const shapes = [
    [],
    [0],
    [0, 0, 0],
    [0, 1, 2, 1, 0],
    [0, 1, 2, 3, 4, 3, 2, 1, 0],       // 一条深链
    [0, 1, 1, 1, 1, 1],                 // 一个根挂五个子
    [0, 1, 2, 2, 1, 2, 0, 1],           // 深度回退再前进
    [0, 1, 2, 1, 2, 3, 2, 1, 0, 0],      // 多个根 + 交错深度
    [0, 0, 1, 2, 1, 0, 1, 0],           // 同层根与子层交替
    [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 4],  // 两段深链
  ];
  for (const depths of shapes) {
    const rows = depths.map((depth) => ({ depth }));
    const ends = buildDescendantEnds(rows);
    assert.equal(ends.length, rows.length, `表的长度要跟行数一致：${depths}`);
    for (let i = 0; i < rows.length; i++) {
      assert.equal(ends[i], descendantEnd(rows, i),
        `第 ${i} 行（depth=${depths[i]}）的结束下标不一致，树形 ${JSON.stringify(depths)}`);
    }
  }
});

test('buildDescendantEnds: 深层嵌套下比逐行重扫快得多（防平方级回来）', () => {
  // 只有「祖先多、后代多」的树才看得出差别：星形（一个根 + 一堆平级子项）
  // 每个叶子扫一步就收工，两种写法都是 O(n)，谁也不比谁快。
  // 知识库里真正吃亏的是一条长链，descendantEnd 对链上每个节点都要扫到末尾。
  const n = 4000;
  const rows = [];
  for (let i = 0; i < n; i++) rows.push({ depth: i });

  const scanAll = () => {
    let acc = 0;
    for (let i = 0; i < rows.length; i++) acc += descendantEnd(rows, i);
    return acc;
  };
  const time = (fn, rounds) => {
    const t0 = process.hrtime.bigint();
    for (let k = 0; k < rounds; k++) fn();
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };

  const rounds = 3;
  const scanMs = time(scanAll, rounds);
  const tableMs = time(() => buildDescendantEnds(rows), rounds);

  // 留足余量：CI 上的机器可能更慢/更忙，卡的是量级而不是某一毫秒的抖动。
  assert.ok(tableMs * 5 < scanMs,
    `查表 ${tableMs.toFixed(2)}ms 没有显著快于重扫 ${scanMs.toFixed(2)}ms —— 平方级可能又回来了`);
});

test('buildDescendantEnds: 生成的表是每次现扫同样的答案（含空树和单行）', () => {
  assert.deepEqual([...buildDescendantEnds([])], [], '空树得到空表');
  assert.deepEqual([...buildDescendantEnds([{ depth: 0 }])], [1], '单行的结束下标是末尾');
  // 叶子自己的结束下标就是它后面第一个不比它深的位置
  const rows = [{ depth: 3 }, { depth: 1 }];
  assert.deepEqual([...buildDescendantEnds(rows)], [1, 2]);
});

test('safeSlug: 干掉会弄断 markdown 链接的字符，中文保留', () => {
  // 真实的 stem 长这样，带空格 —— 空格会让 ![](a b/1.png) 解析不出来
  assert.equal(safeSlug('001-✒️Blog 文章发布-✍️文案'), '001-✒️Blog_文章发布-✍️文案');
  assert.equal(safeSlug('带(括号)和[方括号]'), '带_括号_和_方括号_');
  assert.equal(safeSlug('井号#问号?百分号%'), '井号_问号_百分号_');
});

test('safeSlug 的产物放进 md 链接里能被解析回来', () => {
  const dir = safeSlug('001-✒️Blog 文章发布-✍️文案');
  const md = `![Image](assets/${dir}/001.png)`;
  const m = /!\[([^\]]*)\]\(([^)\s]+)\)/.exec(md);
  assert.ok(m, 'markdown 图片语法必须能整体匹配上，不能被空格截断');
  assert.equal(m[2], `assets/${dir}/001.png`);
});

test('buildStem: 序号与父目录各自可关', () => {
  const both = { number: true, parent: true };
  assert.equal(buildStem(7, '父目录', '标题', both), '007-父目录-标题');
  assert.equal(buildStem(7, '父目录', '标题', { number: false, parent: true }), '父目录-标题');
  assert.equal(buildStem(7, '父目录', '标题', { number: true, parent: false }), '007-标题');
  assert.equal(buildStem(7, '父目录', '标题', { number: false, parent: false }), '标题');
  assert.equal(buildStem(7, undefined, '顶层文档', both), '007-顶层文档', '顶层节点没有父目录');
});

const bytes = (s) => new TextEncoder().encode(s);

test('crc32: 对上标准校验值', () => {
  // CRC-32/ISO-HDLC 的公认 check value："123456789" → 0xCBF43926
  assert.equal(crc32(bytes('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('zipParts: 中央目录偏移等于本地区总长，EOCD 数目对得上', async () => {
  const entries = [];
  for (const [path, body] of [['a.md', '# 标题'], ['assets/a/001.png', 'PNGDATA']]) {
    const blob = new Blob([body]);
    const buf = new Uint8Array(await blob.arrayBuffer());
    entries.push({ path, blob, crc: crc32(buf), size: buf.length });
  }
  const all = new Uint8Array(await new Blob(zipParts(entries, new Date(2026, 7, 5))).arrayBuffer());
  const dv = new DataView(all.buffer);

  assert.equal(dv.getUint32(0, true), 0x04034b50, '开头是 local file header 签名');

  // EOCD 在最后 22 字节（我们不写 comment）
  const eocd = all.length - 22;
  assert.equal(dv.getUint32(eocd, true), 0x06054b50, '结尾是 EOCD 签名');
  assert.equal(dv.getUint16(eocd + 10, true), 2, '总条目数');

  const cdOffset = dv.getUint32(eocd + 16, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  assert.equal(dv.getUint32(cdOffset, true), 0x02014b50, 'cd offset 指向 central header');
  assert.equal(cdOffset + cdSize + 22, all.length, '三段长度拼起来正好是全长');

  // 第一条的本地头里，长度字段要跟真实内容一致，否则解压器会读错位
  const nameLen = dv.getUint16(26, true);
  assert.equal(new TextDecoder().decode(all.slice(30, 30 + nameLen)), 'a.md');
  assert.equal(dv.getUint32(22, true), bytes('# 标题').length);
  assert.equal(dv.getUint32(14, true), crc32(bytes('# 标题')));
});

test('zipParts: 文件名按 UTF-8 存并置语言编码位', async () => {
  const blob = new Blob(['x']);
  const buf = new Uint8Array(await blob.arrayBuffer());
  const parts = zipParts([{ path: '中文-标题.md', blob, crc: crc32(buf), size: buf.length }]);
  const all = new Uint8Array(await new Blob(parts).arrayBuffer());
  const dv = new DataView(all.buffer);
  assert.equal(dv.getUint16(6, true) & 0x0800, 0x0800, 'flag bit 11 必须置位，否则中文名乱码');
  const nameLen = dv.getUint16(26, true);
  assert.equal(new TextDecoder().decode(all.slice(30, 30 + nameLen)), '中文-标题.md');
});

test('zipParts: 文件数超出 ZIP32 上限时拒绝生成', () => {
  const entry = { path: 'a', blob: new Blob(), crc: 0, size: 0 };
  assert.throws(
    () => zipParts(Array(65536).fill(entry)),
    (error) => error instanceof RangeError && error.code === 'zip_limit',
  );
});

test('zipParts: UTF-8 文件名超出 ZIP32 上限时拒绝生成', () => {
  assert.throws(
    () => zipParts([{ path: 'a'.repeat(65536), blob: new Blob(), crc: 0, size: 0 }]),
    (error) => error instanceof RangeError && error.code === 'zip_limit',
  );
});

test('zipParts: 文件大小超出 ZIP32 上限时拒绝生成', () => {
  assert.throws(
    () => zipParts([{ path: 'a', blob: new Blob(), crc: 0, size: 0x100000000 }]),
    (error) => error instanceof RangeError && error.code === 'zip_limit',
  );
});

test('zipParts: 本地区总长导致中央目录偏移溢出时拒绝生成', () => {
  assert.throws(
    () => zipParts([{ path: 'a', blob: new Blob(), crc: 0, size: 0xffffffff }]),
    (error) => error instanceof RangeError && error.code === 'zip_limit',
  );
});

test('zipParts: 数据区和中央目录合计超过 ZIP32 上限时拒绝生成', () => {
  assert.throws(
    () => zipParts([{ path: 'a', blob: new Blob(), crc: 0, size: 0xffffffff - 31 }]),
    (error) => error instanceof RangeError && error.code === 'zip_limit',
  );
});

test('imageExt: 按 MIME 定扩展名，认不出就当 png', () => {
  assert.equal(imageExt('image/png'), 'png');
  assert.equal(imageExt('image/jpeg'), 'jpg');
  assert.equal(imageExt('image/svg+xml; charset=utf-8'), 'svg');
  assert.equal(imageExt('application/octet-stream'), 'png');
  assert.equal(imageExt(undefined), 'png');
});

test('mdImageUrls: 抓出图片链接并去重，飞书和 Lark 两边的图床都认', () => {
  const md = [
    '![Image](https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/authcode/?code=AAA)',
    '![](https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/authcode/?code=AAA)',
    // Lark 的图床域名带区域后缀，实测是这个形状
    '![Image](https://internal-api-drive-stream-jp.larksuite.com/space/api/box/stream/download/authcode/?code=BBB)',
    '![别的](https://example.com/x.png)',
    '[不是图片](https://internal-api-drive-stream.feishu.cn/y.png)',
  ].join('\n');
  const urls = mdImageUrls(md);
  assert.equal(urls.length, 2, '同一个 URL 只抓一次，站外图和普通链接不碰');
  assert.match(urls[0], /code=AAA$/);
  assert.match(urls[1], /larksuite\.com.*code=BBB$/);
});

test('mdImageUrls: 图床的区域后缀变了也照样认', () => {
  // 实测到的是 -jp，但 Lark 各区域后缀不同，将来也可能变。域名前缀是通配的，
  // 这条断言就是用来保证以后加区域不用改代码。
  const hosts = [
    'internal-api-drive-stream-jp.larksuite.com',
    'internal-api-drive-stream-sg.larksuite.com',
    'internal-api-drive-stream-us.larksuite.com',
    'internal-api-drive-stream.larksuite.com',
    'whatever-new-cdn-name.larksuite.com',
    'internal-api-drive-stream.feishu.cn',
  ];
  const md = hosts.map((h, i) => `![x](https://${h}/space/api/box/stream/download/authcode/?code=C${i})`).join('\n');
  assert.equal(mdImageUrls(md).length, hosts.length);

  // 但别把域名放得太开 —— 长得像的第三方域名不能碰
  assert.equal(mdImageUrls('![x](https://evil-larksuite.com/a.png)').length, 0);
  assert.equal(mdImageUrls('![x](https://larksuite.com.attacker.net/a.png)').length, 0);
});

test('rewriteImageLinks: 只改抓下来的，抓不到的原样留着', () => {
  const a = 'https://internal-api-drive-stream.feishu.cn/a.png';
  const b = 'https://internal-api-drive-stream.feishu.cn/b.png';
  const md = `![图一](${a})\n![图二](${b})`;
  const out = rewriteImageLinks(md, { [a]: 'assets/doc/001.png' });
  assert.equal(out, `![图一](assets/doc/001.png)\n![图二](${b})`);
});

// 照实测抄下来的空间形状：真实节点串成链，链顶那个 token（虚拟根）get_node 会失败，
// 只能拿来 get_node_child。
const SPACE = {
  leaf:   { wiki_token: 'leaf',   parent_wiki_token: 'mid',  space_id: '700' },
  mid:    { wiki_token: 'mid',    parent_wiki_token: 'top',  space_id: '700' },
  top:    { wiki_token: 'top',    parent_wiki_token: 'VIRT', space_id: '700' },
};
const fakeFetch = (token, soft) => {
  const node = SPACE[token];
  if (node) return Promise.resolve(node);
  if (soft) return Promise.resolve(null); // 虚拟根：接口报 code 2
  return Promise.reject(new Error(`读取节点失败 2 InvalidParam (${token})`));
};

test('findSpaceRoot: 停在虚拟根，不去 get_node 它', async () => {
  const r = await findSpaceRoot('leaf', fakeFetch);
  assert.equal(r.spaceId, '700');
  assert.equal(r.rootToken, 'VIRT');
  assert.equal(r.rootNode, null); // null ⇒ 调用方得从它的子节点开始扫，不能把它当节点
});

test('findSpaceRoot: 根本身是真实节点时把它带上', async () => {
  const solo = { wiki_token: 'solo', parent_wiki_token: '', space_id: '700' };
  const r = await findSpaceRoot('solo', () => Promise.resolve(solo));
  assert.equal(r.rootToken, 'solo');
  assert.equal(r.rootNode, solo);
});

test('findSpaceRoot: 起点读不出来就抛，不静默吞掉', async () => {
  await assert.rejects(() => findSpaceRoot('不存在', fakeFetch), /InvalidParam/);
});

test('pickFormat: 想要的格式支持就用它', () => {
  assert.deepEqual(pickFormat(2, 'pdf'), { api: 'doc', ext: 'pdf' });
  assert.deepEqual(pickFormat(22, 'md'), { api: 'docx', ext: 'md' });
});

test('pickFormat: 不支持就退回该类型的默认格式', () => {
  // 表格只能 xlsx，选了 md 也得给 xlsx，而不是抛错或发一个必被 1018 拒掉的请求
  assert.deepEqual(pickFormat(3, 'md'), { api: 'sheet', ext: 'xlsx' });
  assert.deepEqual(pickFormat(8, 'pdf'), { api: 'bitable', ext: 'xlsx' });
});

test('pickFormat: auto 取默认格式', () => {
  assert.equal(pickFormat(2, 'auto').ext, 'md');
  assert.equal(pickFormat(3, 'auto').ext, 'xlsx');
});

test('pickFormat: 附件直下，思维笔记与未知类型不支持', () => {
  assert.deepEqual(pickFormat(12, 'auto'), { api: null, ext: null });
  assert.equal(pickFormat(11, 'auto'), null); // 思维笔记：飞书不给任何可用扩展名
  assert.equal(pickFormat(999, 'auto'), null);
});

test('sanitizeName: 清掉文件名非法字符', () => {
  assert.equal(sanitizeName('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(sanitizeName('  多余   空白  '), '多余 空白');
  assert.equal(sanitizeName('...隐藏文件'), '隐藏文件');
  assert.equal(sanitizeName(''), 'untitled');
  assert.equal(sanitizeName(null), 'untitled');
  assert.equal(sanitizeName('x'.repeat(200)).length, 80);
});

test('uniqueName: 重名追加序号且保留扩展名', () => {
  const used = new Set();
  assert.equal(uniqueName('a.md', used), 'a.md');
  assert.equal(uniqueName('a.md', used), 'a (2).md');
  assert.equal(uniqueName('a.md', used), 'a (3).md');
  assert.equal(uniqueName('无后缀', used), '无后缀');
  assert.equal(uniqueName('无后缀', used), '无后缀 (2)');
});

test('uniqueDir: 同名图片目录整段追加序号，不把标题里的点当扩展名', () => {
  const used = new Set();
  assert.equal(uniqueDir('笔记', used), '笔记');
  assert.equal(uniqueDir('笔记', used), '笔记-2');
  assert.equal(uniqueDir('笔记', used), '笔记-3');
  // 复用 uniqueName 会从最后一个 '.' 切开，序号插进名字中间 —— 目录没有扩展名，必须整段加
  assert.equal(uniqueDir('v1.2 方案', used), 'v1.2 方案');
  assert.equal(uniqueDir('v1.2 方案', used), 'v1.2 方案-2');
  // -2 这个名字已被占用时继续往后找，不能交出一个已存在目录
  used.add('季度报告');
  used.add('季度报告-2');
  assert.equal(uniqueDir('季度报告', used), '季度报告-3');
});

test('imageDirName: 图片目录按 token 隔离，标题、序号都不参与', () => {
  const node = { url_token: 'wikcnAbC123', obj_token: 'doxcnXyZ789', title: '笔记' };
  assert.equal(imageDirName(node, '001-父目录-笔记'), 'wikcnAbC123');
  // 序号、父目录变了，目录名不变 —— 重导时同一篇永远落同一个目录
  assert.equal(imageDirName(node, '002-别的-笔记'), 'wikcnAbC123');
  // 两篇同名文档 token 不同 ⇒ 目录天然不同，不依赖 uniqueDir 的 -2 后缀
  assert.notEqual(imageDirName({ url_token: 'wikcnOther' }, '笔记'), imageDirName(node, '笔记'));
});

test('imageDirName: url_token 缺失退 obj_token，都没有才退标题 slug', () => {
  assert.equal(imageDirName({ obj_token: 'doxcnXyZ789' }, '笔记'), 'doxcnXyZ789');
  assert.equal(imageDirName({}, 'v1.2 方案'), 'v1.2_方案');
  assert.equal(imageDirName(null, '笔记'), '笔记');
});

test('flatten: 深度优先，后代是紧随其后 depth 更大的连续一段', () => {
  const n = (title) => ({ title, obj_type: 2 });
  const rows = flatten([
    { node: n('根'), children: [
      { node: n('子1'), children: [{ node: n('孙'), children: [] }] },
      { node: n('子2'), children: [] },
    ] },
  ]);
  assert.deepEqual(rows.map((r) => [r.node.title, r.depth]), [
    ['根', 0], ['子1', 1], ['孙', 2], ['子2', 1],
  ]);
  // 面板的级联勾选依赖这条性质：子1 的后代正好是它后面 depth>1 的那一段
  assert.deepEqual(rows[1].path, ['根']);
  assert.deepEqual(rows[2].path, ['根', '子1']);
});
