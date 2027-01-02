# ihub 插件图标设计规范（B1 · 矿彩印章体系）

本文档定义 ihub 插件（包括官方内置插件与第三方插件）的**应用图标契约**与**统一视觉规范**。宿主界面统一使用**彩色品牌图标 `app_icon`** 展示插件身份，`icon` 仅作为兼容回退与命令行提示符号；两者在深色（松烟墨 `#1A1B1E`）与浅色（棉纸 `#F6F3EC`）两套主题下都需保持秩序感与高辨识度。

---

## 1. 图标契约：彩色品牌图标为主（`app_icon` 优先）

宿主 UI 在展示**插件应用本身**时统一优先渲染彩色品牌图标 `app_icon`，不再在侧栏/下拉/列表里混用黑白线稿与彩色图标：

| 字段 | 职责 | 渲染场景 | 格式要求 |
| --- | --- | --- | --- |
| `app_icon`（主图标） | **彩色品牌应用图标**（矿彩印章方砖） | 启动器应用列表（16px）、工作台顶部应用切换下拉（15px）、设置 → 插件列表（16px）、信息墙 1×1 磁贴（26–28px）、启动器舞台标题、桌面文件夹缩略图 | 插件目录内相对路径（推荐 `"icon.svg"`）、`https://` 或 `data:` URL |
| `icon`（兼容回退） | **单色语义符号**（16px 线稿） | CLI 命令条目（如 `ihub zdic …` 行）、未提供 `app_icon` 时的兜底回退、极个别纯命令提示 | ihub 内置词表名（如 `"sun"`、`"chartLine"`、`"zdic"`） |

> **宿主前端取值规则**：展示插件时统一按 `tool.app_icon || tool.icon` 传给 `ToolIcon` 渲染——`app_icon` 存在即显示彩色图片；图片加载失败或缺失时自动回退到 `icon` 单色符号，最终兜底为通用 `plugin` 插头图标。  
> **不要把界面控件图标与插件图标混淆**：顶栏的应用网格入口、搜索/启动器、深浅色切换、齿轮设置等属于宿主的**动作控件**，继续使用单色 `currentColor` 图标以衬托彩色应用图标，不随本次规则改为彩色。

### 后端解析与降级链（`/api/tools` 中的 `app_icon` 字段）

宿主后端在扫描插件时按以下优先级解析 `app_icon`：

1. `manifest.json` 显式声明了 `app_icon`：
   - 若为 `https://`、`http://` 或 `data:` URL，原样透传；
   - 若为插件目录内安全相对路径（如 `"icon.svg"` 或 `"assets/icon.svg"`，仅允许 `.svg` / `.png` / `.webp` / `.jpg` / `.jpeg`，禁止 `..` 或隐藏路径），文件存在时映射为 `/plugins/<id>/icon`。
2. `manifest.json` 省略 `app_icon`，但插件根目录存在 `icon.svg`：**自动发现**并映射为 `/plugins/<id>/icon`。
3. 内置插件若声明了内嵌品牌图标（`builtinAppIcon`），同样映射为 `/plugins/<id>/icon`。
4. 以上均不存在时，`app_icon` 返回空字符串，前端自动使用 `icon` 单色线稿兜底。

### `manifest.json` 示例

```json
{
  "id": "weather",
  "version": "0.1.0",
  "name": { "en": "Weather", "zh-CN": "天气" },
  "description": { "en": "Local weather & forecast", "zh-CN": "本地天气与预报" },
  "app_icon": "icon.svg",
  "icon": "sun"
}
```

> `app_icon` 是插件的主视觉身份，**强烈建议提供**；若根目录已有 `icon.svg`，`app_icon` 字段也可省略（自动发现），但仍推荐显式写出便于校验脚本与第三方索引识别。`icon` 字段保留作回退和命令行提示，向后兼容老插件无需删除。

---

## 2. 视觉规范：Ink & Coin 矿彩印章体系（B1）

