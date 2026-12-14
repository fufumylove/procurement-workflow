"""Business rules for the sampling lanes. Persistence and identity lookup live outside."""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
# The three handlers a case names. QC is no longer one of them: QC staff share the signed-sample
# ledger (ledger_forms / ledger_apply below) across every case whose samples are in stock.
ROLES = {"business": "业务部门", "qa": "我方 QA", "purchase": "采购跟单员"}
ROLE_LABELS = {**ROLES, "qc": "QC"}
# 旧单里仍可能出现 customer_qa 这个岗位/步骤 role；仅用于展示名容错，新单不再使用。
LEGACY_ROLES = {"customer_qa": "对方 QA（旧单）"}

# A field is defined once, both for form rendering and for server validation.
def field(key, label, type="text", *, required=True, **extra):
    return {"key": key, "label": label, "type": type, "required": required, **extra}


def doc(key, label):
    return field(key, label, "attachment", kind=key)


quantity = field("quantity", "数量", "number")
contact = field("contact", "对方 QA 联系人")
artwork = doc("artwork", "打样设计稿")
spec = doc("spec", "Spec 规格资料")
checklist = doc("checklist", "Checklist 检查清单")
report = doc("report", "实验室测试报告")
passed = field("decision", "判定结果", "select", options=[
    {"value": "pass", "label": "通过"}, {"value": "return", "label": "退回"},
])
feedback = field("feedback", "修改意见或未通过原因（退回时必填）", "textarea", required=False)
requirements = field("requirements", "客户测试要求（退回时必填）", "textarea", required=False)


def step(label, role, *fields):
    return {"label": label, "role": role, "fields": list(fields)}


STEPS = {
    "notice": step("打样通知", "business", artwork, quantity, field("due", "要求完成日期", "date"),
                   field("issuer", "采购签发人或通知单号", required=False),
                   field("instructions", "其他打样说明", "textarea", required=False)),
    "buyer": step("买手确认样", "business", field("style_check", "款式核对"), field("color_check", "颜色核对"),
                  field("spec_check", "规格及辅料核对"),
                  field("buyer_check", "买手确认记录", "attachment", kind="buyer_check", required=False)),
    "spec": step("提供 Spec", "purchase", spec),
    "checklist": step("编制 Checklist", "qa", checklist),
    "qa_sample": step("制作并寄送 QA 样", "qa", field("batch", "批次"), quantity, field("shipment", "寄送或交接记录")),
    "receive": step("接收 QA 样及随样资料", "qa", contact, field("receipt", "样品、Spec 和 Checklist 收件记录")),
    "judge": step("判定 QA 样是否合格", "qa", contact, passed, requirements, feedback),
    "customer_test_qty": step("提出测试样数量", "qa", contact, quantity),
    "our_test_qty": step("确认测试样数量", "qa", quantity),
    "buy_test": step("采购并交付测试样", "purchase", quantity, field("handover", "交给我方 QA 的交接记录")),
    "lab": step("对接实验室并进行测试", "qa", field("lab", "实验室"), field("test_date", "测试日期", "date"),
                field("test_record", "测试记录", "textarea")),
    "test_decision": step("判定测试是否通过", "qa", passed, feedback),
    "our_sign_qty": step("提出签样数量", "qa", quantity),
    "customer_sign_qty": step("确认签样数量", "qa", contact, quantity),
    "buy_signed": step("采购签样", "purchase", quantity, field("procurement", "采购记录")),
    "report": step("接收实验室测试报告", "qa", report),
    "archive": step("归档并登记 DSS 上传", "qa", artwork, checklist, report, field("dss_receipt", "对方 DSS 上传记录号、链接或回执")),
    "stock": step("签样收件入库", "purchase", field("stock_location", "存放位置"), quantity,
                  field("stock_date", "签样收件日期", "date")),
    "validity": step("登记签样及测试有效期", "qa", field("sample_start", "签样生效日期", "date"),
                     field("test_start", "测试生效日期", "date"),
                     field("sample_expires", "签样到期日（选填，不填按生效日+1年）", "date", required=False),
                     field("test_expires", "测试到期日（选填，不填按生效日+2年）", "date", required=False)),
    "qc": step("QC 验货与签样借还", "qc"),
    "reminder": step("到期前 45 天通知我方 QA", "qa"),
}
BORROW = [field("borrower", "领用人"), quantity, field("purpose", "验货用途或批次")]
RETURN = [field("loan_id", "待归还记录", "select"), field("result", "验货结果或归还说明", "textarea")]
FIELD_LABELS = {f["key"]: f["label"] for item in STEPS.values() for f in item["fields"]}
FIELD_LABELS.update({f["key"]: f["label"] for f in BORROW + RETURN})
FIELD_LABELS.update(qa_version="QA 样版本", sample="签样到期日", test="测试到期日",
                    borrowed_on="领用日期", returned_on="归还日期",
                    remaining="在库可领数量", available="在库可领数量")
