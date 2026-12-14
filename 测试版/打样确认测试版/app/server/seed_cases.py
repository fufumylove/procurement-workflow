"""Twelve fictional sampling cases, each driven through the real rules to a different lane.

Nothing here writes case JSON by hand: every step goes through SamplingStore, so a case can
only stop where the shipped workflow itself would let it stop. The drill documents (PDF / XLSX) are
prepared when the kit is built (seed_docs.zip), so a Windows computer needs no PDF library.
"""
import json
import zipfile
from datetime import date, timedelta
from pathlib import Path

from roles import CASE_ROLES, ROLES, USERS
from portal_tools.product_workflow.sampling_people import role_pools
from portal_tools.product_workflow.sampling_store import SamplingStore, local_day

ACTORS = {role.key: user for role, user in zip(ROLES, USERS)}
CONTACT = "客户 QA · 演练联系人"
DOCS = Path(__file__).resolve().parent / "seed_docs.zip"


def documents(product, style):
    """{kind: (file name, bytes)} for one product, read from the pack made at build time."""
    with zipfile.ZipFile(DOCS) as pack:
        index = json.loads(pack.read("index.json"))[style]
        return {kind: (item["name"], pack.read(item["entry"])) for kind, item in index.items()}


class Case:
    def __init__(self, store, valid, title, product, style):
        self.store, self.docs, self.files = store, documents(product, style), {}
        created = store.create({"title": title, "customer": "演练客户", "style": style, "roles": dict(CASE_ROLES)},
                               ACTORS["business"], valid)
        self.id, self.revision = created["id"], created["revision"]

    def upload(self, who, kind):
        case = self.store.upload(self.id, ACTORS[who], self.revision, kind, *self.docs[kind])
        self.revision = case["revision"]
        self.files[kind] = case["attachments"][-1]["id"]
        return self.files[kind]

    def act(self, who, action, **payload):
        case = self.store.apply(self.id, ACTORS[who], self.revision, action, payload)
        self.revision = case["revision"]
        return case

    def ledger(self, who, action, **payload):
        """QC borrow / return through the shared signed-sample ledger (QC holds no duty on the case)."""
        case = self.store.ledger_apply(self.id, ACTORS[who], self.revision, action, payload)
        self.revision = case["revision"]
        return case


def notice_and_inputs(case, today):
    case.act("business", "notice", artwork=[case.upload("business", "artwork")], quantity=3,
             due=(today + timedelta(days=21)).isoformat(), issuer="采购1 · 通知单 DEMO-N-001",
             instructions="演练：按设计稿打样，颜色以买手确认样为准。")
    case.act("business", "buyer", info_check="款式与设计稿一致；颜色与买手确认样一致；规格及辅料已核对。")
    case.act("purchase", "spec", spec=case.upload("purchase", "spec"))
    case.act("qa", "checklist", checklist=case.upload("qa", "checklist"))


def qa_round(case, batch, decision, feedback=""):
    case.act("qa", "qa_sample", batch=batch, quantity=2, tracking_no=f"DEMO-SF-{batch[-2:]}")
    case.act("qa", "judge", contact=CONTACT, decision=decision, feedback=feedback,
             requirements="颜色牢度、拉力、尺寸三项送检，测试样 3 件")


def tested(case, test_day):
    case.act("qa", "our_test_qty", quantity=3)
    case.act("purchase", "buy_test", quantity=3, submitted=True, handover="测试样 3 件已交业务1")
    case.act("business", "lab", lab="演练检测中心", test_date=test_day.isoformat(), test_record="颜色牢度、拉力、尺寸三项")
    case.act("business", "test_decision", checklist=case.files["checklist"], decision="pass")
    case.act("qa", "report", report=case.upload("qa", "report"))


def signed_and_sent(case, batch="A01", quantity=5, tracking="DEMO-SF-201"):
    case.act("qa", "our_sign_qty", quantity=quantity)
    case.act("purchase", "buy_signed", batch=batch, quantity=quantity, submitted=True, procurement="演练采购单 DEMO-PO-01")
    case.act("qa", "sign_receive", received="yes", receipt=f"签样 {quantity} 件已收到", shipped="yes", tracking_no=tracking)


def dss_checked(case):
    case.act("qa", "archive", artwork_checked=True, checklist_checked=True, report_checked=True)