设计语言直接延续 ihub 主图标（「极简 i 印章」：钢笔蓝底 `#1C3B57` + 棉纸白 `#F6F3EC` + 黄铜金点睛），采用**中深低饱和矿彩底板 + 棉纸白实心几何图形**，同时适配深浅双主题。

### 2.1 画布与底板几何

- **格式**：纯矢量 SVG（优先于 PNG，单文件建议 `< 2 KB`，上限 `64 KB`）。
- **视口**：`viewBox="0 0 64 64"`，不写死外部像素宽高或设为 `width="64" height="64"`。
- **底板**：
  - 位置与尺寸：`x="2" y="2" width="60" height="60" rx="14"`
  - 内描边高光：`stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1"`（让深色底板在 `#1A1B1E` 背景上边缘清晰，在 `#F6F3EC` 浅色背景上不显厚重）。
  - 可选极弱纵向微渐变（顶亮底暗 4%–6%），**禁止**高光玻璃拟物、霓虹外发光、大面积投影。
- **安全区**：核心图形严格落在 `x: 14..50, y: 14..50`（中心 `36×36`）以内，四周保留 `14px` 视觉呼吸边距。

### 2.2 官方推荐矿彩底板色盘

所有底板明度收敛在 **L 24%–34%**、饱和度收敛在 **S 35%–52%**，保证与棉纸白前景的对比度 ≥ 6:1，且在深浅双主题下都能独立站稳：

| 色名 | Hex | 推荐点睛色 | 适用插件领域 |
| --- | --- | --- | --- |
| 钢笔蓝 Ink Blue | `#1C3B57` | 黄铜金 `#E5B557` | 系统核心、书签、知识检索 |
| 晴空靛 Sky Indigo | `#234B6E` | 暖阳金 `#F0BD5E` | 天气、地理、出行 |
| 翡翠松 Pine Jade | `#1E4D40` | 浅松绿 `#7DD3A8` | 行情、本机体检、健康监控 |
| 印章朱 Seal Vermilion | `#7A2E2A` | 暖杏金 `#F0C27B` | 词典、文献、阅读、印鉴 |
| 绛紫梅 Plum Wine | `#562B47` | 玫瑰金 `#E8A8B8` | 音乐、播客、影音娱乐 |
| 琥珀褐 Amber Umber | `#6B4A1E` | 黄铜金 `#F0C362` | 算力账本、财务、统计 |
| 暖赭黄 Ochre Gold | `#755723` | 浅柠黄 `#F5D67B` | 便签、提醒、待办 |
| 珊瑚陶 Terracotta | `#7D3F32` | 暖杏 `#F2B68D` | 壁纸、RSS、视觉/内容流 |
| 靛青灰 Slate Indigo | `#2C3E5C` | 雾蓝 `#9BB6CC` | 笔记、剪贴板、写作 |
| 苍松蓝 Teal Atlas | `#224854` | 浅青 `#7CCBD4` | 网络图谱、连接、代理 |
| 墨铁青 Steel Ink | `#2A404D` | 冰蓝 `#8CC4DF` | 开发拓扑、API/JSON、工具链 |
| 远山青 Moss Cyan | `#294A4A` | 薄荷绿 `#85D1BE` | Git 仓库、版本轨道 |
| 钛岩灰 Slate Iron | `#343D48` | 翡翠灯 `#6ED4A0` | 服务监控、磁盘挂载、基础设施 |
| 深松绿 Deep Pine | `#1F4A38` | 暖金 `#E8C16A` | AI Agent、自动化工作流 |

> 第三方插件可从上表直接选用，或自定义满足 `L ∈ [22%, 36%]`、`S ∈ [30%, 55%]` 的低饱和中深色。避免使用纯黑（`#000000`）、纯白（`#FFFFFF`）或高饱和荧光色作为底板。

### 2.3 前景图形原则

