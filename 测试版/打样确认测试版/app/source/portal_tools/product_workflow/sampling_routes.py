"""Participant-scoped sampling workspace under the internal product workflow blueprint."""
import csv
import io
import re
import secrets
from datetime import date, datetime
from pathlib import Path

from flask import g, jsonify, render_template, request, send_file, session, url_for
from werkzeug.exceptions import RequestEntityTooLarge

from .sampling_versions import CURRENT_VERSION, RULES, rules_for, version_of
from .permissions import internal
from .sampling_people import can_create, is_qc, role_pools
from .sampling_store import IMAGE_KIND, SamplingStore, can_manage, ledger_item
from .service import Rejected

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
# Files that open in the browser instead of downloading: raster images and PDF, each with its exact type.
INLINE_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
                ".pdf": "application/pdf"}
CASE_ID = re.compile(r"[A-Za-z0-9_-]{1,100}")
TABLE_LIMITS = {"sheets": 6, "rows": 300, "cols": 40, "chars": 300}


def _cell(value):
    if value is None:
        return ""
    if isinstance(value, (datetime, date)):
        return value.isoformat(sep=" ", timespec="minutes") if isinstance(value, datetime) else value.isoformat()
    text = str(value)
    return text if len(text) <= TABLE_LIMITS["chars"] else text[:TABLE_LIMITS["chars"]] + "…"


def _table(name, content):
    """Spreadsheet → {sheets:[{name, rows, truncated}]} for an in-page preview (XLSX and CSV only)."""
    suffix = Path(name).suffix.lower()
    sheets = []
    if suffix == ".csv":
        for encoding in ("utf-8-sig", "gb18030"):
            try:
                text = content.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        else:
            raise Rejected("无法识别这份 CSV 的编码，请下载后查看。", 415)
        rows, truncated = [], False
        for i, row in enumerate(csv.reader(io.StringIO(text))):
            if i >= TABLE_LIMITS["rows"]:
                truncated = True
                break
            rows.append([_cell(v) for v in row[:TABLE_LIMITS["cols"]]])
        return [{"name": Path(name).stem, "rows": rows, "truncated": truncated}]
    if suffix != ".xlsx":
        raise Rejected("这类文件不能在网页里显示成表格，请下载后查看。", 415)
    from openpyxl import load_workbook
    try:
        book = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    except Exception:
        raise Rejected("这份 Excel 无法读取，请下载后用 Excel 打开。", 415) from None
    try:
        for index, sheet in enumerate(book.worksheets):
            if index >= TABLE_LIMITS["sheets"]:
                break
            rows, truncated = [], False
            for i, row in enumerate(sheet.iter_rows(values_only=True)):
                if i >= TABLE_LIMITS["rows"]:
                    truncated = True
                    break
                rows.append([_cell(v) for v in row[:TABLE_LIMITS["cols"]]])
            while rows and not any(rows[-1]):
                rows.pop()
            width = max((len(r) for r in rows), default=0)
            while width and not any(len(r) >= width and r[width - 1] for r in rows):
                width -= 1
            sheets.append({"name": sheet.title, "rows": [r[:width] for r in rows], "truncated": truncated})
    finally:
        book.close()
    return sheets


def _object():
    if request.content_length and request.content_length > 64 * 1024:
        raise Rejected("表单内容过长。", 413)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise Rejected("请提交有效的表单。")
    return data


def _revision(value):
    if isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,9}", value):
        value = int(value)
    if type(value) is not int or value < 1:
        raise Rejected("单据版本无效，请刷新后重试。")
    return value


def _visible_case(case, actor):
    flow = rules_for(case)
    deleted = bool(case.get("deleted"))
    manage = can_manage(case, actor)
    kinds = {} if deleted else dict(flow.upload_kinds(case, actor["id"]))
    if manage and not deleted:
        kinds[IMAGE_KIND] = flow.ATTACHMENT_LABELS[IMAGE_KIND]
    return case | {
        "workflow_version": version_of(case),
        "available_actions": [] if deleted else flow.available_actions(case, actor["id"]),
        "upload_kinds": kinds,
        "can_manage": manage,
    }


def _domain_call(operation, *args):
    try:
        return operation(*args)
    except Rejected:
        raise
    except PermissionError as exc:
        raise Rejected(str(exc), 403) from exc
    except ValueError as exc:
        raise Rejected(str(exc)) from exc


