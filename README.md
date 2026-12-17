# 1688 电商竞品分析 Skill（零预算本地工作流）

这是一套专为 **豆包工作** / **Antigravity** 等本地 AI Agent 设计的 **1688 电商竞品分析技能（Skill）**。

核心思路：**不依赖付费 API Key，也不做高频无人值守爬虫**，而是通过 Playwright CDP 接管本地已登录 1688 且装有「1688官方采购助手」的 `ego (lite)` 浏览器，完成商品搜索与数据获取，再用零依赖 Python 脚本做精确量化统计，最后由 AI 生成结构化《1688 竞品分析报告》。

---

## 目录结构

```text
1688-competitor-analysis/
├── SKILL.md                  # Agent 技能定义与 3 步执行规范
├── package.json              # Node.js 依赖（仅 playwright）
├── .gitignore
├── README.md                 # 部署与使用文档（含 AI 一键部署指引）
└── scripts/
    ├── fetch_1688.js         # 连接本地 ego (lite) 9222 端口，搜索并导出/提取商品数据
    └── analyze_table.py      # 纯 Python 标准库解析 .xlsx / .csv 并输出量化统计 JSON
```

---

## 前置环境要求

1. **Windows 电脑**（已安装 `ego (lite)` 浏览器，并在其中登录 1688 账号、安装「1688官方采购助手」扩展）。
2. **Node.js**（v18+ 均可，建议 LTS）。
3. **Python 3**（v3.10+，**无需安装任何第三方 pip 包**，纯标准库即可运行）。
4. **豆包工作** 或 **Antigravity**（支持读取 `SKILL.md` 与执行本地命令）。

---

## AI 一键部署指引（换电脑后直接让 AI 按此执行）

当你换了新电脑，只需把本仓库克隆/下载到本地，然后对 AI 说：**“按 README.md 帮我一键部署这个技能”**，AI 应依次执行以下操作：

### Step 1：检查运行环境
确认 `node -v` 与 `python --version` 正常可用。

### Step 2：安装 Node 依赖（不下载内置浏览器内核）
在本仓库根目录执行（Windows PowerShell 若拦截 `npm.ps1`，请改用 `npm.cmd`）：

```powershell
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
npm.cmd install
```

> 说明：本流程连接的是你本机已安装的 `ego (lite)`，因此无需下载数百 MB 的 Playwright 内置 Chromium。

### Step 3：定位 `ego (lite)` 真实配置目录并配置桌面快捷方式
1. 检查 `%LOCALAPPDATA%\Citro Labs\ego lite\User Data` 下哪个配置目录（通常是 `Profile 1` 或 `Default`）包含 1688 扩展（查看 `<Profile>\Extensions` 文件夹数量即可判断）。
2. 修改桌面上的 `ego (lite)` 快捷方式（如 `用户1 - ego (lite).lnk`），在快捷方式「目标/参数」中确保包含：
   - `--profile-directory="<真实Profile名>"`
   - `--remote-debugging-port=9222`
3. 提醒用户：**如果 `ego (lite)` 正在运行，需先完全关闭，再双击桌面快捷方式重新打开**（这样才能同时保留登录态和 9222 调试端口）。

### Step 4：验证连通性与分析脚本
1. 确认 `http://localhost:9222/json/version` 可访问（或运行 `node scripts/fetch_1688.js "防滑拖鞋"` 测试）。
2. 在「豆包工作」的「技能」或「项目」中导入本仓库目录即可使用。

---

## 日常使用方式

1. 从桌面快捷方式打开 `ego (lite)`（确保已登录 1688）。
2. 在 **豆包工作** 中选择 `1688-competitor-analysis` 技能，输入商品关键词（例如：`帮我分析一下 防滑拖鞋`）。
3. 豆包工作会自动执行：
   - **Step 1**：运行 `node scripts/fetch_1688.js "<关键词>"`，连接 `ego (lite)` 搜索并尝试触发插件「导出表格」；若插件未自动落盘，则自动提取当前搜索页商品卡片生成 `output/<关键词>_fallback.csv`。
   - **Step 2**：运行 `python scripts/analyze_table.py "<表格路径>"`，精确计算均价、中位数、销量 Top 10、复购率、服务标签覆盖率与高频关键词。
   - **Step 3**：基于统计结果输出《1688 竞品分析报告》。

> **提示**：如果需要**发货地/产业带、48h 揽收率、综合服务分、年销量**等 30 列深度数据，可在 `ego (lite)` 搜索结果页手动点击一次插件条的「导出表格」生成 `.xlsx`，再让豆包工作直接分析该 `.xlsx` 文件。

---

## 常见问题排查

1. **PowerShell 报错 `无法加载文件 npm.ps1，因为在此系统上禁止运行脚本`**
   - 改用 `npm.cmd` 和 `npx.cmd` 执行命令即可。
2. **报错 `ECONNREFUSED 127.0.0.1:9222`**
   - 说明当前打开的 `ego (lite)` 没有带 `--remote-debugging-port=9222` 启动。请完全退出所有 `ego (lite)` 窗口（含托盘图标），再用修改后的桌面快捷方式启动。
3. **搜索后提示需要登录或人机验证**
   - 直接在桌面的 `ego (lite)` 窗口中手动完成登录或滑块验证，脚本不会绕过任何平台验证机制。
4. **打开后发现没有「1688官方采购助手」插件**
   - 检查快捷方式 `--profile-directory` 是否指向了正确的用户配置目录（例如 `Profile 1` 而不是 `Default`）。
