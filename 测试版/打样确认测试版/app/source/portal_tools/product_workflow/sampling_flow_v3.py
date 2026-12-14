"""Sampling workflow after the 11 December walkthroughs (V3).

The QA sample and the signed sample are each handled only when they go out and when the result comes back;
QA decides the quantities; signed samples are bought in one batch; the customer's decision, signature and
return are registered on one page; 业务 puts the signed samples into stock. Status confirmations are ticks or
choices that start unconfirmed; notes, tracking numbers and files are always optional.
V2 cases are moved onto these steps once (upgrade_v2); V1 cases keep their own rules.
"""
from datetime import date, datetime

from . import sampling_flow as v1
from . import sampling_flow_v2 as v2
from .sampling_flow import LEGACY_ROLES, ROLE_LABELS, ROLES, field, passed, quantity, step  # noqa: F401  (re-exported)

ATTACHMENT_LABELS = {**v1.ATTACHMENT_LABELS, "qa_shipping": "QA 样寄送资料", "sign_shipping": "签样寄送资料",
                     "sign_back_file": "签回资料"}


def _files(key, label, kind):
    return field(key, label, "attachments", kind=kind, required=False)


def _choice(key, label, yes, no, *, must=True):
    return field(key, label, "choice", options=[{"value": "yes", "label": yes}, {"value": "no", "label": no}],
                 default="no", **({"must": "yes"} if must else {}))


contact = field("contact", "对方 QA 联系人")
submitted = field("submitted", "已提交", "check")
tracking = field("tracking_no", "快递单号（选填）", required=False)
received = _choice("received", "签样收件", "已收到", "未收到")
shipped = _choice("shipped", "寄给对方 QA", "已寄出", "未寄出")

STEPS = {
    "notice": v2.NOTICE,
    "buyer": step("买手确认样", "business", field("info_check", "信息核对", "textarea"),
                  field("buyer_check", "买手确认记录", "attachment", kind="buyer_check", required=False)),
    "spec": v1.STEPS["spec"],
    "checklist": v1.STEPS["checklist"],
    "qa_sample": step("制作并寄送 QA 样", "qa", field("batch", "批次"), quantity, tracking,
                      field("shipment", "寄送或交接记录（选填）", "textarea", required=False),
                      _files("shipping_files", "寄样资料（选填）", "qa_shipping")),
    "judge": step("判定 QA 样是否合格", "qa", passed, contact,
                  field("requirements", "客户测试要求（选填）", "textarea", required=False),
                  field("feedback", "修改意见（退回时必填）", "textarea", required=False)),
    "our_test_qty": step("提报测试样数量", "qa", quantity),
    "buy_test": step("采购并交付测试样", "purchase", quantity, submitted,
                     field("handover", "交给业务部门的记录（选填）", "textarea", required=False)),
    "lab": step("对接实验室并进行测试", "business", field("lab", "实验室"), field("test_date", "测试日期", "date"),
                field("test_record", "测试记录（选填）", "textarea", required=False)),
    "test_decision": v2.STEPS["test_decision"],
    "report": v1.STEPS["report"],
    "our_sign_qty": step("确定签样个数并通知采购", "qa", quantity),
    "buy_signed": step("采购签样", "purchase", field("batch", "批号"), quantity, submitted,
                       field("procurement", "采购记录（选填）", "textarea", required=False)),
    "sign_receive": step("接收采购签样", "qa", received,
                         field("receipt", "收件补充说明（选填）", "textarea", required=False),
                         _choice("shipped", "寄给对方 QA", "已寄出", "未寄出", must=False), tracking),
    "archive": step("DSS 归档核对", "qa", v1.artwork, v1.checklist, v1.report,
                    field("artwork_checked", "打样设计稿已核对", "check"),
                    field("checklist_checked", "Checklist 已核对", "check"),
                    field("report_checked", "实验室测试报告已核对", "check")),
    "client_result": step("客户判定、寄回并收件", "qa", contact, passed,
                          field("feedback", "修改意见（退回时必填）", "textarea", required=False),
                          field("received_on", "回签样收件日期（通过时必填）", "date", required=False),
                          field("signature", "签字记录（选填）", required=False),
                          field("return_tracking", "寄回单号（选填）", required=False),
                          field("receipt", "收件记录（选填）", "textarea", required=False),
                          _files("return_files", "签回资料（选填）", "sign_back_file")),
    "validity": v1.STEPS["validity"],
    "stock": dict(v1.STEPS["stock"], role="business"),
    "qc": v1.STEPS["qc"],
    "reminder": v1.STEPS["reminder"],
}
SHIP = [shipped, tracking, _files("shipping_files", "寄样资料（选填）", "sign_shipping")]
FIELD_LABELS = {**v2.FIELD_LABELS, **{f["key"]: f["label"] for s in STEPS.values() for f in s["fields"]},
                **{f["key"]: f["label"] for f in SHIP},
                "due": "要求完成日期", "info_check": "信息核对", "tracking_no": "快递单号", "shipment": "寄送或交接记录",
                "requirements": "客户测试要求", "feedback": "修改意见", "handover": "交付记录", "test_record": "测试记录",
                "procurement": "采购记录", "receipt": "收件记录", "received": "签样收件", "shipped": "寄给对方 QA",
                "received_on": "回签样收件日期", "signature": "签字记录", "return_tracking": "寄回单号",
                "shipping_files": "寄样资料", "return_files": "签回资料", "versions": "核对的文件版本", "batch": "批号"}
