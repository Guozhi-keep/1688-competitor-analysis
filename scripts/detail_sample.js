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
const INPUT_CSV = process.argv[2];
const OUT_CSV = process.argv[3];
const SAMPLE_SIZE = Math.max(1, parseInt(process.argv[4] || '15', 10));

if (!INPUT_CSV || !OUT_CSV) {
  console.error('用法: node scripts/detail_sample.js "<采集.csv>" "<抽样输出.csv>" [抽样数量=15]');
  process.exit(1);
}

function parseCsvLine(line) {
  const res = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      res.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  res.push(cur);
  return res;
}

function readCsv(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cols = parseCsvLine(line);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = (cols[idx] || '').trim();
    });
    return obj;
  });
}

function parseSalesNum(s) {
  if (!s) return 0;
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)(万)?/);
  if (!m) return 0;
  return parseFloat(m[1]) * (m[2] ? 10000 : 1);
}

function parsePercent(s) {
  if (!s) return 0;
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)/);
  return m ? parseFloat(m[1]) : 0;
}

function selectSamples(rows, limit) {
  // 必做过滤：只保留纯数字商品 ID（剔除广告位 ID）
  const valid = rows.filter((r) => /^\d{6,}$/.test(r['商品ID'] || ''));
  const picked = new Map();

  // 1. 按销量取头部（最多 8 个）
  const bySales = [...valid].sort((a, b) => parseSalesNum(b['销量信息']) - parseSalesNum(a['销量信息']));
  for (const r of bySales.slice(0, Math.min(8, limit))) {
    picked.set(r['商品ID'], r);
  }

  // 2. 按复购率补充高粘性商品（最多 3 个）
  const byRep = [...valid]
    .filter((r) => parsePercent(r['复购率']) > 0)
    .sort((a, b) => parsePercent(b['复购率']) - parsePercent(a['复购率']));
  for (const r of byRep) {
    if (picked.size >= limit) break;
    if (!picked.has(r['商品ID']) && picked.size < 11) {
      picked.set(r['商品ID'], r);
    }
  }

  // 3. 按价格带分层补充（低价、中位、高价代表，避免 10万+ 封顶导致失真）
  const byPrice = [...valid]
    .filter((r) => parseFloat(r['价格']) > 0)
    .sort((a, b) => parseFloat(a['价格']) - parseFloat(b['价格']));
  if (byPrice.length > 0 && picked.size < limit) {
    const quantileIndices = [0.1, 0.5, 0.85, 0.95].map((q) =>
      Math.min(byPrice.length - 1, Math.floor(byPrice.length * q))
    );
    for (const idx of quantileIndices) {
      if (picked.size >= limit) break;
      const r = byPrice[idx];
      if (!picked.has(r['商品ID'])) picked.set(r['商品ID'], r);
    }
  }

  // 4. 若仍不足 limit，按原顺序补齐
  for (const r of bySales) {
    if (picked.size >= limit) break;
    if (!picked.has(r['商品ID'])) picked.set(r['商品ID'], r);
  }

  return Array.from(picked.values());
}

