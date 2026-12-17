const fs = require('fs');
const path = require('path');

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
  throw new Error('未找到 playwright，请先在本技能目录执行: npm.cmd install');
}

const { chromium } = loadPlaywright();

const CDP_URL = 'http://127.0.0.1:9222';
const KEYWORD = process.argv[2];
const START_PAGE = Math.max(1, parseInt(process.argv[3] || '1', 10));
const END_PAGE = Math.max(START_PAGE, parseInt(process.argv[4] || '1', 10));
const OUT_FILE = process.argv[5] || path.resolve(__dirname, `../output/1688_${KEYWORD || 'result'}_采集.csv`);

if (!KEYWORD) {
  console.error('用法: node scripts/collect3.js "<关键词>" [起始页=1] [结束页=1] [输出.csv]');
  process.exit(1);
}

function isRiskBlocked(url, text = '') {
  const lower = (url || '').toLowerCase();
  return (
    lower.includes('login') ||
    lower.includes('punish') ||
    text.includes('请完成验证') ||
    text.includes('扫码登录') ||
    text.includes('拖动滑块')
  );
}

function csvEscape(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function parseCardText(rawText, offerId, pageNum) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const flat = lines.join(' ');
  const noSpace = flat.replace(/\s+/g, '');

  // 价格：处理 1688 将 ¥ / 整数 / . / 小数 拆成多个 span 的情况
  const priceMatch = flat.match(/¥\s*([0-9]{1,5}(?:\s*\.\s*[0-9]{1,2})?)/);
  const price = priceMatch ? priceMatch[1].replace(/\s+/g, '') : '';

  // 单位价
  const unitMatch = noSpace.match(/每(?:只|个|件|包|盒)¥\s*([0-9]+(?:\.[0-9]+)?)/);
  const unitPrice = unitMatch ? unitMatch[1] : '';

  // 价格类型
  const priceTypeMatch = noSpace.match(/(新人价|限时价|券后价|活动价|分销价)/);
  const priceType = priceTypeMatch ? priceTypeMatch[1] : '';

  // 销量：负向断言避免把 "¥ 6 2600+件" 拼成 62600
  const salesMatch = flat.match(/(?<![0-9.¥])([0-9]{1,4}(?:\.[0-9]+)?万?\+?)件/);
  const sales = salesMatch ? `${salesMatch[1]}件` : '';

  // 回头率 / 复购率
  const repMatch = noSpace.match(/(回头率|复购率)([0-9.]+%)/);
  const repurchase = repMatch ? repMatch[2] : '';

  // 发货地 + 店铺名
  let location = '';
  let shopName = '';
  const shopSuffixRe = /(公司|厂|商行|经营部|店|贸易|商贸|个体)/;
  for (const line of lines) {
    const m = line.match(/^([\u4e00-\u9fa5]{2,6}(?:市|县|区|自治州))(.{2,30})$/);
    if (m && shopSuffixRe.test(m[2])) {
      location = m[1];
      shopName = m[2].trim();
      break;
    }
  }
  if (!shopName) {
    const fallbackShop = lines.find((l) => l.length <= 35 && shopSuffixRe.test(l) && !/¥/.test(l));
    if (fallbackShop) shopName = fallbackShop;
  }

  // 服务标签白名单
  const whitelist = [
    '包邮',
    '退货包运费',
    '先采后付',
    '7天无理由',
    '一件代发',
    '代发包邮',
    '48H发货',
    '顺丰',
    '急速开票',
    '次日达',
  ];
  const serviceTags = whitelist.filter((t) => noSpace.includes(t)).join(' ');

  // 标题：长度 >=8 且不命中噪声正则的最长行
  const noiseRe =
    /(¥|综合服务|验厂报告|找相似|采购咨询|下单返|纠纷解决|物流时效|退换体验|品质体验|回头率|复购率|成交|评价|收藏|加购|同行都在采)/;
  const titleCandidates = lines.filter((l) => l.length >= 8 && !noiseRe.test(l));
  titleCandidates.sort((a, b) => b.length - a.length);
  const title = titleCandidates[0] || lines[0] || '';

  return {
    页码: pageNum,
    标题: title,
    商品ID: offerId,
    商品链接: `https://detail.1688.com/offer/${offerId}.html`,
    价格: price,
    价格类型: priceType,
    单位价: unitPrice,
    销量信息: sales,
    复购率: repurchase,
    发货地: location,
    店铺名称: shopName,
    服务标签: serviceTags,
    属性标签: '',
    卡片摘要: flat.slice(0, 300),
  };
}

async function getFirstOfferId(page) {
  return page.evaluate(() => {
    const cell = document.querySelector('div[data-offer-grid-cell="true"]');
    return cell ? cell.getAttribute('data-complete-offer-id') || '' : '';
  });
}

async function goToPage(page, targetPageNum) {
  const prevFirstId = await getFirstOfferId(page);
  const clicked = await page.evaluate((numStr) => {
    const items = Array.from(document.querySelectorAll('div[class*="pageItem"]'));
    const exact = items.find((el) => (el.innerText || '').trim() === numStr);
    if (exact) {
      exact.click();
      return 'pageItem';
    }
    const nextBtn = document.querySelector('div[class*="nextArrow"]');
    if (nextBtn && !nextBtn.className.includes('arrowDisabled')) {
      nextBtn.click();
      return 'nextArrow';
    }
    return '';
  }, String(targetPageNum));

  if (!clicked) {
    return false;
  }

  // 等待首格 offer id 变化
  let changed = false;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(600);
    const curId = await getFirstOfferId(page);
    if (curId && curId !== prevFirstId) {
      changed = true;
      break;
    }
  }
  if (!changed) return false;

  await page.waitForTimeout(1200);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(900);
  return true;
}

