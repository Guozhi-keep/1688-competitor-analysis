const fs = require('fs');
const path = require('path');
const os = require('os');

function loadPlaywright() {
  const candidates = [
    'playwright',
    path.resolve(__dirname, '../node_modules/playwright'),
    path.resolve(__dirname, '../../node_modules/playwright'),
  ];
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch (_) {}
  }
  throw new Error('未找到 playwright，请先在本技能目录执行: npm install');
}

const { chromium } = loadPlaywright();

const CDP_URL = 'http://localhost:9222';
const KEYWORD = process.argv[2];

if (!KEYWORD) {
  console.error('用法: node scripts/fetch_1688.js "<商品关键词>"');
  process.exit(1);
}

function getDownloadDir() {
  for (const profile of ['Profile 1', 'Default']) {
    try {
      const prefsPath = path.join(
        process.env.LOCALAPPDATA || '',
        'Citro Labs',
        'ego lite',
        'User Data',
        profile,
        'Preferences'
      );
      const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (prefs.download && prefs.download.default_directory) {
        return prefs.download.default_directory;
      }
    } catch (_) {}
  }
  return path.join(os.homedir(), 'Downloads');
}

function getSpreadsheets(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /\.(csv|xlsx|xls)$/i.test(name) && !name.endsWith('.crdownload'))
    .map((name) => {
      const fullPath = path.join(dir, name);
      const stat = fs.statSync(fullPath);
      return { name, fullPath, mtimeMs: stat.mtimeMs, size: stat.size };
    });
}

function isBlockedOrLogin(url, text = '') {
  const lower = url.toLowerCase();
  return (
    lower.includes('login.1688.com') ||
    lower.includes('login.taobao.com') ||
    lower.includes('punish') ||
    text.includes('请完成验证') ||
    text.includes('拖动滑块') ||
    text.includes('扫码登录')
  );
}

