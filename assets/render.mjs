import { writeFile } from 'node:fs/promises';

// Reuse the isolated Chrome session and mock document service in test/ui/check-ui.mjs.
export async function renderAssets({ S, openFixture, evalJS }) {
  const viewport = (width, height, deviceScaleFactor = 1) =>
    S('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  const paint = () => evalJS('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  const save = (file, png) => writeFile(new URL(file, import.meta.url), Buffer.from(png, 'base64'));

  async function capture(clip) {
    await paint();
    const shot = await S('Page.captureScreenshot', { format: 'png', clip });
    if (!shot.result?.data) throw new Error(JSON.stringify(shot.error));
    return shot.result.data;
  }

  async function load(file) {
    const url = new URL(file, import.meta.url).href;
    await S('Page.navigate', { url });
    for (let i = 0; i < 100; i++) {
      if (await evalJS(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Failed to load ' + file);
  }

  await S('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const size of [16, 32, 48, 128]) {
    await viewport(size, size);
    await load('icon.source.html');
    await save('../extension/icons/icon-' + size + '.png', await capture());
  }

  for (const lang of ['zh_CN', 'en']) {
    const suffix = lang === 'en' ? '-en' : '';
    await viewport(1440, 960, 2);
    await openFixture('st=fab&freeze=1&lang=' + lang);
    const ready = await evalJS(`(async () => {
      Object.assign(WIKI_NODE.W1, { obj_type: 3, title: '项目预算' });
      WIKI_NODE.E1.title = '设计归档';
      WIKI_NODE.D2.title = '登录页调研记录';
      WIKI_NODE.L1.title = '季度增长策略与复盘';
      if (LANG === 'en') {
        const titles = {
          F1:'Product Design', D1:'Sign-in redesign v2', D2:'Sign-in research notes',
          FF:'Growth experiments', B1:'Feature backlog', A1:'Prototype.fig',
          L1:'Quarterly growth review', D3:'Meeting notes',
          M1:'Product map', W1:'Project budget', E1:'Design archive'
        };
        for (const [key, title] of Object.entries(titles)) WIKI_NODE[key].title = title;
      }
      openPanel();
      await waitFor(listed);
      for (const key of ['D1', 'FF', 'L1', 'D3']) {
        [...$('fbe-tree').querySelectorAll('.fbe-name')].find(el => el.textContent === WIKI_NODE[key].title).click();
      }
      return $('fbe-tree').querySelectorAll('input:checked').length;
    })()`);
    if (ready !== 6) throw new Error('Unexpected document selection');
    async function panel() {
      const rect = await evalJS("$('fbe-panel').getBoundingClientRect().toJSON()");
      if (!rect?.width || !rect.height) throw new Error('Panel not visible');
      return capture({ ...rect, scale: 1 });
    }
    await save('panel' + suffix + '.png', await panel());
    await viewport(1440, 960);
    const screenshots = [await panel()];
    await viewport(1440, 810);
    await evalJS("$('fbe-settings-btn').click(); document.activeElement.blur()");
    await paint();
    screenshots.push(await panel());
    await viewport(1440, 960);
    const progress = await evalJS(`(async () => {
      $('fbe-settings-back').click();
      $('fbe-start').click();
      await waitFor(() => $('fbe-progress-text').textContent.startsWith('2 / '), 20000);
      return true;
    })()`);
    if (!progress) throw new Error('Export did not reach the expected progress');
    screenshots.push(await panel());

    await viewport(1280, 800);
    for (const [i, state] of ['main', 'more', 'running'].entries()) {
      await load('social-card.html?slide=' + (i + 1) + '&lang=' + lang);
      const ok = await evalJS(`(async () => {
        document.querySelector('.panel').src = 'data:image/png;base64,${screenshots[i]}';
        await Promise.all([...document.images].map(img => img.decode()));
        await document.fonts.ready;
        return document.body.scrollWidth === innerWidth;
      })()`);
      if (!ok) throw new Error('Invalid store slide ' + state);
      await save('store-' + (i + 1) + '-' + state + suffix + '.png', await capture());
    }
  }

  await viewport(1200, 630);
  await load('social-card.html');
  await evalJS('document.fonts.ready');
  await save('social-card.png', await capture());
}
