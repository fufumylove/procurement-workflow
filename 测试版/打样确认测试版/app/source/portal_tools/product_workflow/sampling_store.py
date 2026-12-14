"""Isolated sampling records, immutable supporting files and QA reminders."""
from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from .sampling_flow import ROLES, ledger_apply, ledger_forms
from .sampling_flow_v3 import upgrade_v2
from .sampling_people import DEPARTMENT_NAMES, ROLE_DEPARTMENTS
from .sampling_versions import CURRENT_VERSION, RULES, rules_for, version_of
from .service import Rejected, now, uid
from .store import encode


SCHEMA = """
CREATE TABLE IF NOT EXISTS cases(
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS case_cards(
    case_id TEXT PRIMARY KEY REFERENCES cases(id), body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS members(
    case_id TEXT NOT NULL REFERENCES cases(id), user_id INTEGER NOT NULL,
    PRIMARY KEY(case_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
CREATE TABLE IF NOT EXISTS history(
    id INTEGER PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id),
    actor_id INTEGER NOT NULL, action TEXT NOT NULL, payload TEXT NOT NULL, created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_case ON history(case_id, id);
CREATE TABLE IF NOT EXISTS files(
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id),
    name TEXT NOT NULL, content BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders(
    case_id TEXT NOT NULL REFERENCES cases(id), kind TEXT NOT NULL, expires_on TEXT NOT NULL,
    user_id INTEGER NOT NULL, due_on TEXT NOT NULL, issued_on TEXT,
    PRIMARY KEY(case_id, kind, expires_on)
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(due_on) WHERE issued_on IS NULL;
CREATE INDEX IF NOT EXISTS reminders_user ON reminders(user_id);
CREATE TABLE IF NOT EXISTS create_receipts(
    user_id INTEGER NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    case_id TEXT NOT NULL REFERENCES cases(id), PRIMARY KEY(user_id,request_id)
);
"""
# 2: dashboard cards.  3: QC is no longer a case handler (the shared signed-sample ledger replaces the duty).
# 4: every V2 case moves onto the V3 steps (11 December walkthroughs).
SCHEMA_VERSION = 4
IMAGE_KIND = "sample_image"


def local_day():
    return datetime.now(ZoneInfo("Asia/Shanghai")).date()


def _join(label, text):
    # 「我方 QA 只能…」：名称以英文或数字结尾时和后面的汉字之间空一格
    return label + (" " if label[-1:].isascii() and label[-1:].isalnum() else "") + text


def can_manage(case, actor):
    """Deleting, restoring and changing handlers belong to the case's 业务部门 handler and to admins."""
    return actor.get("role") == "admin" or case["roles"].get("business") == actor["id"]


def _save_card(db, case_id, case):
    # The dashboard can grow without reading every case's evidence and loan history.
    card = {key: case[key] for key in ("title", "style", "customer", "roles", "status")}
    if case.get("deleted"):
        card["deleted"] = case["deleted"]
    card["workflow_version"] = version_of(case)
    flow = rules_for(case)
    card["tasks"] = {
        key: {name: task[name] for name in ("role", "label", "status")}
        for key, task in case["tasks"].items() if task["status"] in ("ready", "active")
    }
    card["actions_by_user"] = {} if case.get("deleted") else {
        str(user_id): [{"key": action["key"], "label": action["label"]}
                       for action in flow.available_actions(case, user_id)]
        for user_id in set(case["roles"].values())
    }
    db.execute("INSERT OR REPLACE INTO case_cards(case_id,body) VALUES(?,?)", (case_id, encode(card)))


def _set_members(db, case_id, case):
    db.execute("DELETE FROM members WHERE case_id=?", (case_id,))
    db.executemany("INSERT INTO members VALUES(?,?)", [(case_id, user_id) for user_id in set(case["roles"].values())])