def register_sampling(bp, store, users):
    # These are the portal's existing product-document policies.
    from .routes import MAX_UPLOAD, EXTENSIONS
    sampling = SamplingStore(store.root)

    def staff():
        return [u for u in users() if internal(u)]

    def active_users():
        return [{k: u.get(k) for k in ("id", "username", "display_name", "department_id")} for u in staff()]

    def page(case_id, version, missing=False):
        actor = g.workflow_actor
        flow = RULES[version]
        pools = role_pools(staff())
        qc = is_qc(actor)
        boot = {
            "csrf": session.setdefault("product_workflow_csrf", secrets.token_urlsafe(32)),
            "actor": {k: actor.get(k) for k in ("id", "role", "username", "display_name")} | {"is_qc": qc},
            "case_id": case_id,
            "workflow_version": version,
            "step_orders": {v: list(module.STEPS) for v, module in RULES.items()},
            "base_url": url_for(".sampling_home"),
            "users": active_users(),
            # Display names include the shared QC duty; role_order lists only the three duties a case assigns.
            "roles": flow.ROLE_LABELS,
            "role_order": list(flow.ROLES),
            "role_candidates": {role: sorted(ids) for role, ids in pools.items()},
            "can_create": can_create(actor, pools),
            # 签样库：所有人都能看，QC 和管理员能登记领用和归还
            "ledger": True,
            "ledger_register": qc or actor.get("role") == "admin",
            "image_extensions": sorted(IMAGE_EXTENSIONS),
            "decision_labels": {o["value"]: o["label"] for o in flow.passed["options"]},
            "field_labels": flow.FIELD_LABELS,
            "file_labels": flow.ATTACHMENT_LABELS,
            "step_order": list(flow.STEPS),
            "upload_extensions": sorted(EXTENSIONS),
            "upload_max_mb": 20,
            "missing_case": missing,
        }
        return render_template("sampling.html", workflow_boot=boot)

    @bp.after_request
    def private_sampling_response(response):
        if (request.endpoint or "").startswith(bp.name + ".sampling_"):
            response.headers["Cache-Control"] = "private, no-store"
        return response

    @bp.get("/sampling")
    def sampling_home():
        return page(None, CURRENT_VERSION)

    @bp.get("/sampling/<case_id>")
    def sampling_detail(case_id):
        # Recheck permission even when a coworker shares the page URL.
        try:
            version = sampling.case_version(case_id, g.workflow_actor)
        except Rejected as exc:
            if exc.status != 404:
                raise
            # Deleted or not shared with this account: still 404, but a page that leads back to the ledger.
            return page(None, CURRENT_VERSION, missing=True), 404
        return page(case_id, version)

    @bp.route("/sampling/api/cases", methods=["GET", "POST"])
    def sampling_cases():
        actor = g.workflow_actor
        if request.method == "POST":
            data = _object()
            request_id = data.pop("request_id", None)
            if request_id is not None and (
                not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", request_id)
            ):
                raise Rejected("创建请求编号无效。")
            case = _domain_call(sampling.create, data, actor, role_pools(staff()), request_id)
            return jsonify(case=_visible_case(case, actor))
        cases, notices = sampling.overview(actor)
        return jsonify(cases=cases, reminders=notices)

    @bp.get("/sampling/api/cases/<case_id>")
    def sampling_case(case_id):
        case, history, notices = sampling.detail(case_id, g.workflow_actor)
        return jsonify(case=_visible_case(case, g.workflow_actor), history=history, reminders=notices)

    @bp.post("/sampling/api/cases/<case_id>/actions")
    def sampling_action(case_id):
        data = _object()
        action = data.get("action")
        payload = data.get("payload", {})
        if not isinstance(action, str) or not isinstance(payload, dict):
            raise Rejected("步骤或提交内容无效。")
        case = _domain_call(sampling.apply, case_id, g.workflow_actor, _revision(data.get("revision")),
                            action, payload)
        return jsonify(case=_visible_case(case, g.workflow_actor))

    @bp.post("/sampling/api/cases/<case_id>/delete")
    def sampling_delete(case_id):
        # Soft delete: the case leaves the lists and can be restored with its history and files.
        data = _object()
        case = sampling.delete(case_id, g.workflow_actor, _revision(data.get("revision")))
        return jsonify(case=_visible_case(case, g.workflow_actor))

    @bp.post("/sampling/api/cases/<case_id>/restore")
    def sampling_restore(case_id):
        data = _object()
        case = sampling.restore(case_id, g.workflow_actor, _revision(data.get("revision")))
        return jsonify(case=_visible_case(case, g.workflow_actor))

    @bp.post("/sampling/api/cases/batch")
    def sampling_batch():
        """List operations on ticked cases ({op, items:[{id, revision}]}); each case reports its own result."""
        data = _object()
        op, items = data.get("op"), data.get("items")
        if op not in ("delete", "restore"):
            raise Rejected("不支持这项批量操作。")
        if not isinstance(items, list) or not 1 <= len(items) <= 200:
            raise Rejected("请勾选 1 至 200 张打样单。")
        pairs, seen = [], set()
        for item in items:
            case_id = item.get("id") if isinstance(item, dict) else None
            if not isinstance(case_id, str) or not CASE_ID.fullmatch(case_id):
                raise Rejected("勾选的打样单无效，请刷新后重试。")
            if case_id not in seen:
                seen.add(case_id)
                pairs.append((case_id, _revision(item.get("revision"))))
        return jsonify(results=sampling.batch(op, pairs, g.workflow_actor))

    @bp.post("/sampling/api/cases/<case_id>/roles")
    def sampling_reassign(case_id):
        data = _object()
        case = sampling.reassign(case_id, g.workflow_actor, _revision(data.get("revision")),
                                 data.get("role"), data.get("user_id"), role_pools(staff()))
        return jsonify(case=_visible_case(case, g.workflow_actor))

    def registers_loans(actor):
        return is_qc(actor) or actor.get("role") == "admin"

    @bp.get("/sampling/api/ledger")
    def sampling_ledger():
        actor = g.workflow_actor
        return jsonify(items=sampling.ledger(actor, can_register=registers_loans(actor)))

    @bp.post("/sampling/api/ledger/<case_id>/actions")
    def sampling_ledger_action(case_id):
        actor = g.workflow_actor
        if not registers_loans(actor):
            raise Rejected("签样领用和归还由 QC 或管理员在签样库里登记。", 403)
        data = _object()
        action = data.get("action")
        payload = data.get("payload", {})
        if not isinstance(action, str) or not isinstance(payload, dict):
            raise Rejected("步骤或提交内容无效。")
        case = _domain_call(sampling.ledger_apply, case_id, actor, _revision(data.get("revision")), action, payload)
        borrower = actor.get("display_name") or actor.get("username") or ""
        opens = actor.get("role") == "admin" or actor["id"] in case["roles"].values()
        return jsonify(item=ledger_item(case, borrower=borrower, can_register=True, can_open=opens))

    @bp.post("/sampling/api/cases/<case_id>/files")
    def sampling_upload(case_id):
        upload = request.files.get("file")
        if not upload or not upload.filename:
            raise Rejected("请选择资料文件。")
        name = Path(upload.filename.replace("\\", "/")).name
        if len(name) > 200 or any(ord(c) < 32 for c in name) or Path(name).suffix.lower() not in EXTENSIONS:
            raise Rejected("文件类型或名称无效。")
        kind = request.form.get("kind", "")
        if kind == IMAGE_KIND and Path(name).suffix.lower() not in IMAGE_EXTENSIONS:
            raise Rejected("样品图片只支持 JPG、PNG、WEBP 格式。")
        content = upload.stream.read(MAX_UPLOAD + 1)
        if not content:
            raise Rejected("不能上传空文件。")
        if len(content) > MAX_UPLOAD:
            raise RequestEntityTooLarge()
        case = sampling.upload(case_id, g.workflow_actor, _revision(request.form.get("revision")),
                               kind, name, content)
        return jsonify(case=_visible_case(case, g.workflow_actor))

    def send_case_file(case_id, file_id, *, inline):
        try:
            name, content = sampling.download(case_id, g.workflow_actor, file_id)
        except Rejected as exc:
            # A link opened in the browser gets the same 404 page as an unshared case; fetch callers still get JSON.
            wants_page = request.accept_mimetypes.best_match(["application/json", "text/html"]) == "text/html"
            if exc.status != 404 or not wants_page:
                raise
            return page(None, CURRENT_VERSION, missing=True), 404
        mimetype = INLINE_TYPES.get(Path(name).suffix.lower()) if inline else None
        response = send_file(io.BytesIO(content), as_attachment=not mimetype, download_name=name,
                             mimetype=mimetype or "application/octet-stream")
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @bp.get("/sampling/api/cases/<case_id>/files/<file_id>")
    def sampling_file(case_id, file_id):
        return send_case_file(case_id, file_id, inline=False)

    @bp.get("/sampling/api/cases/<case_id>/files/<file_id>/view")
    def sampling_file_view(case_id, file_id):
        """Pictures and PDFs open in the browser (thumbnails, previews); anything else still downloads."""
        return send_case_file(case_id, file_id, inline=True)

    @bp.get("/sampling/api/cases/<case_id>/files/<file_id>/table")
    def sampling_file_table(case_id, file_id):
        """XLSX / CSV shown as a table in the page (DSS 归档核对 previews the Checklist this way)."""
        name, content = sampling.download(case_id, g.workflow_actor, file_id)
        response = jsonify(name=name, sheets=_table(name, content))
        response.headers["Cache-Control"] = "private, no-store"
        return response