ATTACHMENT_LABELS = {"artwork": artwork["label"], "spec": spec["label"], "checklist": checklist["label"], "report": report["label"],
                     "buyer_check": "买手确认记录", "sample_image": "样品图片"}


def new_case(payload, actor_id):
    if not isinstance(payload, dict):
        raise ValueError("请填写打样单。")
    roles = payload.get("roles")
    if not isinstance(roles, dict) or set(roles) != set(ROLES):
        raise ValueError("请指定业务部门、我方 QA 和采购跟单员三个岗位的经办人。")
    if any(type(value) is not int or value <= 0 for value in roles.values()):
        raise ValueError("请为每个岗位选择有效经办人。")
    tasks = {key: {"label": item["label"], "role": item["role"], "status": "waiting", "data": {}}
             for key, item in STEPS.items()}
    tasks["notice"]["status"] = "ready"
    return {
        "title": _text(payload.get("title"), "打样单名称", 160), "roles": dict(roles), "creator_id": actor_id,
        "customer": _text(payload.get("customer"), "客户", 160, required=False),
        "style": _text(payload.get("style"), "款号", 160, required=False),
        "tasks": tasks, "status": "open", "attachments": [], "history": [], "loans": [], "expiries": {},
    }


def _text(value, label, limit, *, required=True):
    if value is None:
        value = ""
    if not isinstance(value, str) or len(value.strip()) > limit or (required and not value.strip()):
        raise ValueError(f"请填写有效的{label}（最多 {limit} 字）。")
    return value.strip()


def _form(action, step_id, label=None, fields=None):
    item = STEPS[step_id]
    return {"key": action, "step": step_id, "label": label or item["label"], "role": item["role"],
            "fields": fields if fields is not None else item["fields"]}


def _ready_form(case, key):
    tasks = case["tasks"]
    form = _form(key, key)
    defaults = {}
    peer_steps = {"customer_test_qty": "our_test_qty", "our_test_qty": "customer_test_qty",
                  "our_sign_qty": "customer_sign_qty", "customer_sign_qty": "our_sign_qty"}
    purchase_sources = {"buy_test": "our_test_qty", "buy_signed": "customer_sign_qty", "stock": "buy_signed"}
    if key in peer_steps:
        peer = tasks[peer_steps[key]]
        count = peer["data"].get("quantity")
        if count:
            defaults["quantity"] = count
            form["hint"] = f"{ROLE_LABELS.get(peer['role']) or LEGACY_ROLES.get(peer['role'], '经办人')} 上次填写 {count} 件。数量一致后交给采购，如需调整请填写新的数量。"
    elif key in purchase_sources:
        count = tasks[purchase_sources[key]]["data"]["quantity"]
        defaults["quantity"] = count
        form["hint"] = f"我方 QA 已确认 {count} 件。"
    elif key == "qa_sample" and tasks["judge"]["data"].get("decision") == "return":
        form["hint"] = "此批 QA 样为退回后重新寄送，请核对客户的修改意见及测试要求。"
    elif key == "archive":
        owners = {"artwork": "notice", "checklist": "checklist", "report": "report"}
        defaults = {kind: tasks[owner]["data"][kind] for kind, owner in owners.items()}
        # A notice may carry several files (design, Spec, reference pictures); the first is the design draft.
        if isinstance(defaults["artwork"], list):
            defaults["artwork"] = defaults["artwork"][0] if defaults["artwork"] else ""
        form["hint"] = "核对上传到对方 DSS 的三份文件。已选中流程中使用的版本，也可上传最终版。"
    elif key == "validity":
        defaults = {"sample_start": tasks["stock"]["data"]["stock_date"],
                    "test_start": tasks["lab"]["data"]["test_date"]}
        form["hint"] = "已带入签样入库日及最近通过的测试日期，请按实际生效日期核对。"
    elif key == "notice":
        form["hint"] = "业务部门登记采购跟单员发出的打样通知。"
    if defaults:
        form["fields"] = [dict(f, default=defaults[f["key"]]) if f["key"] in defaults else f for f in form["fields"]]
    return form


