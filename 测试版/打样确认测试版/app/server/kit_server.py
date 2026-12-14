"""打样确认 · 测试版：one double-click, one background process, seven people to test as.

Each person gets a port of their own on 127.0.0.1 (no login: the port already is that person), and a home
page links to all of them. Everything listens on this computer only and nothing here may reach the network.
All data is fictional and stays in the 测试数据 folder next to the launcher.

Usage: pythonw kit_server.py open | stop
"""
import json
import logging
import os
import secrets
import shutil
import socket
import sys
import threading
import time
import traceback
import webbrowser
import zoneinfo
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

SERVER = Path(__file__).resolve().parent
APP = SERVER.parent
KIT = APP.parent
DATA = Path(os.environ.get("SAMPLING_KIT_DATA") or KIT / "测试数据").resolve()
FILES = KIT / "测试用文件"
RUNNING = DATA / "running.json"
RUNLOG = DATA / "运行记录.log"
WORKFLOW = DATA / "product_workflow"
BASES = (19850, 19870, 19890, 29850, 39850, 45850)
HUB_OFFSET = 9
TITLE = "打样确认 · 测试版"
WINDOWS = os.name == "nt"

# Windows has no time zone database; the kit carries the one zone it needs.
zoneinfo.reset_tzpath(to=[str(APP / "tz")])
# The embedded Python ignores PYTHONPATH and does not add this folder by itself.
sys.path[:0] = [str(SERVER), str(APP / "source"), str(APP / "site")]


# ---------------------------------------------------------------- 小工具

def message(text, *, error=False):
    """A small dialog on Windows (pythonw has no console); plain text elsewhere."""
    if WINDOWS:
        import ctypes
        flags = (0x10 if error else 0x40) | 0x10000  # icon error / information, bring to front
        ctypes.windll.user32.MessageBoxW(None, text, TITLE, flags)
    else:
        print(text, flush=True)


LOG_LOCK = threading.Lock()


def log(line):
    with LOG_LOCK:
        try:
            with RUNLOG.open("a", encoding="utf-8") as out:
                out.write(datetime.now().strftime("%m-%d %H:%M:%S ") + line + "\n")
        except OSError:
            pass


