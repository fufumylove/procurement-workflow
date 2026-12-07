# 单人功能分支 Git 工作流说明

> 适用范围：单人开发的 `codex/<task>` 功能分支，从建分支到 PR、上线的完整生命周期。
> 本文结合打样确认工作台（2026-12-01 ~ 12-07）的真实操作写成，命令可直接照抄。
> 环境：Windows 侧操作，git/SSH 在 Ubuntu 终端执行，靠 UNC 路径访问文件。

## 一、五条铁律

1. **分支从最新 main 起**，命名 `codex/<task>`，如 `codex/sampling-dev`。
2. **提交显式点名文件**，禁止 `git add -A` / `git add .`。仓库里有 19 个权限噪音文件（17 个 `deploy/*` + 2 个根目录脚本，mode 100755→100644，`numstat 0 0`），**永不入库**。
3. **可交付节点成对打标签**：改前 `vYYYY-MM-DD-pre-<slug>`（回退点）+ 完成 `vYYYY-MM-DD-<slug>`。
4. **push ≠ 上线**。单人开发者只负责推分支 + 开 PR；是否上线由 Jack 决定，走候选发布流程（见第六步）。
5. **提交前必查 `git diff --numstat`**：出现整文件级数字（如 324/322、722/721）= CRLF 换行符问题信号，先修复再提交。

## 二、环境准备与已知坑

| 项 | 事实 | 应对 |
|---|---|---|
| git/SSH 位置 | 在 WSL，Windows 侧 `wsl.exe` 被安全策略拦截 | 命令在 Ubuntu 终端执行；文件通过 UNC `\\wsl$\Ubuntu\home\violet\work\local-tools-portal` 读写 |
| git 配置 | `core.filemode=true`、`core.autocrlf=false`、`user.name=fufumylove`；Windows 全局有 `safe.directory` 指向 UNC | 文件权限变化会被 git 视为改动 → 产生噪音，见铁律 2 |
| gh 命令 | Windows 侧 `command not found`；WSL 有 `/usr/bin/gh` 但未验证 | PR 一律走 GitHub 网页，不依赖 gh |
| 权限噪音 | 19 个文件 mode 100755→100644，`numstat 0 0` | 永不 add；误暂存用 `git restore --staged <path>` |
| 工作习惯 | 先计划后执行 | 每步先看状态/验证命令，确认后再推进 |

## 三、标准流程六步

### 第 1 步：建分支

```bash
cd /home/violet/work/local-tools-portal
git switch main
git pull --ff-only origin main
git switch -c codex/<task>          # 如 codex/sampling-dev
git status -sb && git log -1 --oneline   # 验证：分支已建、基于最新 main
```

### 第 2 步：日常提交

```bash
git status --short                  # 先看有哪些改动
git diff --numstat                  # 必查：整文件级数字 = CRLF 信号
git add docs/path/a.md portal_tools/xxx.py   # 显式点名，不用 -A / .
git commit -m "打样工作台：对方QA步骤改由我方QA登记，五岗收敛为四岗"
git push -u origin codex/<task>
git status -sb && git log --oneline -5      # 验证
```

提交信息风格：中文为主，可选 conventional 前缀（如 `style(sampling): 收敛设计 token`、`fix(website): ...`）。本次项目两种混用，均可。

### 第 3 步：打标签（成对）

```bash
# 动手前打回退点
git tag -a v2026-12-03-pre-<slug> -m "<改动>前回退点"
git push origin v2026-12-03-pre-<slug>

# 完成并验证后打完成点
git tag -a v2026-12-03-<slug> -m "<改动>完成"
git push origin --tags
git tag -l "v2026-12-03*"           # 验证配对
```

真实案例：打样项目有 5 对 `v2026-12-03-pre-*` / `v2026-12-03-*`（back-button、design-token、ledger、anchor-facts、four-roles）。

### 第 4 步：同步 main（本地 main 原地快进 + merge）

```bash
git fetch origin
git rev-list --left-right --count main...origin/main   # 应为 0 N（纯落后）
git merge-base --is-ancestor main origin/main && echo "可快进" || echo "不可快进"
git branch -f main origin/main      # 原地快进，不切分支、不碰工作区

git tag -a v2026-12-07-pre-merge-main -m "合并main前回退点"
git merge origin/main -m "合并 main 最新代码到打样分支"
git log --oneline -4 && git status -sb
git push                            # 普通推送，不用 --force
git tag -a v2026-12-07-merged-main -m "已合并main最新代码"
git push origin --tags
```

**为什么 merge 不 rebase**：见第四节决策指南。