def available_actions(case, actor_id):
    actions = []
    tasks, roles = case["tasks"], case["roles"]
    for key, task in tasks.items():
        # The shared QC step has no handler; borrowing and returning go through the ledger.
        if roles.get(task["role"]) != actor_id:
            continue
        if task["status"] == "ready":
            actions.append(_ready_form(case, key))
        # A reworked sample can use a new revision without deleting the old one.
        if key in ("spec", "checklist") and task["status"] == "done" and tasks["qa_sample"]["status"] == "ready":
            actions.append(_form("revise_" + key, key, "更新 " + task["label"].split()[-1] + " 版本"))
    return actions


def ledger_forms(case, borrower=""):
    """Borrow and return on the shared signed-sample ledger, for any QC once the samples are in stock."""
    if case["tasks"]["qc"]["status"] != "active":
        return []
    forms = []
    if _available_stock(case) > 0:
        fields = [dict(BORROW[0], default=borrower) if borrower else BORROW[0], *BORROW[1:]]
        forms.append(_form("borrow", "qc", "登记领用", fields))
    pending = [loan for loan in case["loans"] if not loan["returned_on"]]
    if pending:
        options = [{"value": loan["id"], "label": f'{loan["borrower"]} · {loan["quantity"]} 件 · {loan["purpose"]} · {loan["borrowed_on"]}'} for loan in pending]
        forms.append(_form("return", "qc", "登记归还", [dict(RETURN[0], options=options), RETURN[1]]))
    return forms


def ledger_apply(case, action, payload, actor_id):
    """Record one loan or return with who registered it and when; the case history gets the same entry."""
    forms = {form["key"]: form for form in ledger_forms(case)}
    form = forms.get(action) if isinstance(action, str) else None
    if not form:
        raise ValueError("这项领用或归还现在不能登记，请刷新签样台账。")
    data = _read_fields(case, form, payload)
    moment = datetime.now(TZ)
    _prepare(case, action, data, moment.date())
    stamp = moment.isoformat(timespec="seconds")
    if action == "borrow":
        loan_id = str(len(case["loans"]) + 1)
        case["loans"].append(dict(data, id=loan_id, borrowed_on=moment.date().isoformat(), borrowed_at=stamp,
                                  borrowed_by=actor_id, returned_on="", result=""))
        data["loan_id"] = loan_id
    else:
        loan = next(x for x in case["loans"] if x["id"] == data["loan_id"])
        loan.update(returned_on=moment.date().isoformat(), returned_at=stamp, returned_by=actor_id, result=data["result"])
    case["history"].append({"step": "qc", "action": action, "label": form["label"], "actor_id": actor_id,
                            "at": stamp, "data": dict(data)})


def upload_kinds(case, actor_id):
    return {f["kind"]: ATTACHMENT_LABELS[f["kind"]] for action in available_actions(case, actor_id)
            for f in action["fields"] if f["type"] == "attachment"}


def can_upload(case, kind, actor_id):
    return kind in upload_kinds(case, actor_id)