def build(store, valid, today):
    seeded = []

    def note(case, key, summary):
        seeded.append({"id": case.id, "key": key, "summary": summary})

    a = Case(store, valid, "演练 A · 帆布袋（从打样通知开始）", "帆布袋", "DEMO-BAG-01")
    note(a, "A", "刚建好，等业务1 登记打样通知。适合从头走一遍，附件用「测试用文件」里的文件。")

    b = Case(store, valid, "演练 B · 保温杯（等寄 QA 样）", "保温杯", "DEMO-CUP-02")
    notice_and_inputs(b, today)
    note(b, "B", "通知、买手样、Spec、Checklist 都已完成，等 QA1 寄 QA 样（可填单号）。")

    c = Case(store, valid, "演练 C · 饭盒（QA 样退回过一次，等实验室）", "饭盒", "DEMO-BOX-03")
    notice_and_inputs(c, today)
    qa_round(c, "DEMO-QA-01", "return", "提手颜色偏深，请按确认样调整后重寄")
    qa_round(c, "DEMO-QA-02", "pass")
    c.act("qa", "our_test_qty", quantity=3)
    c.act("purchase", "buy_test", quantity=3, submitted=True)
    note(c, "C", "QA 样第一轮被客户退回、第二轮通过，测试样已交业务，等业务1 登记实验室测试。")

    d = Case(store, valid, "演练 D · 水杯（签样等客户判定）", "水杯", "DEMO-BTL-04")
    notice_and_inputs(d, today)
    qa_round(d, "DEMO-QA-01", "pass")
    tested(d, today - timedelta(days=6))
    signed_and_sent(d)
    note(d, "D", "签样已寄出，等 QA1 一页登记客户判定、寄回并收件；DSS 归档核对也可以同时办。")

    e = Case(store, valid, "演练 E · 购物袋（已归档，可借还）", "购物袋", "DEMO-TOTE-05")
    notice_and_inputs(e, today)
    qa_round(e, "DEMO-QA-01", "pass")
    tested(e, today - timedelta(days=360))
    signed_and_sent(e)
    dss_checked(e)
    back = today - timedelta(days=330)
    e.act("qa", "client_result", contact=CONTACT, decision="pass", received_on=back.isoformat(),
          signature="客户 QA 已签字", return_tracking="DEMO-SF-301", receipt="签回件 5 件已收到")
    # A start date ~11 months ago puts the one-year sample expiry inside the 45-day notice window.
    e.act("qa", "validity", sample_start=back.isoformat(), test_start=(today - timedelta(days=360)).isoformat())
    e.act("business", "stock", stock_location="样品间 A-03", quantity=5, stock_date=(back + timedelta(days=1)).isoformat())
    e.ledger("qc", "borrow", borrower="QC1", quantity=1, purpose="验货批次 DEMO-QC-01")
    e.ledger("qc", "return", loan_id="1", result="验货完成，签样完好归还")
    e.ledger("qc", "borrow", borrower="QC1", quantity=1, purpose="验货批次 DEMO-QC-02")
    note(e, "E", "全流程已走完并归档，签样在签样库里。QC1 有一件未归还，可以办归还或再领用；QA1 有一条签样到期提醒。")

    f = Case(store, valid, "演练 F · 餐垫（等采购交付测试样）", "餐垫", "DEMO-MAT-06")
    notice_and_inputs(f, today)
    qa_round(f, "DEMO-QA-01", "pass")
    f.act("qa", "our_test_qty", quantity=3)
    note(f, "F", "QA1 提报测试样 3 件后直接交采购，等采购1 交付（勾「已提交」才能登记）。")

    g = Case(store, valid, "演练 G · 水壶（测试不合格，等补样）", "水壶", "DEMO-KTL-07")
    notice_and_inputs(g, today)
    qa_round(g, "DEMO-QA-01", "pass")
    g.act("qa", "our_test_qty", quantity=3)
    g.act("purchase", "buy_test", quantity=3, submitted=True)
    g.act("business", "lab", lab="演练检测中心", test_date=(today - timedelta(days=3)).isoformat(), test_record="拉力测试")
    g.act("business", "test_decision", checklist=g.files["checklist"], decision="return", feedback="缝线强度未达清单要求")
    note(g, "G", "实验室判定不合格（缝线强度），等采购1 重新交付测试样。")

    hh = Case(store, valid, "演练 H · 午餐包（签样被退回，第 2 轮）", "午餐包", "DEMO-LBG-08")
    notice_and_inputs(hh, today)
    qa_round(hh, "DEMO-QA-01", "pass")
    tested(hh, today - timedelta(days=8))
    signed_and_sent(hh)
    dss_checked(hh)
    hh.act("qa", "client_result", contact=CONTACT, decision="return", feedback="提手颜色偏深，请按确认样重新采购")
    note(hh, "H", "第 1 轮签样被客户退回，等采购1 重新采购签样（一次采购）。")

    ii = Case(store, valid, "演练 I · 托特包（两轮签样，等登记有效期）", "托特包", "DEMO-TOT-09")
    notice_and_inputs(ii, today)
    qa_round(ii, "DEMO-QA-01", "pass")
    tested(ii, today - timedelta(days=20))
    signed_and_sent(ii)
    dss_checked(ii)
    ii.act("qa", "client_result", contact=CONTACT, decision="return", feedback="五金颜色不一致")
    ii.act("purchase", "buy_signed", batch="B01", quantity=5, submitted=True, procurement="演练采购单 DEMO-PO-02")
    ii.act("qa", "sign_receive", received="yes", receipt="第 2 轮签样 5 件已收到", shipped="yes", tracking_no="DEMO-SF-202")
    dss_checked(ii)
    ii.act("qa", "client_result", contact=CONTACT, decision="pass", received_on=(today - timedelta(days=1)).isoformat(),
           signature="客户 QA 已签字", return_tracking="DEMO-SF-302")
    note(ii, "I", "第 1 轮退回、第 2 轮通过并签回，等 QA1 登记有效期（可填自定义到期日）。")

    j = Case(store, valid, "演练 J · 收纳盒（签样未寄出）", "收纳盒", "DEMO-BOX-10")
    notice_and_inputs(j, today)
    qa_round(j, "DEMO-QA-01", "pass")
    tested(j, today - timedelta(days=5))
    j.act("qa", "our_sign_qty", quantity=4)
    j.act("purchase", "buy_signed", batch="A01", quantity=4, submitted=True, procurement="演练采购单 DEMO-PO-03")
    j.act("qa", "sign_receive", received="yes", receipt="签样 4 件已收到", shipped="no")
    note(j, "J", "签样已收到、还没寄给客户：QA1 可以登记「寄出签样」（选已寄出才能提交），也可以先做 DSS 归档核对。")

    k = Case(store, valid, "演练 K · 杯垫（QA 样待判定）", "杯垫", "DEMO-CST-11")
    notice_and_inputs(k, today)
    k.act("qa", "qa_sample", batch="DEMO-QA-01", quantity=2, tracking_no="DEMO-SF-01")
    note(k, "K", "QA 样已寄出，等 QA1 登记判定（可以试退回：修改意见必填，客户测试要求可不填）。")

    ll = Case(store, valid, "演练 L · 保鲜盒（等采购签样）", "保鲜盒", "DEMO-FBX-12")
    notice_and_inputs(ll, today)
    qa_round(ll, "DEMO-QA-01", "pass")
    tested(ll, today - timedelta(days=4))
    ll.act("qa", "our_sign_qty", quantity=5)
    note(ll, "L", "签样数量已定 5 件，等采购1 一次采购（一组批号和数量，勾「已提交」）。")
    return seeded


def write_test_files(folder):
    folder.mkdir(parents=True, exist_ok=True)
    for name, content in documents("帆布袋", "DEMO-BAG-01").values():
        target = folder / name
        if not target.exists():
            target.write_bytes(content)


def ensure_examples(data, workflow_root, files_folder):
    """Seed once per data folder. Reset moves the folder away, so the next start seeds again."""
    marker = Path(data) / "seeded.json"
    write_test_files(Path(files_folder))
    if marker.is_file():
        return json.loads(marker.read_text(encoding="utf-8"))
    store = SamplingStore(workflow_root)
    if store.path.exists():
        raise RuntimeError("数据目录里已有打样记录，但缺少演练单清单。请用「重新开始一轮测试」重建。")
    today = local_day()
    record = {"seeded_on": today.isoformat(), "cases": build(store, role_pools(USERS), today)}
    marker.write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
    return record