def ledger_item(case, *, borrower="", can_register=False, can_open=False):
    """One stocked signed sample in the 签样库: round, batch, stock, expiry and every loan."""
    stock = case["tasks"]["stock"]["data"]
    bought = case["tasks"].get("buy_signed", {}).get("data", {})
    if "batch1" in bought:  # 第二轮走查前分两批采购的签样：按「批号 · 件数」逐条列出
        batches = [{"batch": bought["batch1"], "quantity": bought.get("qty1")},
                   {"batch": bought["batch2"], "quantity": bought.get("qty2")}]
    elif bought.get("batch"):
        batches = [{"batch": bought["batch"], "quantity": bought.get("quantity")}]
    else:
        batches = []
    issued = sum(loan["quantity"] for loan in case["loans"] if not loan["returned_on"])
    return {
        "id": case["id"], "revision": case["revision"], "title": case["title"],
        "style": case.get("style", ""), "customer": case.get("customer", ""), "status": case["status"],
        "round": bought.get("signed_round", 1), "batches": batches,
        "stock": {"location": stock.get("stock_location", ""), "quantity": stock.get("quantity", 0),
                  "date": stock.get("stock_date", "")},
        "available": max(0, stock.get("quantity", 0) - issued), "lent": issued,
        "expiries": case.get("expiries", {}),
        "loans": case["loans"],
        "can_open": can_open,
        "actions": ledger_forms(case, borrower) if can_register else [],
    }