def _read_fields(case, form, payload):
    if not isinstance(payload, dict):
        raise ValueError("表单无效。")
    values = {}
    for f in form["fields"]:
        key, kind, label = f["key"], f["type"], f["label"]
        raw = payload.get(key)
        if form["key"] == "archive" and key not in payload:
            raw = f.get("default")
        if kind == "attachments" or (kind == "attachment" and key == "buyer_check"):
            # 多文件字段，以及买手确认记录（需多文件归档）：接受 id 数组
            # 其它 attachment 字段（checklist/spec/report 等）保持字符串单文件逻辑
            files = _read_files(case, f, raw)
            if files or f["required"]:
                values[key] = files
            continue
        if kind == "check":
            # 状态确认：默认没勾，勾上才能提交
            if raw is not True and raw not in ("true", "1", "on", "yes"):
                raise ValueError(f"请先勾选「{label}」。")
            values[key] = True
            continue
        if kind == "choice":
            options = {o["value"]: o["label"] for o in f["options"]}
            if not isinstance(raw, str) or raw not in options:
                raise ValueError(f"请选择{label}。")
            if f.get("must") and raw != f["must"]:
                raise ValueError(f"「{label}」须选「{options[f['must']]}」后才能提交。")
            values[key] = raw
            continue
        if kind == "number":
            if type(raw) not in (str, int) or not str(raw).isascii() or not str(raw).isdigit() or len(str(raw)) > 8 or int(raw) < 1:
                raise ValueError(f"{label}必须为 1 至 99999999 的整数。")
            value = int(raw)
        else:
            value = _text(raw, label, 2000 if kind == "textarea" else 500, required=f["required"])
            if kind == "date":
                if value == "" and not f["required"]:          # 选填日期留空：跳过格式校验
                    pass
                else:
                    try:
                        if date.fromisoformat(value).isoformat() != value:
                            raise ValueError
                    except ValueError:
                        raise ValueError(f"请填写有效的{label}。") from None
            elif kind == "select" and value not in {o["value"] for o in f["options"]}:
                raise ValueError(f"请重新选择{label}。")
            elif kind == "attachment" and value and not any(a["id"] == value and a["kind"] == f["kind"] for a in case["attachments"]):
                raise ValueError(f"请先上传并选择本打样单的{label}。")
        if kind == "attachment" and value == "" and not f["required"]:
            continue          # 选填附件留空：不写入明细，避免显示「—」
        values[key] = value
    return values


def _read_files(case, f, raw):
    """Several files of one kind, in the order chosen. A single ID is accepted as a list of one."""
    label = f["label"]
    if raw is None or raw == "":
        raw = []
    elif isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, list) or len(raw) > 30 or any(not isinstance(x, str) or not x for x in raw) \
            or len(set(raw)) != len(raw):
        raise ValueError(f"请重新选择{label}。")
    if f["required"] and not raw:
        raise ValueError(f"请上传{label}。")
    known = {a["id"] for a in case["attachments"] if a["kind"] == f["kind"]}
    if not set(raw) <= known:
        raise ValueError(f"请先上传并选择本打样单的{label}。")
    return list(raw)


def _available_stock(case):
    issued = sum(x["quantity"] for x in case["loans"] if not x["returned_on"])
    return case["tasks"]["stock"]["data"].get("quantity", 0) - issued


def _anniversary(start, years):
    year = start.year + years
    try:
        day = min(start.day, calendar.monthrange(year, start.month)[1])
        return date(year, start.month, day)
    except (ValueError, OverflowError):
        raise ValueError("有效期超出可登记的日期范围。") from None


def _prepare(case, action, data, today):
    """Verify cross-step constraints before mutating the case."""
    tasks = case["tasks"]
    if action in ("judge", "test_decision") and data["decision"] == "return":
        if not data["feedback"] or (action == "judge" and not data["requirements"]):
            raise ValueError("退回须填写修改意见或原因；QA 样退回还须填写客户测试要求。")
    agreed = {"buy_test": "our_test_qty", "buy_signed": "customer_sign_qty", "stock": "buy_signed"}
    if action in agreed and data["quantity"] != tasks[agreed[action]]["data"]["quantity"]:
        raise ValueError("本次数量应与我方 QA 已确认的数量一致。")
    if action == "borrow" and data["quantity"] > _available_stock(case):
        raise ValueError("领用数量超过当前在库数量。")
    if action in ("lab", "stock", "validity"):
        if any(date.fromisoformat(data[k]) > today for k in ("test_date", "stock_date", "sample_start", "test_start") if k in data):
            raise ValueError("实际测试、入库或生效日期不能晚于今天。")
    if action == "validity":
        for name, years in (("sample", 1), ("test", 2)):
            start_raw = data.get(name + "_start")
            due_raw = data.get(name + "_expires")          # QA 手填的到期日，选填
            start = date.fromisoformat(start_raw) if start_raw else None
            if due_raw:
                due = date.fromisoformat(due_raw)
                if due <= today:
                    raise ValueError("到期日须晚于今天。")
                if start and due <= start:
                    raise ValueError("到期日须晚于对应生效日期。")
            else:
                if not start:
                    raise ValueError("未填写到期日时须填写生效日期。")
                due = _anniversary(start, years)
            data[name] = due.isoformat()
            # 明细只保留到期日一个字段：删掉手填值和提醒日，避免重复展示
            data.pop(name + "_expires", None)
            data.pop(name + "_remind_on", None)
    if action == "qa_sample":
        previous = sum(event["action"] == "qa_sample" for event in case["history"])
        data["qa_version"] = f"v{previous + 1}"
    if action in ("receive", "judge"):
        data["qa_version"] = tasks["qa_sample"]["data"]["qa_version"]
    if action == "qa_sample":
        for kind in ("spec", "checklist"):
            data[kind] = tasks[kind]["data"][kind]


