import csv
import json
import re
import statistics
import sys
import zipfile
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path


def col_to_idx(col_str: str) -> int:
    idx = 0
    for ch in col_str:
        if ch.isalpha():
            idx = idx * 26 + (ord(ch.upper()) - ord('A') + 1)
    return idx - 1


def read_xlsx(path: Path) -> list[dict[str, str]]:
    with zipfile.ZipFile(path, 'r') as zf:
        shared_strings: list[str] = []
        if 'xl/sharedStrings.xml' in zf.namelist():
            root = ET.fromstring(zf.read('xl/sharedStrings.xml'))
            for si in root:
                parts = [t.text or '' for t in si.iter() if t.tag.endswith('}t')]
                shared_strings.append(''.join(parts))

        sheet_name = 'xl/worksheets/sheet1.xml'
        if sheet_name not in zf.namelist():
            sheets = sorted(n for n in zf.namelist() if n.startswith('xl/worksheets/sheet') and n.endswith('.xml'))
            if not sheets:
                return []
            sheet_name = sheets[0]

        root = ET.fromstring(zf.read(sheet_name))
        rows_raw: list[list[str]] = []
        for row_el in root.iter():
            if not row_el.tag.endswith('}row'):
                continue
            row_cells: dict[int, str] = {}
            max_col = -1
            for c_el in row_el:
                if not c_el.tag.endswith('}c'):
                    continue
                ref = c_el.attrib.get('r', '')
                col_match = re.match(r'^([A-Za-z]+)', ref)
                c_idx = col_to_idx(col_match.group(1)) if col_match else (max_col + 1)
                max_col = max(max_col, c_idx)

                c_type = c_el.attrib.get('t', '')
                val = ''
                if c_type == 'inlineStr':
                    val = ''.join(t.text or '' for t in c_el.iter() if t.tag.endswith('}t'))
                else:
                    v_el = next((ch for ch in c_el if ch.tag.endswith('}v')), None)
                    if v_el is not None and v_el.text is not None:
                        if c_type == 's':
                            s_idx = int(v_el.text)
                            val = shared_strings[s_idx] if 0 <= s_idx < len(shared_strings) else ''
                        else:
                            val = v_el.text
                row_cells[c_idx] = val
            if max_col >= 0:
                rows_raw.append([row_cells.get(i, '') for i in range(max_col + 1)])

    if not rows_raw:
        return []
    headers = [h.strip() for h in rows_raw[0]]
    records: list[dict[str, str]] = []
    for r in rows_raw[1:]:
        if not any(cell.strip() for cell in r):
            continue
        rec = {headers[i]: (r[i].strip() if i < len(r) else '') for i in range(len(headers)) if headers[i]}
        records.append(rec)
    return records


def read_csv_file(path: Path) -> list[dict[str, str]]:
    for enc in ('utf-8-sig', 'utf-8', 'gb18030'):
        try:
            with path.open('r', encoding=enc, newline='') as f:
                reader = csv.DictReader(f)
                return [{k.strip(): (v or '').strip() for k, v in row.items() if k} for row in reader]
        except UnicodeDecodeError:
            continue
    raise ValueError(f'无法解码 CSV 文件: {path}')


def parse_number(text: str) -> float | None:
    if not text or text in ('-', 'null', 'nullnull'):
        return None
    s = text.strip().replace(',', '')
    if s.startswith('<'):
        m = re.search(r'([0-9]+(?:\.[0-9]+)?)', s)
        return float(m.group(1)) * 0.5 if m else None
    mult = 1.0
    if '万' in s:
        mult = 10000.0
    m = re.search(r'([0-9]+(?:\.[0-9]+)?)', s)
    if not m:
        return None
    return float(m.group(1)) * mult


def parse_percent(text: str) -> float | None:
    if not text or '%' not in text:
        return None
    return parse_number(text.replace('%', ''))


def extract_keywords(rows: list[dict[str, str]]) -> list[tuple[str, int]]:
    stopwords = {'新款', '夏季', '冬季', '秋季', '2025', '2026', '男女', '女士', '男士', '批发', '代发', '包邮', '现货', '同款', '支持'}
    counter: Counter[str] = Counter()
    for r in rows:
        text = f"{r.get('标题', '')} {r.get('属性标签', '')}"
        tokens = re.findall(r'[\u4e00-\u9fa5]{2,5}|[A-Za-z]{2,8}', text)
        for tok in set(tokens):
            if tok not in stopwords:
                counter[tok] += 1
    return counter.most_common(15)


def analyze(path: Path) -> dict:
    if path.suffix.lower() == '.xlsx':
        rows = read_xlsx(path)
    else:
        rows = read_csv_file(path)

    if not rows:
        return {'error': '表格为空或无法解析', 'file': str(path)}

    prices = [p for r in rows if (p := parse_number(r.get('价格', ''))) is not None and p > 0]
    price_stats = {}
    if prices:
        price_stats = {
            'valid_count': len(prices),
            'min': round(min(prices), 2),
            'max': round(max(prices), 2),
            'mean': round(statistics.mean(prices), 2),
            'median': round(statistics.median(prices), 2),
        }

    def sales_score(r: dict[str, str]) -> float:
        for col in ('近30日商品销售（件数）', '年销售件数', '销量信息'):
            val = parse_number(r.get(col, ''))
            if val is not None:
                return val
        return -1.0

    top_sales = sorted(rows, key=sales_score, reverse=True)[:10]
    top_sales_summary = [
        {
            '标题': r.get('标题', '')[:45],
            '价格': r.get('价格', ''),
            '近30日销量': r.get('近30日商品销售（件数）') or r.get('销量信息', ''),
            '年销量': r.get('年销售件数', ''),
            '复购率': r.get('复购率', ''),
            '发货地': r.get('发货地') or r.get('所在地', ''),
            '店铺名称': r.get('店铺名称', ''),
        }
        for r in top_sales
    ]

    repurchases = [p for r in rows if (p := parse_percent(r.get('复购率', ''))) is not None]
    pickup_rates = [p for r in rows if (p := parse_percent(r.get('48h揽收率', ''))) is not None]
    service_scores = [p for r in rows if (p := parse_number(r.get('综合服务', ''))) is not None]

    locations = Counter(
        (r.get('发货地') or r.get('所在地') or '未知').strip()
        for r in rows
        if (r.get('发货地') or r.get('所在地'))
    )

    service_tags = Counter()
    for r in rows:
        tags = r.get('服务标签', '')
        for tag in ('一件代发', '7天无理由', '退货包运费', '极速开票', '先采后付'):
            if tag in tags or tag in r.get('属性标签', ''):
                service_tags[tag] += 1

    return {
        'file': str(path),
        'total_items': len(rows),
        'columns': list(rows[0].keys()),
        'price_stats': price_stats,
        'avg_repurchase_rate_pct': round(statistics.mean(repurchases), 2) if repurchases else None,
        'avg_48h_pickup_rate_pct': round(statistics.mean(pickup_rates), 2) if pickup_rates else None,
        'avg_service_score': round(statistics.mean(service_scores), 2) if service_scores else None,
        'top_locations': locations.most_common(8),
        'service_tag_coverage': dict(service_tags),
        'top_keywords': extract_keywords(rows),
        'top_10_by_sales': top_sales_summary,
    }


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print('用法: python scripts/analyze_table.py "<表格路径>"', file=sys.stderr)
        sys.exit(1)
    target = Path(sys.argv[1])
    if not target.exists():
        print(f'文件不存在: {target}', file=sys.stderr)
        sys.exit(1)
    result = analyze(target)
    print(json.dumps(result, ensure_ascii=False, indent=2))