(async () => {
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
    const ctx = browser.contexts()[0];
    const pages = ctx.pages();

    // 优先复用标题含关键词且 URL 含 offer_search 的页面
    let targetPage = null;
    for (const p of pages) {
      const url = p.url();
      const title = await p.title().catch(() => '');
      if (url.includes('offer_search') && title.includes(KEYWORD)) {
        targetPage = p;
        break;
      }
    }

    if (!targetPage) {
      let home = pages.find((p) => p.url().includes('1688.com'));
      if (!home) {
        home = await ctx.newPage();
        await home.goto('https://www.1688.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await home.waitForTimeout(1500);
      }
      await home.bringToFront();

      const selectors = [
        '#alisearch-input',
        'input[name="keywords"]',
        'input[placeholder*="搜索"]',
        'input[type="text"]',
      ];
      let input = null;
      for (const sel of selectors) {
        const loc = home.locator(sel).first();
        if (await loc.isVisible().catch(() => false)) {
          input = loc;
          break;
        }
      }
      if (!input) {
        console.error('ERROR: 未找到 1688 搜索框。');
        process.exit(1);
      }

      await input.click();
      await input.fill(KEYWORD);
      const [newTab] = await Promise.all([
        ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null),
        input.press('Enter'),
      ]);
      targetPage = newTab || home;
      await targetPage.waitForLoadState('domcontentloaded', { timeout: 25000 }).catch(() => {});
      await targetPage.waitForTimeout(2500);
    }

    await targetPage.bringToFront();
    const bodyText = await targetPage.evaluate(() => document.body?.innerText || '');
    if (isRiskBlocked(targetPage.url(), bodyText)) {
      console.error('BLOCKED: 检测到登录或人机验证，请在 ego (lite) 窗口手动完成后重试。');
      process.exit(2);
    }

    // 如果起始页 > 1，先跳到起始页
    for (let p = 2; p <= START_PAGE; p++) {
      const ok = await goToPage(targetPage, p);
      if (!ok) {
        console.error(`第 ${p} 页跳转失败，停止采集。`);
        process.exit(1);
      }
    }

    const offerMap = new Map();

    for (let pageNum = START_PAGE; pageNum <= END_PAGE; pageNum++) {
      if (pageNum > START_PAGE) {
        const ok = await goToPage(targetPage, pageNum);
        if (!ok) {
          console.error(`第 ${pageNum} 页跳转失败，停止翻页。`);
          break;
        }
        const t = await targetPage.evaluate(() => document.body?.innerText || '');
        if (isRiskBlocked(targetPage.url(), t)) {
          console.error(`BLOCKED: 第 ${pageNum} 页触发验证，已保存此前数据。`);
          break;
        }
      }

      // 虚拟滚动增量收集（最多 26 轮）
      for (let round = 1; round <= 26; round++) {
        const cells = await targetPage.evaluate(() => {
          return Array.from(document.querySelectorAll('div[data-offer-grid-cell="true"]')).map((el) => ({
            id: el.getAttribute('data-complete-offer-id') || '',
            text: el.innerText || '',
          }));
        });

        for (const c of cells) {
          if (c.id && c.text.includes('¥') && !offerMap.has(c.id)) {
            offerMap.set(c.id, parseCardText(c.text, c.id, pageNum));
          }
        }

        const atBottom = await targetPage.evaluate(
          () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 120
        );
        if (atBottom && round >= 12) break;

        await targetPage.evaluate(() => window.scrollBy(0, 550));
        await targetPage.waitForTimeout(320);
      }

      console.log(`第 ${pageNum} 页完成，累计去重采集: ${offerMap.size} 条`);
    }

    const rows = Array.from(offerMap.values());
    const headers = [
      '页码',
      '标题',
      '商品ID',
      '商品链接',
      '价格',
      '价格类型',
      '单位价',
      '销量信息',
      '复购率',
      '发货地',
      '店铺名称',
      '服务标签',
      '属性标签',
      '卡片摘要',
    ];

    fs.mkdirSync(path.dirname(path.resolve(OUT_FILE)), { recursive: true });
    const csvLines = [headers.join(',')];
    for (const r of rows) {
      csvLines.push(headers.map((h) => csvEscape(r[h])).join(','));
    }
    fs.writeFileSync(OUT_FILE, '\uFEFF' + csvLines.join('\n'), 'utf8');

    const validPrice = rows.filter((r) => r.价格 !== '').length;
    const validSales = rows.filter((r) => r.销量信息 !== '').length;
    const validRep = rows.filter((r) => r.复购率 !== '').length;
    const validLoc = rows.filter((r) => r.发货地 !== '').length;

    console.log(`\n✅ 采集完成: ${OUT_FILE}`);
    console.log(`总条数: ${rows.length}`);
    console.log(`有效价格数: ${validPrice}`);
    console.log(`有效销量数: ${validSales}`);
    console.log(`有回头率数: ${validRep}`);
    console.log(`有发货地数: ${validLoc}`);
  } catch (err) {
    console.error('ERROR:', err.message || err);
    process.exit(1);
  } finally {
    if (browser) await browser.close();
  }
})();
