import argparse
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
        records.append({headers[i]: (r[i].strip() if i < len(r) else '') for i in range(len(headers)) if headers[i]})
    return records


def read_table(path: Path) -> list[dict[str, str]]:
    if path.suffix.lower() == '.xlsx':
        return read_xlsx(path)
    for enc in ('utf-8-sig', 'utf-8', 'gb18030'):
        try:
            with path.open('r', encoding=enc, newline='') as f:
                reader = csv.DictReader(f)
                return [{k.strip(): (v or '').strip() for k, v in row.items() if k} for row in reader]
        except UnicodeDecodeError:
            continue
    raise ValueError(f'无法解码文件: {path}')


def parse_price(text: str) -> float | None:
    if not text or text in ('-', 'null', 'nullnull'):
        return None
    m = re.search(r'^([0-9]+(?:\.[0-9]+)?)', text.strip())
    return float(m.group(1)) if m else None


def num(text: str) -> float | None:
    """严格数值化：仅解析独立销量/数值字段，避免误拼接多段数字。"""
    if not text or text in ('-', 'null', 'nullnull'):
        return None
    s = text.strip().replace(',', '').replace('件', '').replace('+', '')
    if s.startswith('<'):
        m = re.search(r'^<([0-9]+(?:\.[0-9]+)?)', s)
        return float(m.group(1)) * 0.5 if m else None
    mult = 10000.0 if '万' in s else 1.0
    s = s.replace('万', '')
    m = re.search(r'^([0-9]+(?:\.[0-9]+)?)$', s)
    return float(m.group(1)) * mult if m else None


def parse_percent(text: str) -> float | None:
    if not text or '%' not in text:
        return None
    m = re.search(r'([0-9]+(?:\.[0-9]+)?)%', text.strip())
    return float(m.group(1)) if m else None


def percentile(sorted_vals: list[float], p: float) -> float | None:
    if not sorted_vals:
        return None
    idx = (len(sorted_vals) - 1) * p
    lo = int(idx)
    hi = min(lo + 1, len(sorted_vals) - 1)
    frac = idx - lo
    return round(sorted_vals[lo] * (1 - frac) + sorted_vals[hi] * frac, 2)


def classify_title(title: str, rules: list[dict[str, str]]) -> str:
    for rule in rules:
        if re.search(rule['pattern'], title, re.IGNORECASE):
            return rule['name']
    return '其他'


def extract_height(title: str) -> str:
    m_m = re.search(r'([0-9]+(?:\.[0-9]+)?)\s*米', title)
    if m_m:
        return f"{float(m_m.group(1)):g}m"
    m_cm = re.search(r'([0-9]{2,3})\s*cm', title, re.IGNORECASE)
    if m_cm:
        return f"{round(float(m_cm.group(1)) / 100, 2):g}m"
    return ''


def extract_material(title: str) -> str:
    mats = re.findall(r'(PVC|PE|EVA|TPR|316|304|植绒|LED|注塑|发泡|防滑|防臭|阻燃|纯棉|硅胶)', title, re.IGNORECASE)
    seen = []
    for m in mats:
        u = m.upper() if m.isascii() else m
        if u not in seen:
            seen.append(u)
    return ' '.join(seen)


def extract_keywords(rows: list[dict[str, str]]) -> list[tuple[str, int]]:
    stopwords = {'新款', '夏季', '冬季', '秋季', '2025', '2026', '男女', '女士', '男士', '批发', '代发', '包邮', '现货', '同款', '支持'}
    counter: Counter[str] = Counter()
    for r in rows:
        title = r.get('标题', '')
        tokens = re.findall(r'[\u4e00-\u9fa5]{2,5}|[A-Za-z]{2,8}', title)
        for tok in set(tokens):
            if tok not in stopwords:
                counter[tok] += 1
    return counter.most_common(15)