SIGNED_TASKS = ("sign_receive", "archive", "client_result", "validity", "stock")
# 判定退回后接手重办的步骤（前端橙色退回提示用同一张表）
REWORK = {"judge": "qa_sample", "test_decision": "buy_test", "client_result": "buy_signed"}


def new_case(payload, actor_id):
    case = v1.new_case(payload, actor_id)
    case["workflow_version"] = 3
    case["tasks"] = {key: {"role": item["role"], "label": item["label"],
                           "status": "ready" if key == "notice" else "waiting", "data": {}}
                     for key, item in STEPS.items()}
    return case


def _round_events(case):
    """Events of the current signed-sample round (after the latest purchase of signed samples)."""
    history = case.get("history", [])
    start = max((i for i, e in enumerate(history) if e["action"] == "buy_signed"), default=-1)
    return history[start + 1:]


def _last(case, key, events=None):
    for event in reversed(events if events is not None else case.get("history", [])):
        value = (event.get("data") or {}).get(key)
        if value:
            return value
    return ""


def _version(case, file_id):
    """V1、V2…: the design draft counts uploads of the same file name, other kinds count uploads of the kind."""
    file = next((a for a in case["attachments"] if a["id"] == file_id), None)
    if not file:
        return ""
    same = [a for a in case["attachments"] if a["kind"] == file["kind"]
            and (file["kind"] != "artwork" or a["name"].casefold() == file["name"].casefold())]
    return f"V{same.index(file) + 1}"


def _ready_form(case, key):
    tasks = case["tasks"]
    form = {"key": key, "step": key, **STEPS[key]}
    defaults = {}
    if key == "notice":
        form["hint"] = "业务部门登记采购跟单员发出的打样通知，可以一次上传多份资料（设计稿、Spec、参考图等）。"
    elif key == "buyer":
        form["hint"] = "核对买手确认样的款式、颜色、规格和辅料，写在一段里。"
    elif key == "qa_sample" and tasks["judge"]["data"].get("decision") == "return":
        form["hint"] = "此批 QA 样为退回后重新寄送，请核对客户的修改意见。"
    elif key == "judge":
        defaults["contact"] = _last(case, "contact")
    elif key == "our_test_qty" and tasks["judge"]["data"].get("requirements"):
        form["hint"] = "客户测试要求：" + tasks["judge"]["data"]["requirements"]
    elif key in ("buy_test", "buy_signed", "stock"):
        source = {"buy_test": "our_test_qty", "buy_signed": "our_sign_qty", "stock": "buy_signed"}[key]
        count = tasks[source]["data"]["quantity"]
        defaults["quantity"] = count
        form["hint"] = {"buy_test": f"QA 提报数量：{count} 件。", "buy_signed": f"QA 确定签样：{count} 件，一次采购到位。",
                        "stock": f"本次数量为 {count} 件。"}[key]
    elif key == "test_decision":
        return v2._ready_form(case, key)
    elif key == "archive":
        owners = {"artwork": "notice", "checklist": "checklist", "report": "report"}
        defaults = {kind: tasks[owner]["data"][kind] for kind, owner in owners.items()}
        if isinstance(defaults["artwork"], list):
            defaults["artwork"] = defaults["artwork"][0] if defaults["artwork"] else ""
        # A prior round's archive may already hold the final versions.
        defaults.update({k: tasks[key]["data"][k] for k in owners if tasks[key]["data"].get(k)})
        form["hint"] = "逐份预览打样设计稿、Checklist 和实验室测试报告，核对无误后确认已上传 DSS。签样退回后，新一轮须重新核对三份文件。"
    elif key == "client_result":
        # 迁移前已经登记过的客户收样、判定、签字寄回内容带过来
        current = _round_events(case)
        defaults = {"contact": _last(case, "contact")}
        for name, source in (("decision", "decision"), ("feedback", "feedback"), ("signature", "signature"),
                             ("return_tracking", "shipment"), ("receipt", "receipt"), ("received_on", "received_on")):
            event = next((e for e in reversed(current) if e["action"] in ("sign_decision", "sign_return", "sign_back")
                          and (e.get("data") or {}).get(source)), None)
            if event and not (name == "return_tracking" and event["action"] != "sign_return"):
                defaults[name] = event["data"][source]
        defaults = {k: v for k, v in defaults.items() if v}
    elif key == "validity":
        defaults = {"sample_start": tasks["client_result"]["data"].get("received_on", ""),
                    "test_start": tasks["lab"]["data"]["test_date"]}
        defaults = {k: v for k, v in defaults.items() if v}
        form["hint"] = "已带入回签样收件日和通过测试的日期，请按实际生效日期核对。"
    defaults = {k: v for k, v in defaults.items() if v not in ("", None)}
    if defaults:
        form["fields"] = [dict(f, default=defaults[f["key"]]) if f["key"] in defaults else f for f in form["fields"]]
    return form