class SamplingStore:
    def __init__(self, workflow_root):
        self.path = Path(workflow_root) / "sampling" / "sampling.db"

    @contextmanager
    def connect(self, *, write=False):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=30)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            if db.execute("PRAGMA user_version").fetchone()[0] < SCHEMA_VERSION:
                self._migrate(db)
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def _migrate(db):
        db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
        version = db.execute("PRAGMA user_version").fetchone()[0]  # another process may have finished first
        if version < 2:
            missing = db.execute("""
                SELECT id,body FROM cases
                WHERE NOT EXISTS(SELECT 1 FROM case_cards WHERE case_id=cases.id)
            """).fetchall()
            for row in missing:
                _save_card(db, row["id"], json.loads(row["body"]))
        if version < 3:
            # QC now works from the shared ledger: drop the duty from every case, keep its loans and history.
            for row in db.execute("SELECT id,body FROM cases").fetchall():
                case = json.loads(row["body"])
                if "qc" not in case.get("roles", {}):
                    continue
                case["roles"].pop("qc")
                try:
                    _save_card(db, row["id"], case)
                except Rejected:
                    continue  # a flow version this build cannot read stays untouched
                db.execute("UPDATE cases SET body=? WHERE id=?", (encode(case), row["id"]))
                _set_members(db, row["id"], case)
        if version < 4:
            # The walkthrough steps (V3) replace V2: move each V2 case once; finished records stay as they are.
            for row in db.execute("SELECT id,body FROM cases").fetchall():
                case = json.loads(row["body"])
                if case.get("workflow_version") != 2:
                    continue
                upgrade_v2(case)
                _save_card(db, row["id"], case)
                db.execute("UPDATE cases SET body=? WHERE id=?", (encode(case), row["id"]))
        db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        db.commit()

    @staticmethod
    def _load(db, case_id, actor):
        row = db.execute("SELECT * FROM cases WHERE id=?", (case_id,)).fetchone()
        if row:
            case = json.loads(row["body"])
            if actor.get("role") == "admin" or actor["id"] in case["roles"].values():
                return case | {"id": row["id"], "revision": row["revision"]}
        raise Rejected("找不到打样单。", 404)

    @staticmethod
    def _event(db, case_id, actor_id, action, payload, created):
        db.execute(
            "INSERT INTO history(case_id,actor_id,action,payload,created) VALUES(?,?,?,?,?)",
            (case_id, actor_id, action, encode(payload), created),
        )

    @staticmethod
    def _reminders(db, user_id, case_id=None):
        # Reminders of a deleted case come back with it when it is restored.
        rows = db.execute("""
            SELECT r.case_id, json_extract(c.body,'$.title') AS title, r.kind,
                   r.expires_on, r.due_on, r.issued_on
              FROM reminders r JOIN case_cards c ON c.case_id=r.case_id
             WHERE r.user_id=? AND r.issued_on IS NOT NULL AND (? IS NULL OR r.case_id=?)
               AND json_extract(c.body,'$.deleted') IS NULL
             ORDER BY r.expires_on, r.case_id, r.kind
        """, (user_id, case_id, case_id))
        return [dict(row) for row in rows]

    @staticmethod
    def _check_handlers(roles, pools):
        if len(set(roles.values())) != len(roles):
            raise Rejected("同一个人不能同时担任两个岗位，请为每个岗位选不同的人。")
        for role, user_id in roles.items():
            if user_id not in pools.get(role, ()):
                department = DEPARTMENT_NAMES[ROLE_DEPARTMENTS[role]]
                raise Rejected(_join(ROLES[role], f"只能从{department}部门的同事里选，请重新选择。"))

    def case_version(self, case_id, actor):
        with self.connect() as db:
            return version_of(self._load(db, case_id, actor))

    def overview(self, actor):
        refresh_reminders(self.path.parent.parent)
        with self.connect() as db:
            rows = db.execute("""
                SELECT c.id, c.revision, cards.body FROM cases c JOIN case_cards cards ON c.id=cards.case_id
                 WHERE ? OR EXISTS(SELECT 1 FROM members m WHERE m.case_id=c.id AND m.user_id=?)
                 ORDER BY c.rowid DESC
            """, (actor.get("role") == "admin", actor["id"]))
            cases = []
            for row in rows:
                card = json.loads(row["body"])
                card["workflow_version"] = version_of(card)
                actions = card.pop("actions_by_user").get(str(actor["id"]), [])
                cases.append(card | {"id": row["id"], "revision": row["revision"], "available_actions": actions,
                                     "can_manage": can_manage(card, actor)})
            return cases, self._reminders(db, actor["id"])

    def detail(self, case_id, actor):
        refresh_reminders(self.path.parent.parent)
        with self.connect() as db:
            case = self._load(db, case_id, actor)
            rows = db.execute("""
                SELECT actor_id,action,payload,created FROM history
                WHERE case_id=? ORDER BY id DESC
            """, (case_id,))
            events = [dict(r) | {"payload": json.loads(r["payload"])} for r in rows]
            return case, events, self._reminders(db, actor["id"], case_id)

    def create(self, payload, actor, pools, request_id=None):
        fingerprint = encode(payload)
        with self.connect(write=True) as db:
            if request_id:
                receipt = db.execute(
                    "SELECT * FROM create_receipts WHERE user_id=? AND request_id=?",
                    (actor["id"], request_id)
                ).fetchone()
                if receipt:
                    if receipt["fingerprint"] != fingerprint:
                        raise Rejected("同一创建请求的内容已改变。", 409)
                    return self._load(db, receipt["case_id"], actor)
            case = RULES[CURRENT_VERSION].new_case(payload, actor["id"])
            case["workflow_version"] = CURRENT_VERSION
            self._check_handlers(case["roles"], pools)
            if actor.get("role") != "admin" and actor["id"] not in case["roles"].values():
                raise Rejected("创建人须担任本单的一个岗位。", 403)
            case_id = uid()
            created = now()
            case.update(created=created, updated=created)
            db.execute("INSERT INTO cases VALUES(?,1,?)", (case_id, encode(case)))
            _set_members(db, case_id, case)
            _save_card(db, case_id, case)
            self._event(db, case_id, actor["id"], "create", payload, created)
            if request_id:
                db.execute("INSERT INTO create_receipts VALUES(?,?,?,?)",
                           (actor["id"], request_id, fingerprint, case_id))
            return case | {"id": case_id, "revision": 1}

    def _update(self, case_id, actor, revision, action, payload, change, *,
                guard=None, loader=None, allow_deleted=False):
        with self.connect(write=True) as db:
            case = loader(db) if loader else self._load(db, case_id, actor)
            if guard:
                guard(case)
            if case.get("deleted") and not allow_deleted:
                raise Rejected("这张打样单已删除，请先恢复后再办理。", 409)
            if case.pop("revision") != revision:
                raise Rejected("打样单已更新，请刷新后重试。", 409)
            case.pop("id")
            change(db, case)
            created = now()
            case["updated"] = created
            db.execute("UPDATE cases SET body=?, revision=revision+1 WHERE id=?", (encode(case), case_id))
            _save_card(db, case_id, case)
            self._event(db, case_id, actor["id"], action, payload, created)
            for kind, expires in case.get("expiries", {}).items():
                if kind not in ("sample", "test") or not expires:
                    continue
                due = (date.fromisoformat(expires) - timedelta(days=45)).isoformat()
                db.execute("""
                    INSERT OR IGNORE INTO reminders(case_id,kind,expires_on,user_id,due_on)
                    VALUES(?,?,?,?,?)
                """, (case_id, kind, expires, case["roles"]["qa"], due))
            return case | {"id": case_id, "revision": revision + 1}

    def delete(self, case_id, actor, revision):
        """Soft delete: the case leaves the lists; history, files and reminders stay for a restore."""
        def guard(case):
            if not can_manage(case, actor):
                raise Rejected("只有本单业务部门经办人或管理员可以删除打样单。", 403)

        def change(db, case):
            if case.get("deleted"):
                raise Rejected("这张打样单已经删除了。", 409)
            case["deleted"] = {"at": now(), "by": actor["id"]}

        return self._update(case_id, actor, revision, "delete", {}, change, guard=guard, allow_deleted=True)

    def restore(self, case_id, actor, revision):
        def guard(case):
            if not can_manage(case, actor):
                raise Rejected("只有本单业务部门经办人或管理员可以恢复打样单。", 403)

        def change(db, case):
            if not case.pop("deleted", None):
                raise Rejected("这张打样单没有被删除。", 409)

        return self._update(case_id, actor, revision, "restore", {}, change, guard=guard, allow_deleted=True)

    def batch(self, op, items, actor):
        """Apply one list operation case by case; each case succeeds or fails on its own."""
        handler = {"delete": self.delete, "restore": self.restore}[op]
        results = []
        for case_id, revision in items:
            try:
                case = handler(case_id, actor, revision)
                results.append({"id": case_id, "ok": True, "revision": case["revision"]})
            except Rejected as exc:
                results.append({"id": case_id, "ok": False, "status": exc.status, "error": str(exc)})
        return results

    def reassign(self, case_id, actor, revision, role, user_id, pools):
        """Hand one duty to another colleague: open steps and reminders move, finished records keep their actor."""
        if role not in ROLES:
            raise Rejected("请选择要更换经办人的岗位。")
        if type(user_id) is not int or user_id <= 0:
            raise Rejected("请选择新的经办人。")
        moved = {"role": role, "to": user_id}

        def guard(case):
            if not can_manage(case, actor):
                raise Rejected("只有本单业务部门经办人或管理员可以更换经办人。", 403)

        def change(db, case):
            old = case["roles"].get(role)
            if user_id == old:
                raise Rejected("新经办人和原经办人是同一个人。")
            if user_id in {holder for other, holder in case["roles"].items() if other != role}:
                raise Rejected("同一个人不能同时担任两个岗位，请选择其他人。")
            if user_id not in pools.get(role, ()):
                department = DEPARTMENT_NAMES[ROLE_DEPARTMENTS[role]]
                raise Rejected(_join(ROLES[role], f"只能从{department}部门的同事里选，请重新选择。"))
            case["roles"][role] = user_id
            _set_members(db, case_id, case)
            if role == "qa" and old is not None:
                db.execute("UPDATE reminders SET user_id=? WHERE case_id=? AND user_id=?", (user_id, case_id, old))
            moved["from"] = old

        return self._update(case_id, actor, revision, "reassign", moved, change, guard=guard)

    def apply(self, case_id, actor, revision, action, payload):
        def change(db, case):
            rules_for(case).apply(case, action, payload, actor["id"])

        return self._update(case_id, actor, revision, action, payload, change)

    def upload(self, case_id, actor, revision, kind, name, content):
        info = {"id": uid(), "kind": kind, "name": name, "size": len(content),
                "uploader_id": actor["id"], "created": now()}

        def change(db, case):
            if kind == IMAGE_KIND:
                if not can_manage(case, actor):
                    raise Rejected("只有本单业务部门经办人或管理员可以上传样品图片。", 403)
            elif not rules_for(case).can_upload(case, kind, actor["id"]):
                raise Rejected("当前岗位或步骤不能上传这类资料。", 403)
            db.execute("INSERT INTO files VALUES(?,?,?,?)", (info["id"], case_id, name, content))
            case["attachments"].append(info)

        return self._update(case_id, actor, revision, "upload", info, change)

    def download(self, case_id, actor, file_id):
        with self.connect() as db:
            self._load(db, case_id, actor)
            row = db.execute("SELECT name,content FROM files WHERE case_id=? AND id=?",
                             (case_id, file_id)).fetchone()
            if not row:
                raise Rejected("找不到这份资料。", 404)
            return row["name"], row["content"]

    def ledger(self, actor, *, can_register):
        """签样库: every stocked signed sample of every case that is not deleted, newest case first.
        Everyone may look; can_open says whether this person may open the case itself."""
        borrower = actor.get("display_name") or actor.get("username") or ""
        with self.connect() as db:
            rows = db.execute("""
                SELECT id, revision, body FROM cases
                 WHERE json_extract(body,'$.tasks.qc.status')='active' AND json_extract(body,'$.deleted') IS NULL
                 ORDER BY rowid DESC
            """).fetchall()
        items = []
        for row in rows:
            case = json.loads(row["body"]) | {"id": row["id"], "revision": row["revision"]}
            opens = actor.get("role") == "admin" or actor["id"] in case["roles"].values()
            items.append(ledger_item(case, borrower=borrower, can_register=can_register, can_open=opens))
        return items

    def ledger_apply(self, case_id, actor, revision, action, payload):
        """A QC loan or return. QC are not case members, so the case is found through the ledger instead."""
        def load(db):
            row = db.execute("SELECT * FROM cases WHERE id=?", (case_id,)).fetchone()
            case = json.loads(row["body"]) if row else None
            if not case or case.get("deleted") or case["tasks"].get("qc", {}).get("status") != "active":
                raise Rejected("签样台账里找不到这份签样，可能还没入库或已被删除。", 404)
            return case | {"id": row["id"], "revision": row["revision"]}

        def change(db, case):
            ledger_apply(case, action, payload, actor["id"])

        return self._update(case_id, actor, revision, action, payload, change, loader=load)


def refresh_reminders(workflow_root, *, today=None):
    """Issue each scheduled in-app QA notice once, including after a workstation restart."""
    store = SamplingStore(workflow_root)
    if not store.path.is_file():
        return 0
    day = (today or local_day()).isoformat()
    with store.connect() as db:
        due = db.execute("SELECT 1 FROM reminders WHERE issued_on IS NULL AND due_on<=? LIMIT 1", (day,)).fetchone()
    if due is None:
        return 0
    with store.connect(write=True) as db:
        return db.execute("""
            UPDATE reminders SET issued_on=? WHERE issued_on IS NULL AND due_on<=?
        """, (day, day)).rowcount


def qa_reminders(workflow_root, user_id):
    store = SamplingStore(workflow_root)
    if not store.path.is_file():
        return []
    refresh_reminders(workflow_root)
    with store.connect() as db:
        return store._reminders(db, user_id)
