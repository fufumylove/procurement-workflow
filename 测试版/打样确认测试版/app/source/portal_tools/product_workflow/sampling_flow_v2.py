"""Sampling workflow from the saved 30 November swimlanes. V1 cases keep their rules."""
from datetime import date, datetime

from . import sampling_flow as v1
from .sampling_flow import (
    LEGACY_ROLES,
    ROLE_LABELS, ROLES, contact, feedback, field, passed, quantity, step,
)

ATTACHMENT_LABELS = v1.ATTACHMENT_LABELS
# The notice takes several files at once (design drafts, Spec, reference pictures); the date is optional.
NOTICE = step("打样通知", "business", field("artwork", "打样设计稿", "attachments", kind="artwork"), quantity,
              field("due", "要求完成日期（选填）", "date", required=False),
              field("issuer", "采购签发人或通知单号", required=False),
              field("instructions", "其他打样说明", "textarea", required=False))

STEPS = {
    "notice": NOTICE,
    **{k: v1.STEPS[k] for k in ("buyer", "spec", "checklist", "qa_sample", "receive")},
    "judge": step("判定 QA 样是否合格", "qa", contact, passed,
                  field("requirements", "客户测试要求", "textarea"), feedback),
    "our_test_qty": step("提出或核对测试样数量", "qa", quantity),
    "business_test_qty": step("与我方 QA 确认测试样数量", "business", quantity),
    "buy_test": step("采购并交付测试样", "purchase", quantity, field("handover", "交给业务部门的记录")),
    "lab": dict(v1.STEPS["lab"], role="business"),
    "test_decision": step("按 Checklist 判定测试样是否合格", "business",
                          field("checklist", "本次测试依据的 Checklist", "select"), passed, feedback),
    "report": v1.STEPS["report"],
    "our_sign_qty": step("确定签样个数并通知采购", "qa", dict(quantity, min=2)),
    "buy_signed": step("分两批采购签样", "purchase", field("batch1", "第一批批号"),
                       field("qty1", "第一批数量", "number"), field("batch2", "第二批批号"),
                       field("qty2", "第二批数量", "number"), field("procurement", "采购记录")),
    "sign_receive": step("接收采购签样", "qa", field("receipt", "签样收件记录"),
                         field("shipment", "寄给对方 QA 的邮寄记录（已寄出时填写）", required=False)),
    "archive": v1.STEPS["archive"],
    "client_sign_receive": step("接收我方 QA 寄出的签样", "qa", contact, field("receipt", "签样收件记录")),
    "sign_decision": step("判定签样是否合格", "qa", contact, passed, feedback),
    "sign_return": step("签字并寄回签样", "qa", contact, field("signature", "签字记录"),
                        field("shipment", "寄回我方 QA 的邮寄记录")),
    "sign_back": step("接收对方 QA 寄回的签样", "qa", field("receipt", "回签样收件记录"),
                      field("received_on", "回签样收件日期", "date")),
    **{k: v1.STEPS[k] for k in ("validity", "stock", "qc", "reminder")},
}
FIELD_LABELS = {**v1.FIELD_LABELS, **{f["key"]: f["label"] for s in STEPS.values() for f in s["fields"]},
                "signed_round": "签样轮次", "receipt": "收件记录", "shipment": "邮寄记录",
                "checklist": "Checklist 检查清单", "return_owner": "返工岗位", "due": "要求完成日期",
                "borrowed_at": "领用时间", "returned_at": "归还时间"}
SIGNED_TASKS = ("buy_signed", "sign_receive", "archive", "client_sign_receive", "sign_decision",
                "sign_return", "sign_back", "validity", "stock")


def new_case(payload, actor_id):
    case = v1.new_case(payload, actor_id)
    case["workflow_version"] = 2
    case["tasks"] = {key: {"role": item["role"], "label": item["label"],
                            "status": "ready" if key == "notice" else "waiting", "data": {}}
                     for key, item in STEPS.items()}
    return case