class InstanceLock:
    """Held for the life of the server process; the system releases it when the process ends."""

    def __init__(self, path):
        self.path = path
        self.file = None

    def acquire(self):
        self.file = open(self.path, "a+b")
        try:
            if WINDOWS:
                import msvcrt
                self.file.seek(0)
                msvcrt.locking(self.file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.file.close()
            self.file = None
            return False
        return True


LOCAL = build_opener(ProxyHandler({}))  # never through a system proxy


def read_running():
    try:
        info = json.loads(RUNNING.read_text(encoding="utf-8"))
        return info if isinstance(info, dict) and isinstance(info.get("hub"), int) else None
    except (OSError, ValueError):
        return None


def health(info, timeout=2):
    try:
        with LOCAL.open(f"http://127.0.0.1:{info['hub']}/kit/health", timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
        return data if data.get("instance") == info.get("instance") else None
    except (OSError, ValueError, KeyError):
        return None


def home_url(info):
    return f"http://127.0.0.1:{info['hub']}/"


def open_browser(url):
    if os.environ.get("SAMPLING_KIT_NO_BROWSER"):
        print("浏览器地址：" + url, flush=True)
        return
    webbrowser.open(url)


def port_free(port):
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if WINDOWS:
            # Without this, Windows lets two programs share one port.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        probe.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        probe.close()


def choose_base(offsets):
    for base in BASES:
        if all(port_free(base + offset) for offset in offsets):
            return base
    raise RuntimeError("这台电脑上测试版要用的端口都被其他程序占用了，请重启电脑后再打开。")


# ---------------------------------------------------------------- 启动

def open_kit():
    DATA.mkdir(parents=True, exist_ok=True)
    lock = InstanceLock(DATA / ".lock")
    patience = 60
    while not lock.acquire():
        # Already running, or another double-click is starting it: show its page when it answers. One that is
        # still closing down lets go of the lock within seconds, and then this one starts as usual.
        info = read_running()
        if info and health(info):
            open_browser(home_url(info))
            return
        patience -= 1
        if not patience:
            message("打样测试版已经在运行，但没有响应。请重启电脑后再打开。", error=True)
            return
        time.sleep(0.5)
    try:
        serve(lock)
    except Exception:
        log("启动失败：\n" + traceback.format_exc())
        message("打样测试版没能打开。\n\n" + traceback.format_exc(limit=1).strip().splitlines()[-1]
                + "\n\n详细情况在「测试数据」文件夹里的「运行记录.log」，请发给把测试版给你的人。", error=True)


def stop_kit():
    info = read_running()
    if not info or not health(info):
        message("打样测试版现在没有在运行。")
        return
    request = Request(f"http://127.0.0.1:{info['hub']}/kit/stop", data=b"{}", method="POST",
                      headers={"X-Kit-Token": info["token"], "Content-Type": "application/json"})
    try:
        with LOCAL.open(request, timeout=5):
            pass
    except OSError:
        pass
    for _ in range(20):
        if not health(info, timeout=1):
            message("打样测试版已停止。办理记录保留在「测试数据」里，下次打开接着用。")
            return
        time.sleep(0.3)
    message("停止请求已发出，但程序还没退出。请稍等几秒；仍在运行时可重启电脑。", error=True)


class Kit:
    """State shared by the home page and the seven people's ports."""

    def __init__(self, base, token):
        self.base = base
        self.token = token
        self.instance = sha256(token.encode()).hexdigest()[:16]
        self.ready = threading.Event()
        self.stopping = threading.Event()
        self.problem = ""
        self.busy = threading.Lock()

    def url(self, offset, path="/"):
        return f"http://127.0.0.1:{self.base + offset}{path}"

    def hub(self, path="/"):
        return self.url(HUB_OFFSET, path)


def serve(lock):
    from werkzeug.serving import make_server

    from roles import ROLES

    # The workflow package ships DingTalk adapters; nothing in this copy may reach the network.
    connect = socket.socket.connect

    def loopback_only(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6) and address[0] not in ("127.0.0.1", "::1", "localhost"):
            raise RuntimeError("测试版不连接外部网络")
        return connect(sock, address)

    socket.socket.connect = loopback_only

    offsets = [role.offset for role in ROLES] + [HUB_OFFSET]
    kit = Kit(choose_base(offsets), secrets.token_urlsafe(24))
    servers, started = [], []
    try:
        servers.append(make_server("127.0.0.1", kit.base + HUB_OFFSET, hub_app(kit), threaded=True))
        for role in ROLES:
            servers.append(make_server("127.0.0.1", kit.base + role.offset, role_app(kit, role), threaded=True))
        for server in servers:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            started.append(server)
        info = {"pid": os.getpid(), "hub": kit.base + HUB_OFFSET, "base": kit.base, "token": kit.token,
                "instance": kit.instance, "started": datetime.now().isoformat(timespec="seconds")}
        RUNNING.write_text(json.dumps(info, ensure_ascii=False, indent=1), encoding="utf-8")
        log(f"测试版已打开：{home_url(info)}")
        open_browser(home_url(info))
        threading.Thread(target=prepare, args=(kit,), daemon=True).start()
        while not kit.stopping.wait(5):
            pass
    finally:
        # shutdown() waits for serve_forever to end, so only servers that began serving may be asked; all at once,
        # or closing eight of them one after another keeps a fresh double-click waiting.
        closing = [threading.Thread(target=server.shutdown, daemon=True) for server in started]
        for thread in closing:
            thread.start()
        for thread in closing:
            thread.join(5)
        for server in servers:
            server.server_close()
        if (read_running() or {}).get("instance") == kit.instance:
            RUNNING.unlink(missing_ok=True)
        log("测试版已停止。")


# ---------------------------------------------------------------- 演练数据

def prepare(kit):
    """Seed on the first run; a half-finished first run is moved aside and seeded again."""
    with kit.busy:
        try:
            marker = DATA / "seeded.json"
            if WORKFLOW.exists() and not marker.is_file():
                archive_data("未完成")
            from portal_tools.product_workflow.store import Store
            Store(WORKFLOW).initialize()
            seed()
            kit.problem = ""
        except Exception:
            kit.problem = "演练数据没有准备好。可以点「重新开始一轮」再试；还不行就把「测试数据」里的「运行记录.log」发给把测试版给你的人。"
            log("演练数据准备失败：\n" + traceback.format_exc())
        finally:
            kit.ready.set()


def seed():
    from portal_tools.product_workflow import sampling_store
    from seed_cases import ensure_examples
    original = sampling_store.sqlite3.connect

    def quick(*args, **kwargs):
        # Seeding writes many small steps; if it is cut off, the next start simply seeds again.
        db = original(*args, **kwargs)
        db.execute("PRAGMA synchronous=OFF")
        return db

    sampling_store.sqlite3.connect = quick
    try:
        started, first = time.time(), not (DATA / "seeded.json").is_file()
        record = ensure_examples(DATA, WORKFLOW, FILES)
        log(f"演练单已备好 {len(record['cases'])} 张（{time.time() - started:.1f} 秒）" if first else "接着用上次的办理记录")
    finally:
        sampling_store.sqlite3.connect = original


def archive_data(reason=""):
    target = DATA / "归档" / (datetime.now().strftime("%Y%m%d-%H%M%S") + (f"-{reason}" if reason else ""))
    target.mkdir(parents=True, exist_ok=True)
    for name in ("product_workflow", "seeded.json"):
        source = DATA / name
        for attempt in range(10):
            if not source.exists():
                break
            try:
                shutil.move(str(source), str(target / name))
                break
            except OSError:
                if attempt == 9:
                    raise
                time.sleep(0.5)  # a page request may still hold the database for a moment
    return target


def restart_round(kit):
    """Move this round's records to 归档 and seed twelve fresh drill cases."""
    with kit.busy:
        kit.ready.clear()
        time.sleep(0.8)
        try:
            archived = archive_data()
            log(f"重新开始一轮：原记录已移到 {archived.name}")
        except Exception:
            kit.problem = "原来的记录没能移走，可能还有页面在办理。请关掉其他打样页面后再点一次「重新开始一轮」。"
            log("重新开始失败：\n" + traceback.format_exc())
            kit.ready.set()
            return
    prepare(kit)


# ---------------------------------------------------------------- 页面

WAITING = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2">
<title>正在准备 · 打样测试版</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7fb;
color:#1b2b45;font:15px/1.7 system-ui,"Microsoft YaHei","PingFang SC",sans-serif}div{text-align:center}
i{display:block;width:34px;height:34px;margin:0 auto 14px;border:3px solid #cfdcf2;border-top-color:#2456d6;border-radius:50%;animation:s 1s linear infinite}
@keyframes s{to{transform:rotate(360deg)}}</style></head><body><div><i></i>正在准备演练数据，稍等几秒会自动打开…</div></body></html>"""

CHIP = """<style>#kit-chip{{position:fixed;right:18px;bottom:16px;z-index:50;background:#fff;border:1px solid #cddaf1;border-radius:999px;
padding:7px 14px;font:13px/1.4 system-ui,"Microsoft YaHei",sans-serif;color:#2456d6;text-decoration:none;box-shadow:0 4px 14px rgba(27,43,69,.12)}}
#kit-chip:hover{{background:#eef3fd}}@media print{{#kit-chip{{display:none}}}}</style>
<a id="kit-chip" href="{home}" target="kit-home">测试版 · 换个角色</a>"""

TITLE_SCRIPT = """<script>(()=>{{const p={prefix};const t=document.querySelector('title');
const fix=()=>{{if(!document.title.startsWith(p))document.title=p+document.title;}};
if(t)new MutationObserver(fix).observe(t,{{childList:true,characterData:true,subtree:true}});fix();}})();</script>"""


def spaced(before, name, after):
    """「以 QA1 打开」「以业务1 打开」：名字首尾是英文或数字时和相邻汉字之间空一格，中文不空。"""
    ascii_edge = lambda ch: ch.isascii() and ch.isalnum()
    return before + (" " if ascii_edge(name[0]) else "") + name + (" " if ascii_edge(name[-1]) else "") + after


def guard(request, abort):
    """This computer only, and no posts from other web pages."""
    if request.remote_addr not in ("127.0.0.1", "::1") or request.host.split(":")[0] not in ("127.0.0.1", "localhost"):
        abort(403)
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("Origin")
        if origin and origin != request.host_url.rstrip("/"):
            abort(403)


def session_key():
    # Stable for the life of the data folder, so open pages keep working after a restart.
    path = DATA / ".session-key"
    if not path.is_file():
        path.write_text(secrets.token_urlsafe(48), encoding="utf-8")
    return path.read_text(encoding="utf-8").strip()


def quiet_flask():
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    handler = logging.FileHandler(RUNLOG, encoding="utf-8")
    handler.setLevel(logging.ERROR)
    handler.setFormatter(logging.Formatter("%(asctime)s 程序报错 %(message)s", "%m-%d %H:%M:%S"))
    root = logging.getLogger()
    if not any(isinstance(h, logging.FileHandler) for h in root.handlers):
        root.addHandler(handler)


def record(person, request, response):
    """One readable line per page, submission or error, so a reported problem can be traced afterwards."""
    path, status = request.path, response.status_code
    api = path.startswith("/product-workflow/sampling/api/")
    error = (response.get_json(silent=True) or {}).get("error", "") if api and response.is_json else ""
    parts = path.split("/")
    case = parts[5][:6] if len(parts) > 5 else ""
    if request.method == "POST" and api:
        body = request.get_json(silent=True) or {}
        if path.endswith("/api/cases"):
            what = "新建打样单「" + str(body.get("title", "")) + "」"
        elif parts[-1] == "actions":
            what = f"办理 {body.get('action', '?')}（单 {case}）"
        elif parts[-1] == "files":
            upload = request.files.get("file")
            what = f"上传 {request.form.get('kind', '?')} {upload.filename if upload else ''}（单 {case}）"
        elif parts[-1] == "batch":
            what = f"批量{ {'delete': '删除', 'restore': '恢复'}.get(body.get('op'), '操作')} {len(body.get('items') or [])} 张"
        elif parts[-1] == "roles":
            what = f"更换经办人 {body.get('role', '?')} → {body.get('user_id', '?')}（单 {case}）"
        else:
            what = f"{ {'delete': '删除', 'restore': '恢复'}.get(parts[-1], parts[-1])}（单 {case}）"
    elif request.method == "GET" and response.mimetype == "text/html":
        what = "打开 " + request.full_path.rstrip("?")
    elif status >= 400:
        what = f"{request.method} {path}"
    else:
        return
    log(f"[{person}] {what}" + ("" if status < 400 else f" → {status} {error}".rstrip()))


def role_app(kit, role):
    from flask import Flask, Response, abort, redirect, request, send_from_directory

    from portal_tools.product_workflow.routes import create_blueprint
    from portal_tools.product_workflow.store import Store
    from roles import USERS

    actor = next(user for user in USERS if user["id"] == role.user_id)
    source = APP / "source"
    app = Flask("sampling_kit_" + role.key, static_folder=str(source / "static"),
                template_folder=str(source / "templates"))
    app.secret_key = session_key()
    app.config.update(SESSION_COOKIE_NAME=f"sampling_kit_{kit.base}_{role.key}", SESSION_COOKIE_SAMESITE="Strict",
                      MAX_CONTENT_LENGTH=21 * 1024 * 1024)
    quiet_flask()
    tail = (TITLE_SCRIPT.format(prefix=json.dumps(role.display_name + " · ", ensure_ascii=False))
            + CHIP.format(home=kit.hub())).encode("utf-8")

    @app.before_request
    def local_only():
        guard(request, abort)
        if not kit.ready.is_set() and not request.path.startswith("/static/"):
            if request.path.startswith("/product-workflow/sampling/api/"):
                return Response(json.dumps({"error": "演练数据正在准备，请稍等几秒再试。"}, ensure_ascii=False),
                                503, mimetype="application/json")
            return Response(WAITING, 503, mimetype="text/html")
        # The product workflow home is not part of this kit.
        if request.path.rstrip("/") == "/product-workflow":
            return redirect(kit.hub())
        return None

    @app.after_request
    def label_and_record(response):
        record(role.display_name, request, response)
        if response.mimetype == "text/html" and not response.direct_passthrough and not response.is_streamed:
            content = response.get_data()
            if b"</body>" in content:
                response.set_data(content.replace(b"</body>", tail + b"</body>", 1))
        return response

    app.register_blueprint(create_blueprint(Store(WORKFLOW), lambda: USERS, lambda: actor))

    @app.get("/")
    def index():
        return redirect(kit.hub())

    @app.get("/favicon.ico")
    def favicon():
        return send_from_directory(source / "static", "favicon.png")

    return app


# 和打样页面上的叫法一致（static/sampling.js 的 TITLES）；签样收到还没寄出时叫「寄出签样」
STEP_TITLES = {
    "notice": "登记打样通知", "buyer": "核对买手确认样", "spec": "提供 Spec 规格资料", "checklist": "编制 Checklist",
    "qa_sample": "制作并寄送 QA 样", "judge": "登记 QA 样判定", "our_test_qty": "提报测试样数量",
    "buy_test": "采购并交付测试样", "lab": "登记实验室测试", "test_decision": "判定测试样是否合格",
    "report": "接收实验室测试报告", "our_sign_qty": "确定签样数量", "buy_signed": "采购签样",
    "sign_receive": "接收采购签样", "archive": "DSS 归档核对", "client_result": "客户判定、寄回并收件",
    "validity": "登记签样及测试有效期", "stock": "签样收件入库",
}


def board(kit):
    """Each drill case with its open steps and whose turn it is."""
    from portal_tools.product_workflow.sampling_store import SamplingStore
    from roles import BY_KEY, ROLES, USERS

    people = {role.user_id: role for role in ROLES}
    marker = DATA / "seeded.json"
    seeded = json.loads(marker.read_text(encoding="utf-8")) if marker.is_file() else {"cases": []}
    notes = {item["id"]: item for item in seeded["cases"]}
    admin = next(user for user in USERS if user["role"] == "admin")
    cases, _ = SamplingStore(WORKFLOW).overview(admin)
    rows = []
    for case in sorted(cases, key=lambda c: (notes.get(c["id"], {}).get("key", "~"), c["title"])):
        steps = []
        for key, task in case["tasks"].items():
            if key == "reminder":
                continue
            if task["role"] == "qc":
                steps.append({"label": "领用 / 归还", "who": "QC1",
                              "url": kit.url(BY_KEY["qc"].offset, "/product-workflow/sampling?view=stock")})
                continue
            person = people.get(case["roles"].get(task["role"]))
            if person:
                label = "寄出签样" if key == "sign_receive" and task["status"] == "active" else STEP_TITLES.get(key, task["label"])
                steps.append({"label": label, "who": person.display_name,
                              "url": kit.url(person.offset, "/product-workflow/sampling/" + case["id"])})
        item = notes.get(case["id"], {})
        rows.append({"title": case["title"], "key": item.get("key", ""), "note": item.get("summary", "测试中新建的单"),
                     "archived": case["status"] == "archived", "deleted": bool(case.get("deleted")), "steps": steps})
    return rows


def hub_app(kit):
    from flask import Flask, abort, jsonify, render_template, request, send_from_directory

    from roles import ROLES

    app = Flask("sampling_kit_hub", static_folder=None, template_folder=str(SERVER))
    quiet_flask()
    version = (APP / "VERSION.txt").read_text(encoding="utf-8").strip() if (APP / "VERSION.txt").is_file() else ""

    @app.before_request
    def local_only():
        guard(request, abort)

    @app.after_request
    def no_store(response):
        response.headers["Cache-Control"] = "no-store"
        return response

    def allowed():
        if not secrets.compare_digest(request.headers.get("X-Kit-Token", ""), kit.token):
            abort(403)

    @app.get("/")
    def home():
        ready = kit.ready.is_set()
        people = [{"name": r.display_name, "duty": r.duty, "url": kit.url(r.offset, r.landing),
                   "label": spaced("以", r.display_name, "打开")} for r in ROLES]
        rows = []
        if ready and not kit.problem:
            try:
                rows = board(kit)
            except Exception:
                log("首页读取打样单失败：\n" + traceback.format_exc())
                kit.problem = "打样单暂时读不出来，刷新页面再试一次。"
        return render_template("home.html", ready=ready, problem=kit.problem, people=people, rows=rows,
                               token=kit.token, version=version, data=str(DATA), files=str(FILES))

    @app.get("/kit/health")
    def kit_health():
        return jsonify(kit="sampling", instance=kit.instance, ready=kit.ready.is_set(), problem=kit.problem)

    @app.post("/kit/stop")
    def kit_stop():
        allowed()
        threading.Timer(0.3, kit.stopping.set).start()
        return jsonify(ok=True)

    @app.post("/kit/restart")
    def kit_restart():
        allowed()
        if kit.busy.locked():
            return jsonify(error="正在准备数据，请稍等。"), 409
        threading.Thread(target=restart_round, args=(kit,), daemon=True).start()
        return jsonify(ok=True)

    @app.get("/favicon.ico")
    def favicon():
        return send_from_directory(APP / "source" / "static", "favicon.png")

    return app


def main():
    if sys.stdout is None or sys.stderr is None:  # pythonw has no console; keep stray output in the log
        DATA.mkdir(parents=True, exist_ok=True)
        stream = open(RUNLOG, "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or stream
        sys.stderr = sys.stderr or stream
    action = sys.argv[1] if len(sys.argv) > 1 else "open"
    try:
        {"open": open_kit, "stop": stop_kit}[action]()
    except KeyError:
        message("未知操作：" + action, error=True)
    except Exception:
        log("意外错误：\n" + traceback.format_exc())
        message("打样测试版没能打开。\n\n请先把整个文件夹放到桌面或 D 盘这类可以写入的位置，再双击「打开打样测试版」。\n\n"
                + traceback.format_exc(limit=1).strip().splitlines()[-1], error=True)


if __name__ == "__main__":
    main()