### 第 5 步：开 PR（网页）

1. 打开 `https://github.com/yingjiechen0510-ship-it/local-tools-portal` → **Pull requests** → **New pull request**
2. base 选 `main`，compare 选 `codex/<task>`
3. 确认 diff 只有本分支的提交，不含 main 的提交
4. 合并方式选 **Merge commit**，**不要 Squash**——Squash 会把 11 个提交压成一个，让 pre/final 标签配对失去意义

### 第 6 步：上线交接

**推分支 + 开 PR 之后，单人的活就结束了。** 上线由 Jack 决定，走候选发布流程：

```bash
python3 deploy/update_from_runtime.py --candidate-root <候选目录> --dry-run
python3 deploy/update_from_runtime.py --candidate-root <候选目录>
python3 deploy/update_from_runtime.py --status <发布编号>
```

- 唯一日常发布入口见 `docs/runtime_maintenance.md`
- `promote_release.sh` 在远端做部署锁 + 预检 + 原子切换，断线后用 `--status` 查状态，不要重复发布
- 本地开发：`deploy/run_development.py` 默认 8876 端口（占用则 8877），数据写 `.runtime/development/`
- 改 `.py` 要重启服务；改 `.js/.css` 只需浏览器 Ctrl+F5

## 四、决策指南：merge vs rebase

> **真实案例**：12-07 时打样分支相对 main 领先 11 / 落后 84。分叉以来两边改动文件零交集（main 改了 166 个，打样改了 14 个，main 侧从未碰过任何打样路径）。即便如此，仍选 **merge 而非 rebase**：rebase 会改写 11 个已推送提交的 hash，导致 10 个 pre/final 标签配对失效，且需要强推远端；merge 保住全部历史与标签，只多一个 merge commit。结果是 `28d092b`，push 成功，配对标签 `v2026-12-07-pre-merge-main` / `v2026-12-07-merged-main`。

**判断口诀**：
- 已推送 **或** 已打标签 → 只 merge，不 rebase、不强推
- 仅本地未推送且无标签 → 可 rebase 求线性历史
- 分叉但改动文件零交集 → merge 安全且可读，不必追求线性

## 五、问题排查速查表

| 症状 | 判断依据 | 处理 |
|---|---|---|
| CRLF 整文件变更 | `numstat` 出现 324/322、722/721 级数字 | Python 二进制替换回 LF，显式列文件，改后复查 numstat（见下） |
| 权限噪音 | `status` 有 M 但 `numstat 0 0`，`mode 100755→100644` | 19 个文件永不 add；误暂存用 `git restore --staged <path>` |
| 分叉落后多 | `rev-list --left-right --count main...HEAD` 得 11/84 | 只 merge，不 rebase、不强推 |
| merge 冲突 | merge 报 conflict | 解决后 `git add <冲突文件> && git merge --continue`，禁止 `add -A` |
| push 被拒 | non-fast-forward | `git fetch origin`，先 merge 远端分支再 push，禁止 `--force` |
| gh 不可用 | Windows `command not found` | 网页开 PR |

### CRLF 修复命令（提交前必用）

```python
from pathlib import Path
files = ["portal_tools/product_workflow/sampling_flow.py", "static/sampling.js"]  # 显式列出
for f in files:
    p = Path(f)
    p.write_bytes(p.read_bytes().replace(b"\r\n", b"\n"))
```

改完执行 `git diff --numstat`，确认从整文件级降到行级改动后再提交。

## 六、真实案例索引（打样项目 12-01 ~ 12-07）

| 时间 | 事件 | 要点 |
|---|---|---|
| 12-01 | 建 `codex/sampling-dev` | 从最新 main 起分支 |
| 12-02 | 早期标签 | `v2026-12-02-xxx` + `-done` |
| 12-03 | 5 对成对标签 | `v2026-12-03-pre-*` / `v2026-12-03-*`；五岗收敛四岗；设计 token 治理 |
| 12-03 前后 | CRLF 坑 | Windows 侧编辑把 10 个文件整体转 CRLF，diff 显示整文件重写，Python 二进制修复后提交 |
| 12-07 | 同步 main | `fetch` + `branch -f main origin/main` 原地快进 55 提交；`merge origin/main` 得 `28d092b`；push + 成对标签 |

## 七、相关文档

- `docs/runtime_maintenance.md`——唯一日常发布入口、候选发布流程
- `docs/developer_onboarding.md`——分支创建、PR 与合并门禁
- `docs/release_optimization.md`——按改动范围选测
- `docs/sampling_workstation_handoff.md`——打样工作台交接手册