def available_actions(case, actor_id):
    tasks = case["tasks"]
    actions = []
    for key, task in tasks.items():
        # The shared QC step has no handler; borrowing and returning go through the ledger.
        if case["roles"].get(task["role"]) != actor_id:
            continue
        if task["status"] == "ready":
            actions.append(_ready_form(case, key))
        if key == "sign_receive" and task["status"] == "active":
            actions.append({"key": "sign_ship", "step": key, "role": "qa", "label": "寄出签样", "fields": SHIP})
        if key in ("spec", "checklist") and task["status"] == "done" and tasks["qa_sample"]["status"] == "ready":
            actions.append(v1._form("revise_" + key, key, "更新 " + key + " 版本"))
    return actions


def upload_kinds(case, actor_id):
    return {f["kind"]: ATTACHMENT_LABELS[f["kind"]] for a in available_actions(case, actor_id)
            for f in a["fields"] if f["type"] in ("attachment", "attachments")}


def can_upload(case, kind, actor_id):
    return kind in upload_kinds(case, actor_id)


def _prepare(case, key, data, today):
    tasks = case["tasks"]
    if key in ("judge", "client_result") and data["decision"] == "return":
        if not data.get("feedback"):
            raise ValueError("退回时请填写修改意见。")
    if key == "buy_test" and data["quantity"] != tasks["our_test_qty"]["data"]["quantity"]:
        raise ValueError("交付数量须与 QA 提报的测试样数量一致。")
    if key == "buy_signed":
        if data["quantity"] != tasks["our_sign_qty"]["data"]["quantity"]:
            raise ValueError("签样数量须与 QA 确定的签样件数一致。")
        data["signed_round"] = 1 + sum(e["action"] == key for e in case["history"])
    if key == "stock" and data["quantity"] != tasks["buy_signed"]["data"]["quantity"]:
        raise ValueError("入库数量应与本轮采购的签样数量一致。")
    if key == "client_result":
        if data["decision"] == "return":
            # 退回时只留联系人、判定和意见，回签收件的内容不记
            for name in ("received_on", "signature", "return_tracking", "receipt", "return_files"):
                data.pop(name, None)
            data["return_owner"] = ROLES["purchase"]
        else:
            if not data.get("received_on"):
                raise ValueError("判定通过时请填写回签样收件日期。")
            if date.fromisoformat(data["received_on"]) > today:
                raise ValueError("回签样收件日期不能晚于今天。")
    if key == "archive":
        data["versions"] = {kind: _version(case, data[kind]) for kind in ("artwork", "checklist", "report")}
    if key == "judge":
        data["qa_version"] = tasks["qa_sample"]["data"]["qa_version"]
    if key in ("lab", "stock", "validity", "qa_sample"):
        # 日期不晚于今天、有效期计算、QA 样版本号：沿用原规则
        v1._prepare(case, key, data, today)
    if key == "sign_ship" or key in SIGNED_TASKS:
        # 把轮次排到明细第一行（前端按 data 的键顺序展示）
        round_no = tasks["buy_signed"]["data"]["signed_round"]
        rest = {k: v for k, v in data.items() if k != "signed_round"}
        data.clear()
        data.update({"signed_round": round_no, **rest})


