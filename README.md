# 1688 电商竞品分析 Skill（四段式本地流水线）

这是一套专为 **豆包工作** / **Antigravity** 等本地 AI Agent 设计的 **1688 电商竞品分析技能（Skill）**。

核心思路：**零 API Key、零额外软件预算、不做绕过风控的硬爬虫**，通过 Playwright CDP 接管本地已登录 1688 的 `ego (lite)` 浏览器，完成**列表虚拟滚动采集 → 详情分层抽样 → 可配置品类清洗与合并 → 五项质检出表**，全部数值统计由本地脚本完成，AI 负责规则调优与商业洞察。

---

## 目录结构

```text
1688-competitor-analysis/
├── SKILL.md                   # Agent 技能定义与四段式执行规范
├── package.json               # Node.js 依赖（仅 playwright）
├── .gitignore
├── README.md                  # 架构说明、AI 一键部署指引与排查手册
└── scripts/
    ├── collect3.js            # 第一步：CDP 接管 ego (lite)，虚拟滚动增量采集列表（含翻页/去重/防风控）
    ├── detail_sample.js       # 第二步：过滤广告 ID，按销量/复购/价格分层抽样进详情页抓 MOQ、阶梯价与履约指标
    └── clean_analyze.py       # 第三步：纯 Python 标准库完成清洗、规则分类、P10~P90 统计、左连接合并与五项校验
```

---

## 前置环境要求

1. **Windows 电脑**（已安装 `ego (lite)` 浏览器，并在其中登录 1688 账号）。
2. **Node.js**（v18+ 均可，建议 LTS）。
3. **Python 3**（v3.10+，**无需安装任何第三方 pip 包**，纯标准库即可运行）。
4. **豆包工作** 或 **Antigravity**（支持读取 `SKILL.md` 与执行本地命令）。

---

## AI 一键部署指引（换电脑后直接让 AI 按此执行）

当你换了新电脑，只需把本仓库发给 AI，说：**“帮我克隆这个仓库并按 README.md 一键部署”**，AI 会自动完成以下步骤：

### Step 1：检查运行环境
确认 `node -v` 与 `python --version` 可用。

### Step 2：安装 Node 依赖（跳过内置浏览器下载）
在本仓库根目录执行（Windows PowerShell 若拦截 `npm.ps1`，改用 `npm.cmd`）：

```powershell
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
npm.cmd install
```

### Step 3：配置 `ego (lite)` 桌面快捷方式（9222 调试端口）
1. 检查 `%LOCALAPPDATA%\Citro Labs\ego lite\User Data` 下哪个配置目录（通常是 `Profile 1` 或 `Default`）包含你的登录态与扩展。
2. 修改桌面上的 `ego (lite)` 快捷方式（如 `用户1 - ego (lite).lnk`），在参数中确保包含：
   - `--profile-directory="<真实Profile名>"`
   - `--remote-debugging-port=9222`
3. **完全关闭**正在运行的 `ego (lite)`，再用修改后的桌面快捷方式重新打开。

### Step 4：验证与导入
1. 验证 `http://127.0.0.1:9222/json/version` 可通。
2. 在「豆包工作」中导入本仓库作为技能，发送商品关键词即可触发四段式流水线。

---

## 流水线运行示例

```powershell
# 1. 采集第 1~3 页列表
node scripts/collect3.js "防滑拖鞋" 1 3 "output/1688_防滑拖鞋_采集.csv"

# 2. 详情抽样 15 条（含起批量、阶梯价、48h揽收率等）
node scripts/detail_sample.js "output/1688_防滑拖鞋_采集.csv" "output/1688_防滑拖鞋_头部详情抽样.csv" 15

# 3. 清洗统计与合并出表（可用 --rules 传入本轮品类规则 JSON）
python scripts/clean_analyze.py "output/1688_防滑拖鞋_采集.csv" --detail "output/1688_防滑拖鞋_头部详情抽样.csv" --out "output/1688_防滑拖鞋_竞品数据.csv"
```

---

## 已知边界与注意事项

- **10万+ 销量封顶**：1688 列表销量最高显示到 `10万+件`，因此在 `detail_sample.js` 中采用“销量头部 + 复购率 + 价格带分层”混合抽样，避免同为 `10万+` 时抽样失真。
- **缺失值不填充**：列表页缺失的发货地/回头率、详情页缺失的 `48h揽收率` 均保留空值并在校验中单独报告（缺失本身反映了白牌供货方的能力短板）。
- **风控只避不绕**：遇到登录页或滑块验证时脚本立即退出（`exit 2`），请直接在桌面的 `ego (lite)` 窗口中手动完成。