function extractDetailFields(text, offerId, fallbackShop) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const match1 = (re) => {
    const m = flat.match(re);
    return m ? m[1].trim() : '';
  };

  // 起批量 & 阶梯价
  const moq = match1(/(\d+\s*(?:件|双|个|只|套|包|盒|把|张|台|条)起批)/) || match1(/起批量\s*[:：]?\s*(\d+[^\s]{0,6})/);
  const tierMatches = flat.match(/¥\s*[0-9]+(?:\.[0-9]{1,2})?\s*(?:\(\s*[0-9]+[-~≥>＝]+[^)]*\)|[0-9]+[-~≥>＝]+(?:件|双|个|套)[^\s]*)/g);
  const tierPrices = tierMatches ? Array.from(new Set(tierMatches)).slice(0, 4).join(' / ') : '';

  const monthlySales = match1(/月成交\s*([0-9.万+]+件?)/) || match1(/30天成交\s*([0-9.万+]+件?)/);
  const annualSales = match1(/年成交\s*([0-9.万+]+件?)/) || match1(/近1年成交\s*([0-9.万+]+件?)/);
  const goodRate = match1(/好评率\s*([0-9.]+%)/);
  const pickupRate = match1(/(?<!48h)揽收率\s*([0-9.]+%)/);
  const pickup48h = match1(/48h揽收率\s*([0-9.]+%)/i) || match1(/48小时揽收率\s*([0-9.]+%)/);
  const years = match1(/入驻\s*(\d+\s*年)/) || match1(/开店\s*(\d+\s*年)/);
  const shopRepurchase = match1(/(?:店铺回头率|回头率)\s*([0-9.]+%)/);
  const qualityRate = match1(/品质达标率\s*([0-9.]+%)/);
  const supportRate = match1(/支揽率\s*([0-9.]+%)/);
  const starSupplier = match1(/([一二三四五1-5]星级?供应商|源头旗舰|实力商家|超级工厂)/);
  const material = match1(/材质\s*[:：]?\s*([^\s|｜/]{2,20})/);
  const shopName =
    match1(/([\u4e00-\u9fa5（）()]{2,25}(?:有限公司|鞋业|制鞋厂|制品厂|工贸|商行|贸易|经营部|厂))/) ||
    fallbackShop ||
    '';

  return {
    商品ID: offerId,
    商品链接: `https://detail.1688.com/offer/${offerId}.html`,
    店铺名: shopName,
    起批量: moq,
    阶梯价: tierPrices,
    月成交: monthlySales,
    年成交件数: annualSales,
    好评率: goodRate,
    揽收率: pickupRate,
    '48h揽收率': pickup48h,
    入驻年数: years,
    店铺回头率: shopRepurchase,
    品质达标率: qualityRate,
    支揽率: supportRate,
    星级供应商: starSupplier,
    材质: material,
  };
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

(async () => {
  const rows = readCsv(INPUT_CSV);
  if (rows.length === 0) {
    console.error('ERROR: 采集表为空:', INPUT_CSV);
    process.exit(1);
  }

  const samples = selectSamples(rows, SAMPLE_SIZE);
  console.log(`已筛选 ${samples.length} 个有效数字 ID 样本，开始详情抽样...`);

  let browser;
  const results = [];
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
    const ctx = browser.contexts()[0];
    const page = await ctx.newPage();

    for (let i = 0; i < samples.length; i++) {
      const item = samples[i];
      const id = item['商品ID'];
      const url = `https://detail.1688.com/offer/${id}.html`;
      try {
        console.log(`[${i + 1}/${samples.length}] 访问 ${url}`);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page.waitForTimeout(4500);

        const text = await page.evaluate(() => document.body?.innerText || '');
        if (isRiskBlocked(page.url(), text)) {
          console.error(`BLOCKED: 访问 ${id} 时触发登录或人机验证，停止抽样并保存已完成部分。`);
          process.exitCode = 2;
          break;
        }

        const detail = extractDetailFields(text, id, item['店铺名称']);
        results.push(detail);
      } catch (err) {
        console.error(`FAIL [${id}]: ${err.message || err}`);
      }

      if (i < samples.length - 1) {
        await page.waitForTimeout(1200);
      }
    }

    await page.close().catch(() => {});
  } finally {
    if (browser) await browser.close();
  }

  // 第 2 列固定为商品链接
  const headers = [
    '商品ID',
    '商品链接',
    '店铺名',
    '起批量',
    '阶梯价',
    '月成交',
    '年成交件数',
    '好评率',
    '揽收率',
    '48h揽收率',
    '入驻年数',
    '店铺回头率',
    '品质达标率',
    '支揽率',
    '星级供应商',
    '材质',
  ];

  fs.mkdirSync(path.dirname(path.resolve(OUT_CSV)), { recursive: true });
  const csvLines = [headers.join(',')];
  for (const r of results) {
    csvLines.push(headers.map((h) => csvEscape(r[h])).join(','));
  }
  fs.writeFileSync(OUT_CSV, '\uFEFF' + csvLines.join('\n'), 'utf8');

  const valid48h = results.filter((r) => r['48h揽收率'] !== '').length;
  console.log(`\n✅ 详情抽样完成: ${OUT_CSV}`);
  console.log(`成功抽样条数: ${results.length}/${samples.length}`);
  console.log(`48h揽收率有效样本数: ${valid48h}/${results.length}`);
})();