def _transition(case, key, data):
    tasks = case["tasks"]

    def set_status(status, *keys):
        for k in keys:
            tasks[k]["status"] = status

    if key == "notice":
        set_status("ready", "buyer", "spec", "checklist")
    elif key in ("buyer", "spec", "checklist"):
        if all(tasks[k]["status"] == "done" for k in ("buyer", "spec", "checklist")):
            set_status("ready", "qa_sample")
    elif key == "judge":
        if data["decision"] == "pass":
            set_status("ready", "our_test_qty")
        else:
            set_status("waiting", "judge")
            set_status("ready", "qa_sample")
    elif key == "test_decision":
        if data["decision"] == "pass":
            set_status("ready", "report")
        else:
            set_status("waiting", "lab", "test_decision")
            set_status("ready", "buy_test")
    elif key == "sign_receive":
        set_status("ready", "archive")
        if data.get("shipped") == "yes":
            set_status("ready", "client_result")
        else:
            set_status("active", "sign_receive")
    elif key == "sign_ship":
        set_status("ready", "client_result")
    elif key == "client_result":
        if data["decision"] == "pass":
            set_status("ready", "validity")
        else:
            # The archive check of this round cannot finalize the replacement round.
            set_status("waiting", "archive", "sign_receive", "client_result")
            set_status("ready", "buy_signed")
    elif key == "validity":
        case["expiries"] = {k: data[k] for k in ("sample", "test")}
        tasks["reminder"].update(status="active", data={k: data[k] for k in ("sample", "test")})
        set_status("ready", "stock")
    elif key == "stock":
        set_status("active", "qc")
    else:
        following = {"qa_sample": "judge", "our_test_qty": "buy_test", "buy_test": "lab", "lab": "test_decision",
                     "report": "our_sign_qty", "our_sign_qty": "buy_signed", "buy_signed": "sign_receive"}
        if key in following:
            set_status("ready", following[key])
    if tasks["stock"]["status"] == tasks["archive"]["status"] == "done":
        case["status"] = "archived"


def apply(case, action, payload, actor_id):
    forms = {a["key"]: a for a in available_actions(case, actor_id)}
    form = forms.get(action) if isinstance(action, str) else None
    if not form:
        v1.reject_unavailable(case, action, actor_id,
                              {"sign_ship": "qa", "revise_spec": "purchase", "revise_checklist": "qa"}, STEPS)
    data = v1._read_fields(case, form, payload)
    moment = datetime.now(v1.TZ)
    _prepare(case, action, data, moment.date())
    task = case["tasks"][form["step"]]
    recorded = task["data"] | data if action == "sign_ship" else dict(data)
    task.update(status="done", data=recorded)
    _transition(case, action, data)
    case["history"].append({"step": form["step"], "action": action, "label": form["label"], "actor_id": actor_id,
                            "at": moment.isoformat(timespec="seconds"), "data": dict(data)})


def upgrade_v2(case):
    """Move a V2 case onto the V3 steps once, without losing anything registered (see the migration table)."""
    old = case["tasks"]

    def status(key):
        return old.get(key, {}).get("status", "waiting")

    def data(key):
        return old.get(key, {}).get("data", {})

    tasks = {}
    for key, item in STEPS.items():
        prev = old.get(key)
        tasks[key] = {"role": item["role"], "label": item["label"],
                      "status": prev["status"] if prev else "waiting", "data": dict(prev["data"]) if prev else {}}
    # 登记客户接收 QA 样 → 登记 QA 样判定
    if status("receive") in ("ready", "active"):
        tasks["judge"]["status"] = "ready"
    # 业务确认 / QA 复核测试样数量 → 采购按 QA 最后提报的数量交付
    if status("buy_test") == "waiting" and "quantity" in data("our_test_qty") \
            and "ready" in (status("our_test_qty"), status("business_test_qty")):
        tasks["our_test_qty"]["status"] = "done"
        tasks["buy_test"]["status"] = "ready"
    # 客户收到签样 / 判定 / 签字寄回 / 我方收件 → 客户判定、寄回并收件
    segment = ("client_sign_receive", "sign_decision", "sign_return", "sign_back")
    if any(status(k) in ("ready", "active") for k in segment):
        tasks["client_result"].update(status="ready", data={})
    elif status("sign_back") == "done":
        merged = {"signed_round": data("sign_back").get("signed_round") or data("buy_signed").get("signed_round", 1),
                  "contact": data("sign_return").get("contact") or data("sign_decision").get("contact", ""),
                  "decision": "pass", "received_on": data("sign_back").get("received_on", ""),
                  "signature": data("sign_return").get("signature", ""),
                  "return_tracking": data("sign_return").get("shipment", ""),
                  "receipt": data("sign_back").get("receipt", "")}
        tasks["client_result"].update(status="done", data={k: v for k, v in merged.items() if v})
    else:
        tasks["client_result"].update(status="waiting", data={})
    # 签样收件入库改由业务部门办理
    tasks["stock"]["role"] = "business"
    case["tasks"] = tasks
    case["workflow_version"] = 3
    return case