1. **主色统一用棉纸白 `#F6F3EC`**，次级层级可用 `fill-opacity="0.72"` 或与底板同族的浅色。
2. **用大块实心几何，不用 1px 细线稿**：
   - 在 `64×64` 画布上，实心块最小宽度 ≥ `4px`，若必须使用描边，`stroke-width` 至少为 `3.5`–`4.5`，确保缩小到 `16px` 列表尺寸、`28px` 磁贴尺寸时依然轮廓清晰、不糊不断线。
3. **点睛色克制**：每个图标最多使用 **1 处**高明度点睛色（如状态点、太阳、书签星、折线高点），面积控制在前景图形的 15%–25%。
4. **轮廓辨识度优先**：即使把图标去色成黑白剪影，也应能在一秒内区分不同插件——相邻插件尽量选用不同底板色，**不要只靠底板换色来区分图形**。

### 2.4 标准 SVG 模板

第三方插件可直接复制以下骨架，在 `<!-- 核心图形 -->` 内绘制内容：

```xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect x="2" y="2" width="60" height="60" rx="14" fill="#1C3B57" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1"/>
  <!-- 核心图形：落在 14..50 安全区内，主色 #F6F3EC，点睛色可选 -->
  <circle cx="32" cy="22" r="6" fill="#E5B557"/>
  <rect x="26" y="31" width="12" height="17" rx="4" fill="#F6F3EC"/>
</svg>
```

---

## 3. 兼容回退词表（`manifest.json` 的 `icon` 字段）

`icon` 不再作为插件列表的主图标，主要用于 CLI 命令行提示与缺少 `app_icon` 时的回退。建议从以下内置词表中选择（所有图形统一为 24 网格、1.75px 圆头描边、`currentColor` 着色）：

- **通用工具与内容**：`dashboard`、`clipboard`、`copy`、`memos`、`stickyNote`、`zdic`、`bookmark`、`rss`、`file`、`folder`、`link`、`image`、`music`、`sun`、`moon`、`palette`、`library`、`checkList`、`capsule`、`plugin`
- **金融与数据**：`chartLine`、`coins`、`activity`、`braces`
- **开发与网络基础设施**：`bot`、`topology`、`network`、`gitBranch`、`globe`、`server`、`rclone`、`terminal`、`sync`、`shield`、`stethoscope`、`broom`

> 不要把 `search`、`settings`、`home`、`close` 等宿主导航动作名用作插件的 `icon`，以免与宿主操作混淆。

---

## 4. 安全约束与发布前自检清单

服务端下发 `/plugins/<id>/icon` 时会附带 `X-Content-Type-Options: nosniff` 与严格 CSP（`default-src 'none'; style-src 'unsafe-inline'`），SVG 内任何脚本和外链资源都会被浏览器拦截。发布插件前请确认：

- [ ] 插件根目录提供彩色品牌图标 `icon.svg`，并在 `manifest.json` 中声明 `"app_icon": "icon.svg"`（启动器、顶部切换下拉与设置列表的主图标）。
- [ ] 建议填写内置词表内的 `icon` 作为回退与命令行提示（不与导航动作名冲突；未填时缺失兜底为通用 `plugin`）。
- [ ] SVG 仅包含基础矢量图形元素（`rect`、`circle`、`ellipse`、`path`、`polygon`、`g`、`defs`/`linearGradient`），**不含** `<script>`、事件属性（`onload` 等）、`<foreignObject>`、外链 `<image>` 或 `@import`。
- [ ] 文件体积 `< 4 KB`（建议 `< 2 KB`），且 `viewBox="0 0 64 64"`、底板圆角 `rx="14"`。
- [ ] 分别以 `16×16`（列表/下拉实尺寸）和 `28×28`（桌面磁贴实尺寸）在深色底 `#1A1B1E` 与浅色底 `#F6F3EC` 上预览，轮廓清晰、边缘不糊。