function csvEscape(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

(async () => {
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
    const context = browser.contexts()[0];
    const allPages = browser.contexts().flatMap((c) => c.pages());

    let page = allPages.find((p) => p.url().includes('www.1688.com'));
    if (!page) {
      page = await context.newPage();
      await page.goto('https://www.1688.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    await page.bringToFront();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1500);

    const initText = await page.evaluate(() => document.body?.innerText || '');
    if (isBlockedOrLogin(page.url(), initText)) {
      console.error('BLOCKED: 检测到需要登录或人机验证，请在 ego (lite) 窗口手动完成后重试。');
      process.exit(2);
    }

    const searchSelectors = [
      '#alisearch-input',
      'input[name="keywords"]',
      'input[placeholder*="搜索"]',
      'input[type="text"]',
    ];
    let searchInput = null;
    for (const sel of searchSelectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        searchInput = loc;
        break;
      }
    }

    if (!searchInput) {
      console.error('ERROR: 未找到 1688 搜索框。');
      process.exit(1);
    }

    console.log(`正在搜索关键词: ${KEYWORD}`);
    await searchInput.click();
    await searchInput.fill(KEYWORD);

    const [newPage] = await Promise.all([
      context.waitForEvent('page', { timeout: 6000 }).catch(() => null),
      searchInput.press('Enter'),
    ]);

    const targetPage = newPage || page;
    await targetPage.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    await targetPage.waitForTimeout(3000);

    const resultText = await targetPage.evaluate(() => document.body?.innerText || '');
    if (isBlockedOrLogin(targetPage.url(), resultText)) {
      console.error('BLOCKED: 搜索后触发了登录或人机验证，请在 ego (lite) 窗口手动完成后重试。');
      process.exit(2);
    }

    const downloadsDir = getDownloadDir();
    const startTime = Date.now();
    const beforeFiles = new Map(getSpreadsheets(downloadsDir).map((f) => [f.fullPath, f.mtimeMs]));

    const selectAllBtn = targetPage.getByText(/全选/).first();
    if (await selectAllBtn.count()) {
      await selectAllBtn.click().catch(() => {});
      await targetPage.waitForTimeout(800);
    }

    const exportBtn = targetPage.locator('button', { hasText: '导出表格' }).first();
    if (await exportBtn.count()) {
      console.log('尝试触发插件「导出表格」...');
      await exportBtn.click().catch(() => {});
      for (let i = 0; i < 20; i++) {
        await targetPage.waitForTimeout(500);
        const current = getSpreadsheets(downloadsDir);
        const fresh = current.find((f) => {
          const prev = beforeFiles.get(f.fullPath);
          return (!prev && f.mtimeMs >= startTime - 2000) || (prev && f.mtimeMs > prev);
        });
        if (fresh) {
          console.log(`EXPORTED_FILE=${fresh.fullPath}`);
          return;
        }
      }
      console.log('插件未自动落盘，转为直接提取当前搜索结果页商品卡片...');
    }

    // 兜底：从当前已加载的搜索结果页提取结构化商品信息
    for (let s = 0; s < 3; s++) {
      await targetPage.evaluate(() => window.scrollBy(0, 1500));
      await targetPage.waitForTimeout(700);
    }

    const items = await targetPage.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a[href*="detail.1688.com/offer/"]'));
      const seen = new Set();
      const rows = [];

      for (const a of links) {
        const href = a.href.split('?')[0];
        if (seen.has(href)) continue;

        let card = a;
        for (let i = 0; i < 6 && card.parentElement; i++) {
          card = card.parentElement;
          if ((card.innerText || '').includes('¥') && card.innerText.length > 20) break;
        }
        const rawText = (card.innerText || '').replace(/\s+/g, ' ').trim();
        if (!rawText.includes('¥')) continue;

        seen.add(href);
        const normalized = rawText.replace(/\s*\.\s*/g, '.');
        const idMatch = href.match(/offer\/(\d+)\.html/);
        const priceMatch = normalized.match(/¥\s*([0-9]+(?:\.[0-9]+)?)/);
        const salesMatch = normalized.match(/(?:全网|已售|成交)\s*([0-9.万+]+件?)/);
        const returnMatch = normalized.match(/回头率\s*([0-9.]+%)/);
        const shopMatch = normalized.match(/([\u4e00-\u9fa5（）()]{2,20}(?:有限公司|鞋业|制鞋厂|制品厂|工贸|商行|贸易|经营部|厂))/);
        const serviceList = ['一件代发', '7天无理由', '退货包运费', '先采后付', '包邮'].filter((t) =>
          normalized.includes(t)
        );

        let title = (a.innerText || '').replace(/\s+/g, ' ').trim() || normalized.slice(0, 60);
        title = title.split(/(?:下单返拿样|每\d+减|首单减|元宝可抵|标题\s*链接)/)[0].trim();

        rows.push({
          标题: title,
          商品ID: idMatch ? idMatch[1] : '',
          商品链接: href,
          价格: priceMatch ? priceMatch[1] : '',
          销量信息: salesMatch ? salesMatch[1] : '',
          复购率: returnMatch ? returnMatch[1] : '',
          服务标签: serviceList.join(' '),
          店铺名称: shopMatch ? shopMatch[1] : '',
          卡片摘要: normalized.slice(0, 180),
        });
        if (rows.length >= 60) break;
      }
      return rows;
    });

    const outDir = path.resolve(__dirname, '../output');
    fs.mkdirSync(outDir, { recursive: true });
    const safeKeyword = KEYWORD.replace(/[\\/:*?"<>|]/g, '_');
    const outPath = path.join(outDir, `${safeKeyword}_fallback.csv`);

    const headers = ['标题', '商品ID', '商品链接', '价格', '销量信息', '复购率', '服务标签', '店铺名称', '卡片摘要'];
    const csvLines = [headers.join(',')];
    for (const row of items) {
      csvLines.push(headers.map((h) => csvEscape(row[h])).join(','));
    }
    fs.writeFileSync(outPath, '\uFEFF' + csvLines.join('\n'), 'utf8');
    console.log(`已提取 ${items.length} 条商品数据。`);
    console.log(`EXPORTED_FILE=${outPath}`);
  } catch (err) {
    console.error('ERROR:', err.message || err);
    process.exit(1);
  } finally {
    if (browser) {
      await browser.close();
    }
  }
})();