def run_pipeline(input_path: Path, rules: list[dict[str, str]], detail_path: Path | None, out_path: Path | None) -> dict:
    rows = read_table(input_path)
    if not rows:
        return {'error': '采集表为空', 'file': str(input_path)}

    detail_map: dict[str, dict[str, str]] = {}
    detail_rows: list[dict[str, str]] = []
    if detail_path and detail_path.exists():
        detail_rows = read_table(detail_path)
        for d in detail_rows:
            did = d.get('商品ID', '')
            if did:
                detail_map[did] = d

    # 清洗与派生字段
    prices: list[float] = []
    sales_vals: list[float] = []
    rep_vals: list[float] = []
    merged_rows: list[dict[str, str]] = []

    for r in rows:
        title = r.get('标题', '')
        p = parse_price(r.get('价格', ''))
        s = num(r.get('近30日商品销售（件数）', '') or r.get('销量信息', '') or r.get('年销售件数', ''))
        rep = parse_percent(r.get('复购率', ''))

        if p is not None and p > 0:
            prices.append(p)
        if s is not None:
            sales_vals.append(s)
        if rep is not None:
            rep_vals.append(rep)

        cat = classify_title(title, rules) if rules else '未分类'
        auth = '正版/授权' if re.search(r'正版|授权|官方|日版|万代', title) else ''
        height = extract_height(title)
        mat = extract_material(title)

        d = detail_map.get(r.get('商品ID', ''), {})
        merged = {
            **r,
            '品类': cat,
            '授权标注': auth,
            '高度规格': height,
            '材质工艺': mat,
            '起批量': d.get('起批量', ''),
            '阶梯价': d.get('阶梯价', ''),
            '月成交': d.get('月成交', ''),
            '年成交件数': d.get('年成交件数', ''),
            '好评率_详情': d.get('好评率', ''),
            '48h揽收率_详情': d.get('48h揽收率', ''),
            '入驻年数': d.get('入驻年数', ''),
            '店铺回头率_详情': d.get('店铺回头率', ''),
            '品质达标率': d.get('品质达标率', ''),
            '星级供应商': d.get('星级供应商', ''),
        }
        merged['_price_num'] = p
        merged['_sales_num'] = s
        merged['_rep_num'] = rep
        merged_rows.append(merged)

    prices_sorted = sorted(prices)
    price_percentiles = {
        'valid_count': len(prices_sorted),
        'min': round(min(prices_sorted), 2) if prices_sorted else None,
        'P10': percentile(prices_sorted, 0.10),
        'P25': percentile(prices_sorted, 0.25),
        'P50': percentile(prices_sorted, 0.50),
        'P75': percentile(prices_sorted, 0.75),
        'P90': percentile(prices_sorted, 0.90),
        'max': round(max(prices_sorted), 2) if prices_sorted else None,
        'mean': round(statistics.mean(prices_sorted), 2) if prices_sorted else None,
    }

    # 价格带分层
    bands = [
        ('<5元', lambda x: x < 5),
        ('5-10元', lambda x: 5 <= x < 10),
        ('10-20元', lambda x: 10 <= x < 20),
        ('20-50元', lambda x: 20 <= x < 50),
        ('>=50元', lambda x: x >= 50),
    ]
    price_bands = []
    for label, cond in bands:
        sub = [m for m in merged_rows if m['_price_num'] is not None and cond(m['_price_num'])]
        if not sub:
            continue
        sub_sales = [m['_sales_num'] for m in sub if m['_sales_num'] is not None]
        ge_10k = sum(1 for v in sub_sales if v >= 10000)
        price_bands.append({
            'band': label,
            'count': len(sub),
            'share_pct': round(len(sub) * 100 / len(merged_rows), 1),
            'ge_10k_rate_pct': round(ge_10k * 100 / len(sub_sales), 1) if sub_sales else None,
            'median_sales': round(statistics.median(sub_sales), 1) if sub_sales else None,
        })

    # 品类结构
    cat_groups: dict[str, list[dict]] = {}
    for m in merged_rows:
        cat_groups.setdefault(m['品类'], []).append(m)
    category_structure = []
    for cname, grp in sorted(cat_groups.items(), key=lambda kv: len(kv[1]), reverse=True):
        gp = [x['_price_num'] for x in grp if x['_price_num'] is not None]
        gs = [x['_sales_num'] for x in grp if x['_sales_num'] is not None]
        gr = [x['_rep_num'] for x in grp if x['_rep_num'] is not None]
        category_structure.append({
            'category': cname,
            'count': len(grp),
            'share_pct': round(len(grp) * 100 / len(merged_rows), 1),
            'median_price': round(statistics.median(gp), 2) if gp else None,
            'median_sales': round(statistics.median(gs), 1) if gs else None,
            'median_repurchase_pct': round(statistics.median(gr), 2) if gr else None,
        })

    # 销量分布（含 10万+ 封顶统计）
    sales_dist = {
        'ge_100k_capped': sum(1 for v in sales_vals if v >= 100000),
        '10k_to_100k': sum(1 for v in sales_vals if 10000 <= v < 100000),
        '1k_to_10k': sum(1 for v in sales_vals if 1000 <= v < 10000),
        'lt_1k': sum(1 for v in sales_vals if v < 1000),
        'missing': len(merged_rows) - len(sales_vals),
    }

    # 产业带与店铺集中度
    loc_counter = Counter(m.get('发货地', '') or m.get('所在地', '') for m in merged_rows if (m.get('发货地') or m.get('所在地')))
    shop_counter = Counter(m.get('店铺名称', '') for m in merged_rows if m.get('店铺名称'))

    service_tags = Counter()
    for m in merged_rows:
        st = m.get('服务标签', '')
        for tag in ('包邮', '退货包运费', '先采后付', '7天无理由', '一件代发', '48H发货', '急速开票'):
            if tag in st:
                service_tags[tag] += 1

    # 输出最终合并 CSV（商品链接紧跟在标题后面）
    if out_path:
        base_cols = [
            '页码', '标题', '商品链接', '商品ID', '品类', '价格', '价格类型', '单位价',
            '销量信息', '复购率', '发货地', '店铺名称', '服务标签', '授权标注', '高度规格', '材质工艺',
            '起批量', '阶梯价', '月成交', '年成交件数', '好评率_详情', '48h揽收率_详情',
            '入驻年数', '店铺回头率_详情', '品质达标率', '星级供应商',
        ]
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open('w', encoding='utf-8-sig', newline='') as f:
            writer = csv.DictWriter(f, fieldnames=base_cols, extrasaction='ignore')
            writer.writeheader()
            for m in merged_rows:
                writer.writerow(m)

    # 五项校验结果
    top_10 = sorted(merged_rows, key=lambda x: x['_sales_num'] if x['_sales_num'] is not None else -1, reverse=True)[:10]
    detail_48h_valid = sum(1 for d in detail_rows if d.get('48h揽收率', '').strip())
    validation = {
        'total_rows': len(merged_rows),
        'valid_price_count': len(prices),
        'price_equals_total': len(prices) == len(merged_rows),
        'empty_link_count': sum(1 for m in merged_rows if not m.get('商品链接', '').strip()),
        'detail_sample_count': len(detail_rows),
        'detail_48h_valid_count': detail_48h_valid,
        'top_10_titles_check': [
            {
                '标题': t.get('标题', '')[:50],
                '品类': t.get('品类', ''),
                '价格': t.get('价格', ''),
                '销量': t.get('销量信息', '') or t.get('近30日商品销售（件数）', ''),
                '起批量': t.get('起批量', ''),
            }
            for t in top_10
        ],
    }

    return {
        'input_file': str(input_path),
        'output_file': str(out_path) if out_path else None,
        'total_items': len(merged_rows),
        'price_percentiles': price_percentiles,
        'price_bands': price_bands,
        'category_structure': category_structure,
        'sales_distribution': sales_dist,
        'repurchase_stats': {
            'valid_count': len(rep_vals),
            'missing_count': len(merged_rows) - len(rep_vals),
            'median_pct': round(statistics.median(rep_vals), 2) if rep_vals else None,
            'mean_pct': round(statistics.mean(rep_vals), 2) if rep_vals else None,
        },
        'top_10_locations': loc_counter.most_common(10),
        'location_missing_count': len(merged_rows) - sum(loc_counter.values()),
        'service_tag_coverage': dict(service_tags),
        'shop_concentration': {
            'unique_shops': len(shop_counter),
            'top_5_shops': shop_counter.most_common(5),
        },
        'top_keywords': extract_keywords(merged_rows),
        'validation': validation,
    }


def main():
    parser = argparse.ArgumentParser(description='1688 竞品数据清洗、分类统计与详情合并工具')
    parser.add_argument('input_file', help='采集表路径 (.csv 或 .xlsx)')
    parser.add_argument('--rules', help='品类分类规则 JSON 文件路径（按顺序命中，先中先得）', default=None)
    parser.add_argument('--detail', help='详情抽样表路径 (.csv)', default=None)
    parser.add_argument('--out', help='最终合并输出 CSV 路径', default=None)
    args = parser.parse_args()

    input_path = Path(args.input_file)
    if not input_path.exists():
        print(f'ERROR: 文件不存在: {input_path}', file=sys.stderr)
        sys.exit(1)

    rules = []
    if args.rules:
        rules_path = Path(args.rules)
        if rules_path.exists():
            rules = json.loads(rules_path.read_text(encoding='utf-8'))

    detail_path = Path(args.detail) if args.detail else None
    out_path = Path(args.out) if args.out else None

    result = run_pipeline(input_path, rules, detail_path, out_path)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