def _ready_form(case, key):
    tasks = case["tasks"]
    if key == "qa_sample":
        return v1._ready_form(case, key)
    form = {"key": key, "step": key, **STEPS[key]}
    if key == "notice":
        form["hint"] = "业务部门登记采购跟单员发出的打样通知，可以一次上传多份资料（设计稿、Spec、参考图等）。"
    defaults = {}
    if key in ("our_test_qty", "business_test_qty"):
        peer = tasks["business_test_qty" if key == "our_test_qty" else "our_test_qty"]
        if "quantity" in peer["data"]:
            defaults["quantity"] = peer["data"]["quantity"]
            form["hint"] = f"{ROLE_LABELS.get(peer['role']) or LEGACY_ROLES.get(peer['role'], '经办人')} 提报 {defaults['quantity']} 件。请核对或调整。"
        else:
            form["hint"] = "客户测试要求：" + tasks["judge"]["data"]["requirements"]
    elif key in ("buy_test", "stock"):
        count = tasks["business_test_qty" if key == "buy_test" else "buy_signed"]["data"]["quantity"]
        defaults["quantity"] = count
        form["hint"] = f"本次数量为 {count} 件。"
    elif key == "test_decision":
        ident = tasks["qa_sample"]["data"]["checklist"]
        name = next(a["name"] for a in case["attachments"] if a["id"] == ident and a["kind"] == "checklist")
        defaults["checklist"] = ident
        options = [{"value": ident, "label": name}]
        form["fields"] = [dict(f, options=options) if f["key"] == "checklist" else f for f in form["fields"]]
    elif key == "buy_signed":
        form["hint"] = f"我方 QA 确认签样共 {tasks['our_sign_qty']['data']['quantity']} 件，登记两个批次的实数。"
    elif key == "archive":
        form = v1._ready_form(case, key)
        # A prior round's DSS files may already include a revised artwork. The receipt must be new.
        previous = tasks[key]["data"]
        defaults = {k: previous[k] for k in ("artwork", "checklist", "report") if k in previous}
    elif key == "validity":
        defaults = {"sample_start": tasks["sign_back"]["data"]["received_on"],
                    "test_start": tasks["lab"]["data"]["test_date"]}
        form["hint"] = "已带入回签样收件日和通过测试的日期，请按实际生效日期核对。"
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
            actions.append({"key": "sign_ship", "step": key, "role": "qa", "label": "寄出签样",
                            "fields": [field("shipment", "寄给对方 QA 的邮寄记录")]})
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
    if key == "buy_test":
        if data["quantity"] != tasks["business_test_qty"]["data"]["quantity"]:
            raise ValueError("采购数量须与业务部门和我方 QA 同意的测试样数一致。")
    elif key == "our_sign_qty":
        if data["quantity"] < 2:
            raise ValueError("两批签样至少各需一件。")
    elif key == "buy_signed":
        if data["batch1"].casefold() == data["batch2"].casefold():
            raise ValueError("请分别填写两个不同的批号。")
        data["quantity"] = data["qty1"] + data["qty2"]
        if data["quantity"] != tasks["our_sign_qty"]["data"]["quantity"]:
            raise ValueError("两批实际数量之和须与我方 QA 确认的签样数量一致。")
        data["signed_round"] = 1 + sum(e["action"] == key for e in case["history"])
    else:
        if key == "stock" and data["quantity"] != tasks["buy_signed"]["data"]["quantity"]:
            raise ValueError("入库数量应与本轮采购的签样总数一致。")
        v1._prepare(case, key, data, today)
    if key == "sign_ship" or key in SIGNED_TASKS and key != "buy_signed":
        # 把轮次排到明细第一行（前端 facts 按 data 的 key 顺序展示）
        round_no = tasks["buy_signed"]["data"]["signed_round"]
        reordered = {"signed_round": round_no}
        reordered.update({k: v for k, v in data.items() if k != "signed_round"})
        data.clear()
        data.update(reordered)
    if key == "sign_decision" and data["decision"] == "return":
        if not data["feedback"]:
            raise ValueError("请输入签样退回原因或修改意见。")
        data["return_owner"] = ROLES["purchase"]
    if key == "sign_back" and date.fromisoformat(data["received_on"]) > today:
        raise ValueError("回签样收件日期不能晚于今天。")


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
            set_status("waiting", "receive", "judge")
            set_status("ready", "qa_sample")
    elif key in ("our_test_qty", "business_test_qty"):
        other = "our_test_qty" if key == "business_test_qty" else "business_test_qty"
        if tasks[other]["data"].get("quantity") == data["quantity"]:
            set_status("done", other)
            set_status("ready", "buy_test")
        else:
            set_status("ready", other)
    elif key == "test_decision":
        if data["decision"] == "pass":
            set_status("ready", "report")
        else:
            set_status("waiting", "lab", "test_decision")
            set_status("ready", "buy_test")
    elif key == "sign_receive":
        set_status("ready", "archive")
        if data["shipment"]:
            set_status("ready", "client_sign_receive")
        else:
            set_status("active", "sign_receive")
    elif key == "sign_ship":
        set_status("ready", "client_sign_receive")
    elif key == "sign_decision":
        if data["decision"] == "pass":
            set_status("ready", "sign_return")
        else:
            # A DSS receipt remains in history but cannot finalize the replacement round.
            set_status("waiting", "archive", "sign_receive", "client_sign_receive", "sign_decision")
            set_status("ready", "buy_signed")
    elif key == "validity":
        case["expiries"] = {k: data[k] for k in ("sample", "test")}
        tasks["reminder"].update(status="active", data={k: data[k] for k in ("sample", "test")})
        set_status("ready", "stock")
    elif key == "stock":
        set_status("active", "qc")
    else:
        following = {"qa_sample": "receive", "receive": "judge", "buy_test": "lab", "lab": "test_decision",
                     "report": "our_sign_qty", "our_sign_qty": "buy_signed", "buy_signed": "sign_receive",
                     "client_sign_receive": "sign_decision", "sign_return": "sign_back", "sign_back": "validity"}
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