def _transition(case, action, data):
    tasks = case["tasks"]
    def enable(*keys):
        for key in keys:
            tasks[key]["status"] = "ready"

    if action.startswith("revise_"):
        return
    if action == "notice":
        enable("buyer", "spec", "checklist")
    elif action in ("buyer", "spec", "checklist"):
        if all(tasks[k]["status"] == "done" for k in ("buyer", "spec", "checklist")):
            enable("qa_sample")
    elif action == "judge":
        if data["decision"] == "pass":
            enable("customer_test_qty")
        else:
            tasks["receive"]["status"] = tasks["judge"]["status"] = "waiting"
            enable("qa_sample")
    elif action == "test_decision":
        if data["decision"] == "pass":
            enable("our_sign_qty", "report")
        else:
            tasks["lab"]["status"] = tasks["test_decision"]["status"] = "waiting"
            enable("buy_test")
    elif action in ("customer_test_qty", "our_test_qty", "our_sign_qty", "customer_sign_qty"):
        # Either QA may counter the last proposal. Purchasing unlocks only on equal counts.
        first, second, purchase = (("customer_test_qty", "our_test_qty", "buy_test") if "test" in action
                                   else ("our_sign_qty", "customer_sign_qty", "buy_signed"))
        other = second if action == first else first
        if tasks[other]["data"].get("quantity") == data["quantity"]:
            tasks[other]["status"] = "done"
            enable(purchase)
        else:
            enable(other)
    elif action == "stock":
        enable("validity")
        tasks["qc"]["status"] = "active"
    elif action == "validity":
        case["expiries"] = {k: data[k] for k in ("sample", "test")}
        tasks["reminder"].update(status="active", data={k: data[k] for k in ("sample", "test")})
    else:
        next_step = {"qa_sample": "receive", "receive": "judge", "buy_test": "lab",
                     "lab": "test_decision", "buy_signed": "stock", "report": "archive"}
        if action in next_step:
            enable(next_step[action])
    if tasks["validity"]["status"] == "done" and tasks["archive"]["status"] == "done":
        case["status"] = "archived"


def reject_unavailable(case, action, actor_id, owners, steps=None):
    """Explain why an action is not on offer: a QC loan, someone else's step, or not yet / no longer open."""
    if action in ("borrow", "return"):
        raise ValueError("签样领用和归还由 QC 在签样台账里登记。")
    steps = STEPS if steps is None else steps
    role = owners.get(action, steps.get(action, {}).get("role")) if isinstance(action, str) else None
    if role and role in case["roles"] and case["roles"][role] != actor_id:
        raise PermissionError("此操作应由对应岗位的经办人提交。")
    raise ValueError("此操作当前不可办理，请刷新打样单。")


def apply(case, action, payload, actor_id):
    forms = {a["key"]: a for a in available_actions(case, actor_id)}
    if not isinstance(action, str) or action not in forms:
        reject_unavailable(case, action, actor_id, {"revise_spec": "purchase", "revise_checklist": "qa"})
    form = forms[action]
    data = _read_fields(case, form, payload)
    moment = datetime.now(TZ)
    _prepare(case, action, data, moment.date())
    case["tasks"][form["step"]].update(status="done", data=dict(data))
    _transition(case, action, data)
    case["history"].append({"step": form["step"], "action": action, "label": form["label"], "actor_id": actor_id,
                            "at": moment.isoformat(timespec="seconds"), "data": dict(data)})
