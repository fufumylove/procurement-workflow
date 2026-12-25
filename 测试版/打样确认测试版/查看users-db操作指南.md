# 查看 users.db 内容 — 操作指南

> 对象：本地开发库 `~/.runtime/development/auth/users.db`
> 全部命令在 **WSL 终端（Ubuntu）** 执行，不要用 Windows 的 Git Bash / PowerShell。
> 原因：Windows 挂载视图访问 WSL 里的 db 会报 `database is locked`；WSL 原生访问正常。

---

## 0. 先确认数据库可用（服务是否已停）

在 WSL 执行，能查出用户就说明没锁、可以查询：

```bash
cd ~/work/local-tools-portal
.venv/bin/python -c "
import sqlite3
c=sqlite3.connect('.runtime/development/auth/users.db', timeout=3)
print('可查询，用户数:', c.execute('SELECT COUNT(*) FROM users').fetchone()[0])
c.close()
"
```

- 若正常打印用户数 → 没锁，继续下面的步骤。
- 若报 `database is locked` → 说明还有服务/进程占着库，先停服再查：
  ```bash
  # 找到占用进程（若装有 fuser）
  fuser -v .runtime/development/auth/users.db
  # 或停掉开发服务后重试
  ```
  > 注：从 Windows 侧（Git Bash / PowerShell）经 `//wsl.localhost/...` 访问有时会误报 locked，
  > 但 WSL 原生访问正常——一切以 **WSL 里的结果为准**。

---

## 0b. 进入目录

```bash
cd ~/work/local-tools-portal/.runtime/development/auth
ls -la
```

你会看到 `users.db` 和一堆 `users.db.bak-*` 备份文件。

---

## 1. 基本查看（命令行 sqlite3）

如果系统装了 `sqlite3` 命令行工具，最直接：

```bash
# 查看所有表
sqlite3 users.db ".tables"

# 查看 users 表结构
sqlite3 users.db ".schema users"

# 查看所有用户（列模式，易读）
sqlite3 -header -column users.db "SELECT id, username, display_name, department_id, job_title, role, account_type, is_active FROM users ORDER BY id;"
```

如果提示 `sqlite3: command not found`（没装命令行工具），用下面的 **Python 方式**（项目自带 python 一定有 sqlite3 模块）。

---

## 2. Python 方式查看（推荐，项目自带解释器）

### 2.1 一次性查看所有用户

```bash
cd ~/work/local-tools-portal
.venv/bin/python -c "
import sqlite3
c = sqlite3.connect('.runtime/development/auth/users.db')
for r in c.execute('SELECT id,username,department_id,job_title,role,account_type,is_active FROM users ORDER BY id'):
    print(r)
c.close()
"
```

### 2.2 进入交互式 Python（可连续查询）

```bash
cd ~/work/local-tools-portal
.venv/bin/python
```

进入 `>>>` 提示符后：

```python
import sqlite3
c = sqlite3.connect('.runtime/development/auth/users.db')

# 所有表
c.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()

# users 表全部字段
[c[1] for c in c.execute("PRAGMA table_info(users)").fetchall()]

# 所有用户
for r in c.execute("SELECT id,username,department_id,job_title,role,account_type,is_active FROM users ORDER BY id"):
    print(r)
```

退出：`exit()` 或 Ctrl+D。

---

## 3. 常用查询（按目的）

以下 SQL 可直接放进上面 2.1 的 `c.execute("...")` 里。

### 3.1 只看四位测试岗位 + QC

```sql
SELECT id, username, department_id, job_title
FROM users
WHERE id IN (8,9,10,12,14)
ORDER BY id;
```

期望：业务(8,sales)、采购(9,purchase)、QC(10,job_title含QC)、QA(12,quality)、设计(14,design)。
（设计账号原为 id=11，2026-12-17 删除后重建为 id=14。）

### 3.2 按部门筛选（如查所有设计岗）

```sql
SELECT id, username, display_name, job_title
FROM users
WHERE department_id = 'design' AND is_active = 1;
```

### 3.3 查谁是 QC（系统识别逻辑：job_title 含 QC）

```sql
SELECT id, username, job_title
FROM users
WHERE UPPER(job_title) LIKE '%QC%';
```

> 说明：系统判断 QC 靠 `job_title` 含 "QC"（`is_qc()` 函数），**不是靠部门**。
> `department_catalog.py` 里没有独立 qc 部门。

### 3.4 查激活用户 / 停用用户

```sql
SELECT id, username, is_active FROM users WHERE is_active = 1;
SELECT id, username, is_active FROM users WHERE is_active = 0;
```

### 3.5 查访客账号及其过期时间

```sql
SELECT id, username, account_type, expires_at FROM users WHERE account_type = 'guest';
```

### 3.6 查最近登录

```sql
SELECT username, datetime(last_login_at, 'unixepoch') FROM users ORDER BY last_login_at DESC;
```

### 3.7 统计各岗位人数

```sql
SELECT role, COUNT(*) FROM users GROUP BY role;
SELECT department_id, COUNT(*) FROM users GROUP BY department_id;
```

---

## 4. 表结构参考

### users 表字段（17 个）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK | 用户 id |
| username | TEXT UNIQUE | 登录名（大小写不敏感） |
| display_name | TEXT | 显示名 |
| password_hash | TEXT | 密码哈希（别打印出来） |
| role | TEXT | admin / user |
| is_active | INTEGER | 1 启用 / 0 停用 |
| created_at | REAL | 创建时间戳 |
| updated_at | REAL | 更新时间戳 |
| last_login_at | REAL | 最后登录时间戳 |
| department_id | TEXT | 部门（sales/design/quality/purchase/data/finance/other） |
| job_title | TEXT | 岗位（含 "QC" 即为 QC） |
| dingtalk_mobile | TEXT | 钉钉手机号 |
| dingtalk_userid | TEXT | 钉钉 userid |
| dingtalk_unionid | TEXT | 钉钉 unionid |
| dingtalk_mention_name | TEXT | 钉钉@名 |
| account_type | TEXT | internal / guest（默认 internal） |
| expires_at | REAL | 访客过期时间戳 |

### 其它两张表

- `login_throttle`：登录限流记录
- `guest_tool_permissions`：访客可用工具权限（user_id + catalog_key）

查看它们：
```bash
sqlite3 users.db ".schema login_throttle"
sqlite3 users.db ".schema guest_tool_permissions"
```

---

## 5. 图形化查看（可选）

如果装了 DB Browser for SQLite 或 VS Code 的 SQLite 插件，可以直接打开 `users.db` 文件浏览。

⚠️ 但要注意：**服务运行时数据库被锁**，图形工具打开可能只读或报错。查看前最好先停服，或只看不写。

---

## 6. 注意事项

1. **别在主库被服务占用时写入**——服务跑着时查询一般可以，但写入会 `database is locked`；要改数据先停服。
2. **改前先备份**：`cp users.db users.db.bak-$(date +%Y%m%d)`
3. **时间戳字段**（created_at/updated_at/expires_at/last_login_at）是 Unix 秒，用 `datetime(字段, 'unixepoch')` 转成可读日期。
4. **部门合法值**见 `department_catalog.py`：sales / purchase / finance / data / quality / design / other。
5. QC 是共用角色，不占部门，靠 `job_title` 含 "QC" 识别。
