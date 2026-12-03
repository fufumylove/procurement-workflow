# 稳态收敛设计语言规范（打样确认工作台 / sampling）

> 版本：1.0　编写：2026-12-03　状态：批次 1 前端观感改动已应用
> 适用：`templates/sampling.html` 及其加载的 `static/sampling.css`、`static/product_workflow.css`

## 一、适用范围与设计原则

本规范约束打样确认工作台（案件台账、我的待办、到期提醒、案件详情五面板、办理弹窗、删除确认框）的视觉实现，目标是**色值几乎不动、把散落写法收敛到 token**。

1. **色值优先不变**：改引用方式而非颜色本身，避免验收时观看感突变。
2. **单一来源**：每个语义只有一个 token，禁止同义多值并存。
3. **组件引用语义 token**：组件规则中不得出现 HEX 值或 rem 单位。
4. **增量落地**：先定义 token，再逐步替换；未替换处保留原写法。
5. **两处同步**：仓库 `docs/` 与交接目录 `手册/` 的同名文档内容必须一致。

## 二、色板

| Token | HEX | 用途 | 示例 |
|---|---|---|---|
| `--primary` | `#206448` | 主按钮、链接、品牌 | 「确定」按钮 |
| `--primary-hover` | `#1a553c` | 主按钮悬停 | hover |
| `--primary-active` | `#164632` | 主按钮按下 | active |
| `--secondary` | `#327a75` | 辅色、焦点环、当前步骤 | 焦点环 |
| `--success` / `--success-soft` | `#2f7d4f` / `#e6efe8` | 成功反馈 | 已签样 |
| `--warning` / `--warning-soft` | `#a9761a` / `#fdf6e3` | 警告 | 有效期临近 |
| `--danger` / `--danger-soft` | `#a84d38` / `#fff0e8` | 危险、错误 | 删除按钮、校验失败 |
| `--info` / `--info-soft` | `#327a75` / `#e8f1f1` | 信息提示 | 办理说明 |
| `--ink-strong` | `#22352d` | 强文字 | 标题 |
| `--ink-medium` | `#536958` | 正文文字 | 卡片 meta |
| `--ink-weak` | `#718076` | 弱文字 | 辅助说明 |
| `--bg-page` | `#f4f6f3` | 页面背景 | body |
| `--bg-card` / `--surface` | `#fff` | 卡片/弹层背景 | .panel |
| `--border` | `#dce3dd` | 统一边框 | 1px solid |

区域/状态语义色（保留原有变量，不并入四语义色族）：`--green-deep/-line/-soft`、`--lead-line/-bg`、`--batch-bg`、`--nav-ink/-line/-hover`、`--meta-ink`、`--muted-green`、`--help-ink`、`--label-ink`、`--identity-ink`、`--confirm-ink`、`--danger-hover-bg/-line`。附件类型色：`--file-pdf:#b3392f`、`--file-xls:#217346`、`--file-txt:#4a6572`（识别色，非语义色）。

## 三、字阶

统一使用 **px**，不使用 rem；采样工作台不再依赖基础文件的 14px 根字号。

| Token | 字号 | 字重 | 行高 | 用途 |
|---|---|---|---|---|
| `--fs-h1` | 24px | 700 | 1.3 | 页面主标题 |
| `--fs-h2` | 18px | 600 | 1.4 | 区块标题 |
| `--fs-h3` | 15px | 600 | 1.45 | 面板标题 |
| `--fs-body` | 14px | 400 | 1.5 | 正文 |
| `--fs-small` | 13px | 400 | 1.5 | 辅助信息、meta、小按钮 |
| `--fs-caption` | 12px | 400 | 1.4 | 说明、徽章 |
| `--fs-metric` | 26px | 650 | 1.2 | 指标磁贴数字（桌面） |
| `--fs-metric-sm` | 20px | 650 | 1.2 | 指标磁贴数字（窄屏） |

字体栈：`Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`。

## 四、形状与空间

- **圆角** 4 档：`--radius-sm:4px`（标签/徽章）、`--radius-md:8px`（按钮/小控件）、`--radius-lg:12px`（卡片/面板）、`--radius-xl:16px`（弹层）。`50%` 仅用于时间线圆点等圆形装饰。
- **间距** 5 档：`--space-1:4px`、`--space-2:8px`、`--space-3:12px`、`--space-4:16px`、`--space-5:24px`。
- **边框**：统一 `1px solid var(--border)`；不同区域沿用各自边界色（如 `--lead-line`）。
- **阴影**：`--shadow-card:0 1px 2px rgba(32,100,72,.08)`（静态卡片）、`--shadow-card-hover:0 2px 8px rgba(32,100,72,.08)`（卡片悬停）、`--shadow-popover:0 2px 8px rgba(32,100,72,.12)`（弹层）。
- **焦点环**：`--focus-ring:0 0 0 2px rgba(50,122,117,.35)`（已登记，**尚未应用**，当前仍用 `:focus-visible` 的 outline 方案）。

## 五、组件视觉要点

- **按钮**：主按钮实心 `--primary`、次按钮白底描边、危险按钮 `--danger` 浅底；圆角 `--radius-md`；交互态用 primary 派生色；disabled 用 `opacity:.5`。
- **卡片**：白底、1px 边框、`--radius-lg`、内边距 16–20px；hover 换 `--shadow-card-hover` 与 `--green-line` 边框。
- **徽章**：`--radius-sm`、`--fs-caption`、语义浅底深字（completed 绿、in_progress 蓝、review 黄、overdue 红）。
- **表单**：1px 边框、`--radius-sm`、聚焦走统一焦点方案；错误提示用 `--danger-text`。
- **导航**：侧栏当前项浅绿胶囊；详情页锚点栏 sticky，active 用 `--green-soft` + `--green-deep`。
- **弹层**：dialog `--radius-xl`、`--shadow-popover`；遮罩 `rgba(24,60,43,.4)` + blur。
- **反馈**：notice 成功绿/错误红，严格使用四语义色族，不新造颜色。

## 六、落地状态

- **已应用**：token 定义、13 处圆角、12 处字号、阴影与附件类型色 token 化、`--danger-text` 统一为 `#a84d38`。
- **待应用**：焦点环改用 `--focus-ring`、间距 token 全量替换、`product_workflow.css` 的 `--green/--line/--muted` 别名统一、按钮交互态切 primary 派生色。

## 七、维护规则

**修改 token 的流程**：提出需求 → 确认是否影响色值（影响则需复核验收观感）→ 改 `:root` 定义 → 四档宽度（390/700/950/1440）截图核对 → 两处文档同步更新 → 更新「落地状态」章节。

**禁止事项**：
1. 组件规则里直接写 HEX 值或 rem。
2. 新增与既有语义重复的 token（如再造一个绿）。
3. 直接编辑压缩格式的 `product_workflow.css`（需先展开、单独处理、重新压缩并截图回归）。
4. 只更新仓库或交接目录其中一处文档。
