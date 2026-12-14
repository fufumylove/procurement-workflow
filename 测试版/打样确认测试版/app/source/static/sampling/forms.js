"use strict";
/*
 * 打样确认 · 办理表单（草图 11–45）。
 *
 * SP.views.form 渲染 {base}/<id>?act=<动作键>[&from=…]。
 * SP.views.stockform 渲染 {base}?view=stock&case=<id>&act=borrow|return[&from=…]：QC 和管理员在签样库登记领用、归还，
 *   复用同一套领用 / 归还版式，但不显示阶段条和完整流程，只有能打开案件的人才链接案件页，提交到签样库接口。
 * - 动作、字段（key/label/type/options/default/required/min/max/kind/must）和可上传类别都以接口返回为准；
 *   这里只按草图组织版式：少数步骤用专用布局，剩下的字段一律走通用渲染，服务端新增字段不会被漏掉。
 *   旧版流程（V1）的单子全部走通用渲染，不套用四岗流程的说明文字。
 * - 状态确认（type "check" 勾选框、带 must 的 "choice" 单选）默认是未完成状态：没确认前提交按钮是灰色，
 *   按钮旁写明还差哪一项；补充说明、单号、附件一律选填。
 * - 多份附件（type "attachments"：打样设计稿、寄样资料、签回资料）：选中的文件先暂存在本页，提交时按顺序上传
 *   （版本号接力），再提交勾选的附件 id 数组；中途失败时已传上去的不会重复上传。选填的可以空着提交。
 * - 跟着判定结果收起的字段（例如客户判定退回时的收件内容）不提交、不校验，暂存的文件也不上传。
 * - DSS 归档核对：三份文件逐份在页面里预览（PDF 内嵌、图片直接显示、XLSX / CSV 渲染成表格），逐份勾「已核对」；
 *   换版本或上传最终版后，该文件的「已核对」自动取消。
 * - 提交前做必填、数字、日期等前端校验，服务端仍复核；已标出的错误随输入重新核对，汇总条数跟着变。
 * - 409（提交或表单内上传）：重读案件；动作仍可办就按最新字段重绘、保留已填内容并提示核对，否则回到案件页。
 * - 网络中断（结果不确定）：重读后按办理历史判断那次提交是否已成功，可重复办理的动作再交前要二次确认。
 * - 办完或已不能办时用 location.replace 回案件页，浏览器后退不会回到已办完的表单。
 * - 流程抽屉是覆盖层，开关都不重绘表单；表单内重绘只替换表单节点，并把内容记进草稿，
 *   页面被重绘（地址参数变化、后退）时同一版本的单据会恢复已填内容。
 * 只用 SP.h / textContent 生成内容。
 */
(() => {
  const SP = window.SamplingUI;
  if (!SP) return;
  const h = SP.h;
  const BASE = SP.base;

  /* ======================= 小工具 ======================= */
  const val = x => (typeof x === "function" ? x() : x);
  const str = v => (v == null ? "" : String(v));
  const num = v => (/^\d{1,8}$/.test(str(v).trim()) ? Number(str(v).trim()) : null);
  const clip = (s, n) => { const t = str(s).trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
  const CN = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  const cn = n => (n >= 0 && n <= 10 ? CN[n] : String(n));
  const pad = n => String(n).padStart(2, "0");
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")) && new Date(Date.parse(v + "T00:00:00Z")).toISOString().slice(0, 10) === v;
  const addDays = (iso, n) => new Date(Date.parse(iso + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
  /** 与服务端 _anniversary 一致：2 月 29 日顺延到当月最后一天 */
  const addYears = (iso, years) => {
    const [y, m, d] = iso.split("-").map(Number);
    const year = y + years;
    const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
    return `${year}-${pad(m)}-${pad(Math.min(d, last))}`;
  };
  const fields = (...kids) => h("div", { class: "fields" }, kids);
  /** 换掉节点内容（数组会展开，null 会跳过；原生 replaceChildren 不会） */
  const put = (el, ...kids) => { el.replaceChildren(); SP.append(el, kids); return el; };
  /** 拼接文案：中文与英文、数字相接处补一个空格（如「本单还没有 Spec 规格资料」） */
  const joinText = (...parts) => parts.map(str).reduce((acc, p) => {
    const a = acc.slice(-1), b = p.slice(0, 1);
    const latin = /[A-Za-z0-9]/, han = /[\u3400-\u9fff]/;
    return acc + ((latin.test(a) && han.test(b)) || (han.test(a) && latin.test(b)) ? " " : "") + p;
  }, "");
  /** 整页跳回案件页且不留下表单这条历史记录：办完后按浏览器后退，不会回到已办完的表单 */
  const leave = href => { location.replace(href); };
  /** 告诉核心“本页有未提交内容”（核心提供 SP.markDirty 时生效；流程模块目前按输入事件自行判断） */
  const markDirty = on => { if (typeof SP.markDirty === "function") SP.markDirty(!!on); };

  /* ======================= 案件数据 ======================= */
  const ROLE_SHORT = { business: "业务", qa: "QA", purchase: "采购", qc: "QC" };
  // 共用的 QC 步骤不挂在某个人身上（签样库），显示「QC 共用」，不写「待指定」
  const shared = role => SP.isSharedRole(role);
  const who = (c, role) => (shared(role) ? SP.holderName(c, role) : SP.person(SP.holder(c, role)));
  const whoFull = (c, role) => (shared(role) ? who(c, role) : `${SP.roleName(role)} · ${who(c, role)}`);
  const whoShort = (c, role) => (shared(role) ? who(c, role) : `${ROLE_SHORT[role] || SP.roleName(role)} · ${who(c, role)}`);
  const says = SP.says;  // 名字放进句子时按需补空格（见核心 sampling.js）
  const task = (c, key) => (c && c.tasks && c.tasks[key]) || null;
  const taskData = (c, key) => (task(c, key) && task(c, key).data) || {};
  const taskStatus = (c, key) => (task(c, key) ? task(c, key).status : "");
  const events = (c, action) => ((c && c.history) || []).filter(e => e.action === action);
  const lastEvent = (c, action) => { const list = events(c, action); return list[list.length - 1] || null; };
  /** 版本号（V1、V2…）：打样设计稿、样品图片按同名文件编号，其余按同类上传先后（核心 SP.fileVersion） */
  const versionOf = (c, id) => SP.fileVersion(c, SP.attachment(c, id));
  const fileLine = (c, id) => { const file = SP.attachment(c, id); return file ? `${file.name} · ${versionOf(c, id)}` : ""; };
  /** 本案最近一次登记的对方 QA 联系人 */
  const lastContact = c => {
    const hit = [...((c && c.history) || [])].reverse().find(e => e.data && typeof e.data.contact === "string" && e.data.contact.trim());
    return hit ? hit.data.contact : "";
  };
  const pendingReturn = (c, redo) => SP.openReturns(c).find(r => r.redo === redo && r.pending) || null;
  const isV3 = c => SP.versionOf(c) >= 3;
  const batchText = bs => (bs && bs.batch1
    ? `第 ${bs.signed_round || 1} 轮 · ${bs.batch1} ${bs.qty1} 件、${bs.batch2} ${bs.qty2} 件，共 ${bs.quantity} 件`
    : bs && bs.quantity ? `共 ${bs.quantity} 件` : "—");
  /** 本轮签样的批次：[[批号, 件数]]。现在一次采购只有一组；第二轮走查前分两批采购的旧数据逐条列出，不合并 */
  const signedBatches = bs => (bs && bs.batch1 ? [[bs.batch1, bs.qty1], [bs.batch2, bs.qty2]]
    : bs && bs.batch ? [[bs.batch, bs.quantity]] : []);
  /** 「A01 · 5 件」；旧的两批写成「A1 · 2 件；B1 · 3 件」 */
  const batchesText = bs => {
    const list = signedBatches(bs);
    return list.length ? list.map(([b, q]) => `${b} · ${q} 件`).join("；") : bs && bs.quantity ? `共 ${bs.quantity} 件` : "—";
  };
  /** 本轮 DSS 归档状态，用于签样交接的脚注 */
  const archiveLine = c => {
    const st = taskStatus(c, "archive");
    const round = taskData(c, "buy_signed").signed_round;
    if (st === "ready") return "DSS 归档核对可以同时办理。";
    if (st === "done" && (!round || taskData(c, "archive").signed_round === round)) return "本轮 DSS 归档核对已完成。";
    return "";
  };

  /* ======================= 地址：来源、返回、办完去哪 ======================= */
  /** 与核心 safeFrom 同一规则：只接受本模块内的地址（用于解析嵌套在案件地址里的 from） */
  function safePath(value) {
    if (!value) return "";
    try {
      const u = new URL(value, location.origin);
      if (u.origin !== location.origin) return "";
      if (u.pathname !== BASE && !u.pathname.startsWith(BASE + "/")) return "";
      return u.pathname + u.search;
    } catch (_) { return ""; }
  }
  const asURL = path => { try { return path ? new URL(path, location.origin) : null; } catch (_) { return null; } };
  const isCasePath = u => !!u && u.pathname !== BASE && u.pathname.startsWith(BASE + "/");
  const caseIdOf = u => { try { return decodeURIComponent(u.pathname.slice(BASE.length + 1).split("/")[0]); } catch (_) { return ""; } };
  const LEDGER = () => ({ key: "cases", label: "案件台账", href: SP.url.home() });
  /** 来源入口：面包屑第二段和左侧导航高亮（案件地址里再嵌一层 from 时取里面那层） */
  function entryOf(from, depth = 0) {
    const u = asURL(from);
    if (!u) return LEDGER();
    if (isCasePath(u)) return depth < 3 ? entryOf(safePath(u.searchParams.get("from")), depth + 1) : LEDGER();
    const view = u.searchParams.get("view") || "";
    if (view === "todo") return { key: "todo", label: "我的待办", href: from };
    if (view === "reminders") return { key: "reminders", label: "到期提醒", href: from };
    if (view === "stock") return { key: "stock", label: "签样库", href: from };
    return { key: "cases", label: "案件台账", href: from };
  }
  /** 签样库的返回地址：来源是签样库列表时回到它（保留查找、筛选），否则回到签样库首页 */
  function ledgerHome(route) {
    const u = asURL(route.from);
    if (u && !isCasePath(u) && u.searchParams.get("view") === "stock" && !u.searchParams.get("act")) return route.from;
    return SP.url.home({ view: "stock" });
  }
  /** 办完后回到的案件页：来源本身就是本案页面时回到它（保留页签和它自己的 from），否则带上来源 */
  function caseHome(c, route) {
    const u = asURL(route.from);
    if (isCasePath(u) && caseIdOf(u) === String(c.id)) {
      for (const k of ["act", "drawer", "view", "kind"]) u.searchParams.delete(k);
      const q = u.searchParams.toString();
      return u.pathname + (q ? "?" + q : "");
    }
    return SP.url.case(c.id, { from: route.from });
  }
  /** “返回”按钮：回到来源；来源是别的表单时回案件页 */
  function backLink(c, route) {
    const u = asURL(route.from);
    if (!u) return { href: SP.url.case(c.id), label: "返回案件" };
    if (isCasePath(u)) {
      if (u.searchParams.get("act")) return { href: caseHome(c, route), label: "返回案件" };
      if (u.searchParams.get("view") === "flow") return { href: route.from, label: "返回流程图" };
      return { href: route.from, label: "返回案件" };
    }
    return { href: route.from, label: "返回" + entryOf(route.from).label };
  }
  function flowButton(c) {
    if (SP.flow && typeof SP.flow.button === "function") {
      try { const node = SP.flow.button(c); if (node) return node; } catch (_) { /* 流程模块未就绪时降级为链接 */ }
    }
    return SP.button("查看完整流程", { variant: "ghost", icon: "flow", href: SP.url.case(c.id, { view: "flow", from: SP.url.here() }) });
  }

  /* ======================= 右侧上下文面板（原型 sx-*） ======================= */
  const sx = (title, ...kids) => h("section", { class: "sx-panel", "aria-label": title }, h("h2", { class: "sx-title" }, title), kids);
  const sxFoot = text => (text ? h("p", { class: "sx-foot" }, text) : null);
  const sxRows = rows => h("div", { class: "sx-rows" }, rows.filter(Boolean).map(([k, v, full]) =>
    h("div", {}, h("span", {}, k), h("b", { title: full || null }, v == null || v === "" ? "—" : v))));
  const sxPath = (labels, here) => h("ol", { class: "sx-path" }, labels.map((t, i) =>
    h("li", { class: [i === here && "here", i < here && "done"], "aria-current": i === here ? "step" : null }, h("i", { "aria-hidden": "true" }), t)));
  const sxDual = items => h("div", { class: "sx-dual" }, items.map(([label, n, unit, tone]) =>
    h("div", { class: tone || null }, h("span", {}, label), h("strong", {}, n == null || n === "" ? "—" : String(n), h("small", {}, " " + (unit || "件"))))));
  /** 只有一个数（QA 提报数量）：占满一行 */
  const sxOne = (label, n, unit) => h("div", { class: "sx-dual one" }, h("div", { class: "same" }, h("span", {}, label),
    h("strong", {}, n == null || n === "" ? "—" : String(n), h("small", {}, " " + (unit || "件")))));
  const sxBars = (lanes, max) => h("div", { class: "sx-bars" }, lanes.map(([label, n]) => {
    const share = max > 0 && num(n) != null ? Math.min(100, Math.round(num(n) / max * 100)) : 0;
    return h("div", { class: "sx-lane" }, h("b", { title: label }, label), h("i", { "aria-hidden": "true" }, h("u", { style: { width: share + "%" } })),
      h("em", {}, num(n) != null ? num(n) + " 件" : "—"));
  }));

  function parallelPanel(F) {
    const c = F.c, mine = SP.stepOfAction(F.a.key);
    const items = [["buyer", "买手确认样"], ["spec", "Spec"], ["checklist", "Checklist"]].filter(([k]) => task(c, k));
    const all = items.every(([k]) => taskStatus(c, k) === "done");
    return sx("并行准备",
      h("ul", { class: "sx-parallel" }, items.map(([k, label]) => {
        const t = task(c, k);
        const state = k === mine ? "on" : t.status === "done" ? "done" : "";
        return h("li", { class: state || null }, h("i", { "aria-hidden": "true" }), h("b", {}, label), h("span", {}, whoShort(c, t.role)),
          h("em", {}, k === mine ? "本页" : t.status === "done" ? "已完成" : "待办理"));
      })),
      sxFoot(all ? "三项已齐备；QA 样寄出时会记录所用的资料版本。" : "三项齐备后，QA 即可登记寄样。"));
  }
  /** 本轮 QA 样：现在只有「寄样 / 客户判定」两步（here 按三步写：0 寄样、1 客户收样、2 客户判定）；旧单还有客户收样 */
  function qaRoundPanel(F, { here, round, batch, spec, checklist, foot, tracking }) {
    const c = F.c;
    const withReceive = !!task(c, "receive");
    return sx("本轮 QA 样", withReceive ? sxPath(["寄样", "客户收样", "客户判定"], here) : sxPath(["寄样", "客户判定"], here >= 2 ? 1 : 0),
      sxRows([["样品批次", `${batch || "待填写"} · 第 ${round} 轮`],
        tracking ? ["快递单号", tracking] : null,
        ["随样资料", `Spec ${versionOf(c, spec) || "—"} / Checklist ${versionOf(c, checklist) || "—"}`]]),
      sxFoot(foot));
  }
  function qtyPanel(F, qa, biz) {
    const c = F.c, a = num(qa), b = num(biz);
    const same = a != null && a === b;
    return sx("数量核对", sxDual([[whoShort(c, "qa"), a, "件", same ? "same" : ""], [whoShort(c, "business"), b, "件", same ? "same" : ""]]),
      sxFoot(same ? `双方一致：${a} 件。采购按该数量交付。` : "双方确认数量一致后，采购按该数量交付。"));
  }
  function testBasisPanel(F, withLab) {
    const c = F.c, qs = taskData(c, "qa_sample"), lab = taskData(c, "lab");
    const req = taskData(c, "judge").requirements;
    return sx("测试依据", sxRows([
      ["随样 Checklist", fileLine(c, qs.checklist) || "—"],
      qs.batch ? ["QA 样", `${qs.batch} · ${qs.qa_version || ""}`] : null,
      // 客户测试要求现在是选填：没填时写「未填写」
      ["客户测试要求", req ? clip(req, 38) : "未填写", req || null],
      taskData(c, "buy_test").quantity ? ["测试样", taskData(c, "buy_test").quantity + " 件"] : null,
      withLab && lab.lab ? ["实验室", `${lab.lab} · ${SP.fmtDate(lab.test_date)}`] : null,
    ]), sxFoot("依据随 QA 样寄出的 Checklist。"));
  }
  function signPathPanel(F, here) {
    const td = lastEvent(F.c, "test_decision");
    const once = isV3(F.c); // 现在签样一次采购；旧版（V2）分两批
    return sx("从测试到签样", sxPath(["收到报告", "确定件数", once ? "采购签样" : "分批采购"], here),
      sxRows([["测试判定", td ? `${SP.decisionLabel(td.data.decision)} · ${SP.fmtDate(td.at)}` : "—"], once ? null : ["分批要求", "两批各至少 1 件"]]));
  }
  /** 本轮签样：批号 · 件数（旧的两批逐条列出）和轮次；labels 给出交接进度 */
  function signedPanel(F, { title = "本轮签样", labels, here = 0, foot } = {}) {
    const bs = taskData(F.c, "buy_signed");
    const list = signedBatches(bs);
    return sx(title, labels ? sxPath(labels, here) : null,
      sxRows([...(list.length ? list.map(([b, q]) => ["批号", `${b} · ${q} 件`]) : [["数量", bs.quantity ? bs.quantity + " 件" : "—"]]),
        ["轮次", `第 ${bs.signed_round || 1} 轮`]]),
      sxFoot(val(foot)));
  }
  function batchesPanel(title, b1, q1, b2, q2, foot) {
    const total = (num(q1) || 0) + (num(q2) || 0);
    return sx(title, sxBars([[b1 || "第一批", q1], [b2 || "第二批", q2]], total), sxFoot(foot));
  }
  function roundBatches(F, title) {
    const bs = taskData(F.c, "buy_signed");
    return batchesPanel(title || "本轮两批签样", bs.batch1, bs.qty1, bs.batch2, bs.qty2, `本轮合计 ${bs.quantity || "—"} 件 · 第 ${bs.signed_round || 1} 轮`);
  }
  function handoverPanel(F, title, labels, here) {
    const c = F.c, bs = taskData(c, "buy_signed");
    return sx(title, sxPath(labels, here),
      sxRows([["办理人", whoFull(c, "qa")], ["样品", `第 ${bs.signed_round || 1} 轮 · ${bs.quantity || "—"} 件`]]), sxFoot(archiveLine(c)));
  }
  function stockPanel(F) {
    const st = SP.stock(F.c);
    return sx("本轮库存", sxBars([["在库", st.available], ["借出", st.out]], st.stocked),
      sxFoot(`签样总数 ${st.stocked} 件${st.location ? " · " + st.location : ""}`));
  }

  /* ======================= 左侧小块 ======================= */
  function readBox(label, value, opts = {}) {
    const content = value instanceof Element && value.classList.contains("box") ? value
      : h("div", { class: "box read" }, value == null || value === "" ? "—" : value);
    return h("div", { class: ["field", opts.wide && "wide", opts.cls] }, h("span", { class: "flabel" }, label), content,
      opts.hint ? h("p", { class: "fhint" }, opts.hint) : null);
  }
  /** 上一轮的退回意见（橙色左边框） */
  const historyBox = rows => h("section", { class: "fm-history", "aria-label": "上一轮意见" },
    h("dl", {}, rows.filter(Boolean).map(([k, v]) => [h("dt", {}, k), h("dd", {}, v || "—")])));
  const batchCard = (title, ...kids) => h("section", { class: "fm-batch", "aria-label": title }, h("h3", {}, title), h("div", { class: "fields" }, kids));

  /* ======================= 字段控件 ======================= */
  const NOT_AFTER_TODAY = new Set(["test_date", "received_on", "stock_date", "sample_start", "test_start"]);
  const EXPIRES = { sample_expires: "sample_start", test_expires: "test_start" };
  const FIXED_QTY = new Set(["buy_test", "stock", "buy_signed"]);
  /** 退回时变为必填的字段（与服务端 _prepare 一致）：旧单（V1）的 QA 样退回还要客户测试要求；现在只要修改意见 */
  const RETURN_REQUIRED = { judge: ["feedback", "requirements"], test_decision: ["feedback"], sign_decision: ["feedback"] };
  const RETURN_REQUIRED_V3 = { judge: ["feedback"], test_decision: ["feedback"], client_result: ["feedback"] };
  /** 通过时变为必填的字段：客户判定通过时要填回签样收件日期 */
  const PASS_REQUIRED = { client_result: ["received_on"] };
  /** 版本号按“同名文件”编号的附件类别（与核心 SP.fileVersion 一致）；其余类别按上传先后，不写“同名新版本” */
  const NAMED_KINDS = new Set(["artwork", "sample_image"]);
  const srOnly = text => h("span", { class: "visually-hidden" }, text);
  /** 去掉标签里服务端写的“（退回时必填）”“（选填，…）”等，改由界面统一标注 */
  const cleanLabel = label => str(label).replace(/（[^（）]*(必填|选填|时填写)[^（）]*）\s*$/, "").trim();
  let seq = 0;

  // 上传被拒时错误里只写原因；支持的格式和大小写在字段提示里（出错时那行提示一定显示），不重复两遍。
  function fileProblem(file) {
    const exts = (SP.boot.upload_extensions || []).map(e => String(e).toLowerCase());
    const m = /\.([a-z0-9]+)$/i.exec(file.name || "");
    const max = SP.boot.upload_max_mb || 20;
    if (!m) return "文件缺少扩展名，无法识别格式。";
    if (exts.length && !exts.includes("." + m[1].toLowerCase())) return `不支持 ${m[1].toUpperCase()} 格式。`;
    if (!file.size) return "不能上传空文件。";
    if (file.size > max * 1048576) return `文件有 ${SP.fileSize(file.size)}，超过 ${max} MB。`;
    if (file.name.length > 200) return "文件名太长（最多 200 字），请改短后再上传。";
    return "";
  }
  function uploadError(err) {
    if (err.status === 413) return `文件超过 ${SP.boot.upload_max_mb || 20} MB 的大小限制。`;
    if (err.status === 400) return err.message || "文件无法上传。";
    return err.message || "上传没有完成，请稍后重试。";
  }
  /** 上传一份文件到本单（multipart：revision、kind、file），返回 {case}（revision +1） */
  function sendFile(c, kind, file) {
    const body = new FormData();
    body.set("revision", String(c.revision));
    body.set("kind", kind);
    body.set("file", file);
    return SP.api(SP.apiPath(c.id) + "/files", body);
  }
  /** 服务端把新附件追加在末尾：取这一类里最后一个、发送时还没有的文件（不会选中另一窗口同时上传的同类文件） */
  function newestFile(cur, sentWith, kind) {
    const had = new Set(((sentWith && sentWith.attachments) || []).map(x => String(x.id)));
    return [...((cur && cur.attachments) || [])].reverse().find(x => x.kind === kind && !had.has(String(x.id))) || null;
  }
  /** 网络中断后核对：发送前没有、名称和大小都对得上的同类附件，就是那次其实已经传上去的文件 */
  function landedFile(cur, before, kind, file) {
    const had = new Set((before || []).map(String));
    return ((cur && cur.attachments) || []).find(x => x.kind === kind && !had.has(String(x.id)) && x.name === file.name && Number(x.size) === file.size) || null;
  }

  /* 暂存文件的本地预览地址（object URL）：从暂存里删除、上传成功或离开页面时释放。
     同一个文件在表单重绘、草稿恢复后沿用同一个地址。 */
  const blobUrls = new Map();
  const blobUrl = file => { if (!blobUrls.has(file)) blobUrls.set(file, URL.createObjectURL(file)); return blobUrls.get(file); };
  const dropBlob = file => { const u = blobUrls.get(file); if (u) { URL.revokeObjectURL(u); blobUrls.delete(file); } };
  window.addEventListener("pagehide", ev => {
    if (ev.persisted) return; // 进往返缓存的页面回来时草稿还在，预览地址要继续用
    for (const u of blobUrls.values()) URL.revokeObjectURL(u);
    blobUrls.clear();
  });

  function initialValue(F, f, opts) {
    const kept = F.state.preserved;
    if (!opts.fixed && kept && Object.prototype.hasOwnProperty.call(kept, f.key) && fits(F, f, kept[f.key])) return str(kept[f.key]);
    if (f.default != null && f.default !== "") return str(f.default);
    if (opts.fallback != null) return str(val(opts.fallback));
    return "";
  }
  function fits(F, f, v) {
    if (v == null) return false;
    if (f.type === "attachment") return v === "" || SP.filesOf(F.state.c, f.kind || f.key).some(x => String(x.id) === String(v));
    if (f.type === "select" || f.type === "choice") return v === "" || (f.options || []).some(o => String(o.value) === String(v));
    return true;
  }

  /** 生成一个字段：返回 {node, get, set, sync, setError, clearError, focus}；opts 由布局决定 */
  function makeControl(F, f, opts) {
    const id = `fm-${f.key}-${++seq}`;
    const errId = id + "-err", hintId = id + "-hint";
    const labelOf = () => val(opts.label) || cleanLabel(f.label);
    const labelText = h("span", {}, labelOf());
    const optMark = h("span", { class: "opt" });
    const errEl = h("p", { class: "ferror", id: errId, hidden: true });
    const hintEl = h("p", { class: "fhint", id: hintId, hidden: true });
    const setHint = text => { hintEl.textContent = text || ""; hintEl.hidden = !text; };
    const described = `${hintId} ${errId}`;
    const ctl = { f, key: f.key, opts, invalidTargets: [], errorKind: "", errorText: "" };
    // 改动后由表单统一重新核对已标出的错误（改好的收起，仍不对的保留），见 renderForm 的 F.onChanged
    const changed = () => F.changed(ctl);
    let body, label, focusEl;
    const kind = opts.fixed ? "fixed" : opts.bound ? "bound" : opts.as || f.type;

    if (kind === "fixed") {
      // 数量由前序步骤确定，服务端要求相等：只读显示，提交时带上
      const fixedValue = str(f.default);
      ctl.get = () => fixedValue;
      label = h("span", { class: "flabel", id: id + "-label" }, labelText);
      body = h("div", { class: "box read", id, "aria-labelledby": id + "-label" }, val(opts.display) || (fixedValue + " 件"));
    } else if (kind === "bound") {
      // 绑定的文件（test_decision 的 Checklist）：显示文件卡，提交绑定的值
      const bound = str(f.default) || str(((f.options || [])[0] || {}).value);
      const file = SP.attachment(F.state.c, bound);
      ctl.get = () => bound;
      label = h("span", { class: "flabel" }, labelText);
      body = file ? h("div", { class: "fm-bound" }, SP.fileChip(F.state.c, file), h("span", { class: "fm-filemeta" }, versionOf(F.state.c, bound)))
        : h("div", { class: "box read" }, ((f.options || [])[0] || {}).label || "—");
    } else if (kind === "decision") {
      const init = initialValue(F, f, opts);
      const labelId = id + "-label";
      const radios = (f.options || []).map(o => h("input", { type: "radio", name: id, value: str(o.value), checked: str(o.value) === init, onchange: changed }));
      label = h("span", { class: "flabel", id: labelId }, labelText);
      body = h("div", { class: "choice" }, radios.map((r, i) => h("label", { class: ["radio", r.value === "return" && "warn"] }, r, (f.options[i] || {}).label)));
      ctl.group = h("div", { class: "fm-radiogroup", role: "radiogroup", "aria-labelledby": labelId, "aria-describedby": described }, label, body);
      ctl.get = () => { const r = radios.find(x => x.checked); return r ? r.value : ""; };
      ctl.set = v => radios.forEach(r => { r.checked = r.value === str(v); });
      focusEl = radios.find(r => r.checked) || radios[0];
      ctl.focus = () => (radios.find(r => r.checked) || radios[0]).focus();
      ctl.invalidTargets = [ctl.group];
    } else if (kind === "choice") {
      // 状态单选（「已收到 / 未收到」「已寄出 / 未寄出」）：默认选服务端给的 default（未完成）；
      // 带 must 的要选到 must 才能提交，提交按钮在这之前是灰色（见 renderForm 的 syncBusy）
      const init = initialValue(F, f, opts);
      const labelId = id + "-label";
      const yes = str(f.must || "yes");
      const options = f.options || [];
      const radios = options.map(o => h("input", { type: "radio", name: id, value: str(o.value), checked: str(o.value) === init, onchange: changed }));
      label = h("span", { class: "flabel", id: labelId }, labelText);
      body = h("div", { class: "choice" }, radios.map((r, i) => h("label", { class: ["radio", r.value !== yes && "neg"] }, r, (options[i] || {}).label)));
      ctl.group = h("div", { class: "fm-radiogroup fm-choice", role: "radiogroup", "aria-labelledby": labelId, "aria-describedby": described }, label, body);
      ctl.get = () => { const r = radios.find(x => x.checked); return r ? r.value : ""; };
      ctl.set = v => radios.forEach(r => { r.checked = r.value === str(v); });
      const mustLabel = () => str((options.find(o => str(o.value) === str(f.must)) || {}).label || f.must);
      ctl.unconfirmed = () => (f.must != null && f.must !== "" && ctl.get() !== str(f.must) ? { key: f.key, verb: "选", text: mustLabel() } : null);
      focusEl = radios.find(r => r.checked) || radios[0];
      ctl.focus = () => { const r = radios.find(x => x.checked) || radios[0]; if (r) r.focus(); };
      ctl.invalidTargets = [ctl.group];
    } else if (kind === "check") {
      // 状态确认（「已提交」「已核对」）：默认不勾，勾上才能提交。guard 返回它所对应的文件：
      // 保留下来的勾选只在仍是同一份文件时恢复（例如上传最终版遇到冲突、按最新内容重绘后）
      const guard = opts.guard || null;
      const kept = F.state.preserved && Object.prototype.hasOwnProperty.call(F.state.preserved, f.key) ? F.state.preserved[f.key] : undefined;
      const init = kept && typeof kept === "object" ? !!kept.on && (!guard || str(kept.for) === str(guard())) : kept === true;
      const full = cleanLabel(f.label);
      const box = h("input", { type: "checkbox", id, name: f.key, checked: init, "aria-describedby": described, onchange: changed,
        "aria-label": opts.checkText && opts.checkText !== full ? full : null });
      label = h("label", { class: "fm-check", for: id }, box, h("span", { class: "fm-checktext" }, opts.checkText || labelText));
      ctl.input = box;
      ctl.get = () => box.checked;
      ctl.set = v => { box.checked = v === true; };
      if (guard) ctl.keep = () => ({ on: box.checked, for: str(guard()) });
      ctl.unconfirmed = () => (box.checked ? null : { key: f.key, verb: "勾选", text: labelOf() });
      focusEl = box;
      ctl.invalidTargets = [box];
    } else if (kind === "attachment") {
      label = h("label", { class: "flabel", for: id, id: id + "-label" }, labelText, optMark);
      // 买手确认记录：多文件逐条列出（其它 attachment 字段保持单文件控件不变）
      if ((f.kind || f.key) === "buyer_check") attachmentMultiControl(F, f, opts, ctl, { id, described, changed, label });
      else attachmentControl(F, f, opts, ctl, { id, described, changed, label });
      body = ctl.body;
      focusEl = ctl.focusEl;
    } else if (kind === "attachments") {
      // 多份文件：标签说明整组（role=group），没有单个可关联的输入框
      label = h("span", { class: "flabel", id: id + "-label" }, labelText, optMark);
      attachmentsControl(F, f, opts, ctl, { id, described, changed, labelId: id + "-label" });
      body = ctl.body;
    } else {
      const init = initialValue(F, f, opts);
      let input;
      if (kind === "select") {
        input = h("select", { id, name: f.key, "aria-describedby": described, onchange: changed },
          h("option", { value: "" }, val(opts.prompt) || "请选择"),
          (f.options || []).map(o => h("option", { value: str(o.value) }, o.label)));
        input.value = (f.options || []).some(o => str(o.value) === init) ? init : "";
        body = input;
      } else if (kind === "textarea") {
        input = h("textarea", { id, name: f.key, rows: opts.rows || 3, maxlength: 2000, "aria-describedby": described, oninput: changed, value: init });
        body = input;
      } else if (kind === "number") {
        input = h("input", { id, name: f.key, type: "text", inputmode: "numeric", autocomplete: "off", maxlength: 8, "aria-describedby": described, oninput: changed, value: init });
        body = h("div", { class: "withunit" }, input, h("span", { class: "unit" }, opts.unit || "件"));
      } else if (kind === "date") {
        input = h("input", { id, name: f.key, type: "date", min: val(opts.min), max: val(opts.max), "aria-describedby": described, oninput: changed, onchange: changed, value: init });
        body = input;
      } else {
        input = h("input", { id, name: f.key, type: "text", maxlength: 500, autocomplete: "off", "aria-describedby": described, oninput: changed, value: init });
        body = input;
      }
      label = h("label", { class: "flabel", for: id }, labelText, optMark);
      ctl.input = input;
      ctl.get = () => input.value.trim();
      ctl.set = v => { input.value = str(v); };
      focusEl = input;
      ctl.invalidTargets = [input];
    }
    if (kind === "decision") {
      ctl.node = h("div", { class: ["field", "wide", "fm-decision"] }, ctl.group, hintEl, errEl);
    } else if (kind === "choice") {
      ctl.node = h("div", { class: ["field", opts.wide && "wide", "fm-choicefield", opts.cls] }, ctl.group, hintEl, errEl);
    } else if (kind === "check") {
      ctl.node = h("div", { class: ["field", opts.wide && "wide", "fm-checkfield", opts.cls] }, label, hintEl, errEl);
    } else {
      if (kind === "fixed" || kind === "bound") label.append(optMark);
      ctl.node = h("div", { class: ["field", opts.wide && "wide", opts.cls] }, label, body, hintEl, errEl);
    }
    ctl.focus = ctl.focus || (() => focusEl && focusEl.focus());
    ctl.required = () => F.isRequired(f);
    ctl.sync = () => {
      labelText.textContent = labelOf();
      const req = ctl.required();
      // 勾选和单选是状态确认，不标「（选填）」
      optMark.textContent = req || kind === "fixed" || kind === "bound" || kind === "check" || kind === "choice" ? "" : "（选填）";
      const target = kind === "decision" || kind === "choice" ? ctl.group : ctl.input || (ctl.select && ctl.selectShown && ctl.selectShown() ? ctl.select : null);
      if (target) target.setAttribute("aria-required", req ? "true" : "false");
      if (ctl.input && (kind === "text" || kind === "textarea" || kind === "number")) {
        const ph = val(opts.placeholder);
        ctl.input.placeholder = ph != null ? ph : req ? "" : "选填";
      }
      if (ctl.onSync) ctl.onSync();
      setHint([val(opts.liveHint) || val(opts.hint) || autoHint(f, kind), ctl.extraHint ? ctl.extraHint() : ""].filter(Boolean).join(""));
    };
    ctl.hasError = () => !errEl.hidden;
    /** kind：validation（提交前校验）/ upload（上传被拒，只在这个字段再次改动时收起） */
    ctl.setError = (msg, errKind = "validation") => {
      errEl.replaceChildren(SP.icon("alert", "sm"), h("span", {}, msg));
      errEl.hidden = false;
      ctl.errorKind = errKind;
      ctl.errorText = msg;
      ctl.node.classList.add("invalid");
      ctl.invalidTargets.forEach(t => t.setAttribute("aria-invalid", "true"));
      if (ctl.isFile) ctl.sync(); // 附件字段出错时显示格式与大小说明
    };
    ctl.clearError = () => {
      if (errEl.hidden) return;
      errEl.hidden = true;
      errEl.replaceChildren();
      ctl.errorKind = "";
      ctl.errorText = "";
      ctl.node.classList.remove("invalid");
      ctl.invalidTargets.forEach(t => t.removeAttribute("aria-invalid"));
      if (ctl.isFile) ctl.sync();
    };
    return ctl;
  }
  function autoHint(f, kind) {
    if (kind === "date" && NOT_AFTER_TODAY.has(f.key)) return "不晚于今天。";
    if (kind === "number" && f.min > 1) return `至少 ${f.min} 件。`;
    if (kind === "attachments") return NAMED_KINDS.has(f.kind || f.key) ? "可以一次选多份。同名文件重新上传算新版本，不同文件并列存放。"
      : "可以一次选多份，提交时按顺序上传。";
    return "";
  }

  /**
   * 附件：已选文件显示为文件卡（与草图一致，不再重复一个内容相同的下拉框）。
   * - 卡片右侧是「更换文件」（本单同类有多份时，点开才显示下拉框）和「上传新文件」（选了就自动上传并选中）；
   * - 还没选文件时显示说明（必填 / 选填措辞不同）、下拉框（本单有同类文件时）和上传按钮；
   * - 支持的格式和大小只在还没选文件或上传被拒时显示，错误里只写原因。
   */
  function attachmentControl(F, f, opts, ctl, { id, described, changed, label }) {
    const kind = f.kind || f.key;
    const canUpload = () => !!(F.state.c.upload_kinds && F.state.c.upload_kinds[kind]);
    let value = initialValue(F, f, opts);
    let open = false; // 已选文件时下拉框默认收起，点「更换文件」展开
    let busy = false, locked = false;
    let shownKey = "";
    const upId = id + "-up", pickId = id + "-pick", labelId = id + "-label";
    const select = h("select", { id, name: f.key, "aria-describedby": described });
    const pick = h("div", { class: "fm-filepick", id: pickId }, select);
    const info = h("span", { class: "fm-fileinfo" });
    const picker = h("input", { type: "file", class: "visually-hidden", tabindex: "-1", "aria-hidden": "true", accept: SP.uploadAccept() });
    const upBtn = SP.button(opts.uploadLabel || "上传新文件", { variant: "ghost", icon: "upload", small: true, onClick: () => picker.click() });
    upBtn.id = upId;
    upBtn.setAttribute("aria-describedby", described);
    const changeText = h("span", { class: "btxt" });
    const changeBtn = h("button", { type: "button", class: "linkbtn fm-act", "aria-controls": pickId, "aria-expanded": "false", onclick: () => {
      open = !open;
      paint();
      if (open) select.focus();
    } }, SP.icon("swap", "sm"), changeText);
    const acts = h("span", { class: "fm-fileacts" }, changeBtn, upBtn);
    const box = h("div", { class: "fm-filebox" }, info, acts);
    const status = h("p", { class: "fm-upstatus", role: "status" });
    const files = () => SP.filesOf(F.state.c, kind).slice().reverse();
    const chosen = () => { const file = SP.attachment(F.state.c, value); return file && file.kind === kind ? file : null; };
    const what = () => val(opts.label) || cleanLabel(f.label);
    const emptyText = () => {
      if (!F.isRequired(f)) return "还没有选择文件，可以空着提交。";
      if (files().length) return canUpload() ? `尚未选择文件，可从本单已上传的文件中选择，或${opts.uploadLabel || "上传新文件"}。` : "尚未选择文件，请从本单已上传的文件中选择。";
      return canUpload() ? joinText("本单还没有", what(), "，请上传文件。") : joinText("本单还没有", what(), "。");
    };
    const optionText = file => [file.name, versionOf(F.state.c, file.id), SP.fmtDateTime(file.created), String(file.id) === str(opts.currentId) ? "现行" : ""].filter(Boolean).join(" · ");
    const pickShown = () => !!files().length && (!chosen() || open);
    /** 卡片内容：只在文件或说明文字变化时重建，避免打断焦点 */
    function paintBox() {
      const file = chosen();
      const key = file ? "f" + file.id + "|" + versionOf(F.state.c, file.id) : "e" + emptyText();
      box.classList.toggle("fm-empty", !file); // 不用核心的 .empty（那是整块空状态的样式，会把按钮图标放大）
      if (key === shownKey) return;
      shownKey = key;
      put(info, file
        ? [h("span", { class: ["format", SP.fileExt(file.name)] }, SP.fileExt(file.name).slice(0, 4)),
          h("a", { class: "fm-filename", href: SP.url.file(F.state.c.id, file.id), title: "下载 " + file.name }, file.name),
          h("span", { class: "fm-filemeta" }, [versionOf(F.state.c, file.id), SP.person(file.uploader_id), SP.fmtDateTime(file.created)].filter(Boolean).join(" · "))]
        : h("span", { class: "muted" }, emptyText()));
    }
    function paint() {
      const file = chosen();
      if (!file) open = false;
      const showPick = pickShown();
      pick.hidden = !showPick;
      changeBtn.hidden = !(file && files().length > 1);
      changeBtn.setAttribute("aria-expanded", file && open ? "true" : "false");
      changeText.textContent = open ? "收起" : opts.changeLabel || "更换文件";
      upBtn.hidden = !canUpload();
      // 已选文件时按钮是卡片里的文字链接；没选时是醒目的次按钮
      upBtn.className = (file ? "linkbtn fm-act" : "ghost small fm-act") + (busy ? " busy" : "");
      if (showPick) label.htmlFor = id; else label.removeAttribute("for");
      paintBox();
      if (ctl.sync) ctl.sync();
    }
    function fill() {
      const list = files();
      put(select, h("option", { value: "" }, list.length ? "选择本单已上传的文件" : "本单还没有这类文件"),
        list.map(file => h("option", { value: String(file.id) }, optionText(file))));
      select.value = list.some(x => String(x.id) === str(value)) ? str(value) : "";
      value = select.value;
      paint();
    }
    select.addEventListener("change", () => {
      value = select.value;
      status.textContent = "";
      const wasOpen = open && !!chosen();
      if (wasOpen) open = false;
      paint();
      if (wasOpen) changeBtn.focus(); // 换好后收起下拉框，焦点回到「更换文件」
      changed();
    });
    select.addEventListener("keydown", ev => {
      if (ev.key !== "Escape" || !open || !chosen()) return;
      ev.preventDefault();
      open = false;
      paint();
      changeBtn.focus();
    });
    picker.addEventListener("change", () => {
      const file = picker.files && picker.files[0];
      picker.value = "";
      if (file) F.upload(ctl, kind, file);
    });
    ctl.select = select;
    ctl.selectShown = () => !pick.hidden;
    ctl.onSync = paintBox; // 必填 / 选填会随判定变化，说明文字跟着改
    ctl.extraHint = () => (canUpload() && !opts.compact && (!chosen() || ctl.errorKind === "upload") ? SP.uploadHint() : "");
    ctl.canUpload = canUpload;
    ctl.body = h("div", { class: "fm-file", role: "group", "aria-labelledby": labelId }, box, pick, picker, status);
    ctl.focusEl = select;
    ctl.focus = () => (!pick.hidden ? select : !upBtn.hidden ? upBtn : changeBtn).focus();
    ctl.invalidTargets = [select, box];
    ctl.get = () => value;
    ctl.set = v => { value = str(v); fill(); };
    ctl.refresh = fill;
    ctl.choose = fileId => { value = str(fileId); open = false; fill(); };
    ctl.setStatus = (text, tone) => { status.textContent = text || ""; status.className = "fm-upstatus" + (tone ? " " + tone : ""); };
    ctl.setBusy = on => { busy = !!on; upBtn.disabled = busy || locked; select.disabled = busy; changeBtn.disabled = busy; upBtn.classList.toggle("busy", busy); };
    /** 别的附件正在上传时先不让传：同一张单的上传要按顺序拿版本号，同时传会互相冲突 */
    ctl.lockUpload = on => { locked = !!on; upBtn.disabled = busy || locked; };
    ctl.isFile = true;
    ctl.kind = kind;
    fill();
  }

  /**
   * 多文件附件控件（用于“买手确认记录”）：
   * 上传的文件逐条列在内容框内，可逐条移除；值为 id 数组，兼容旧单的单个 id。
   * 移除只从本字段列表删掉 id，不删案件附件本身（系统无单文件删除接口）。
   */
  function attachmentMultiControl(F, f, opts, ctl, { id, described, changed, label }) {
    const kind = f.kind || f.key;
    const canUpload = () => !!(F.state.c.upload_kinds && F.state.c.upload_kinds[kind]);
    const asIds = v => {
      if (Array.isArray(v)) return v.map(str).filter(Boolean);
      const s = str(v);
      return s ? [s] : [];
    };
    let value = asIds(initialValue(F, f, opts));
    let busy = false, locked = false;
    const labelId = id + "-label";
    const list = h("div", { class: "fm-multifile-list" });
    const picker = h("input", { type: "file", class: "visually-hidden", tabindex: "-1", "aria-hidden": "true", accept: SP.uploadAccept() });
    const upBtn = SP.button(opts.uploadLabel || "上传新文件", { variant: "ghost", icon: "upload", small: true, onClick: () => picker.click() });
    upBtn.id = id + "-up";
    upBtn.setAttribute("aria-describedby", described);
    const status = h("p", { class: "fm-upstatus", role: "status" });
    const chosenFiles = () => value.map(v => SP.attachment(F.state.c, v)).filter(file => file && file.kind === kind);
    const what = () => val(opts.label) || cleanLabel(f.label);
    const emptyText = () => {
      if (!F.isRequired(f)) return "还没有选择文件，可以空着提交。";
      return canUpload() ? joinText("本单还没有", what(), "，请上传文件。") : joinText("本单还没有", what(), "。");
    };
    /** 只重绘列表与按钮，不调用 ctl.sync（onSync 指向它，避免 sync→paint→sync 递归） */
    function paintBox() {
      const files = chosenFiles();
      if (!files.length) {
        put(list, h("span", { class: "muted" }, emptyText()));
      } else {
        put(list, files.map(file => h("div", { class: "fm-multifile-row" },
          h("span", { class: ["format", SP.fileExt(file.name)] }, SP.fileExt(file.name).slice(0, 4)),
          h("a", { class: "fm-filename", href: SP.url.file(F.state.c.id, file.id), title: "下载 " + file.name }, file.name),
          h("span", { class: "fm-filemeta" }, [versionOf(F.state.c, file.id), SP.person(file.uploader_id), SP.fmtDateTime(file.created)].filter(Boolean).join(" · ")))));
      }
      upBtn.hidden = !canUpload();
      upBtn.className = "ghost small fm-act" + (busy ? " busy" : "");
      label.htmlFor = upBtn.id;
    }
    function paint() {
      paintBox();
      if (ctl.sync) ctl.sync();
    }
    picker.addEventListener("change", () => {
      const file = picker.files && picker.files[0];
      picker.value = "";
      if (file) F.upload(ctl, kind, file);
    });
    ctl.body = h("div", { class: "fm-file", role: "group", "aria-labelledby": labelId }, list, upBtn, picker, status);
    ctl.focusEl = upBtn;
    ctl.focus = () => upBtn.focus();
    ctl.invalidTargets = [list];
    ctl.get = () => value.slice();
    ctl.set = v => { value = asIds(v); paint(); };
    ctl.refresh = paint;
    ctl.choose = fileId => { const s = str(fileId); if (s && !value.includes(s)) value.push(s); paint(); };
    ctl.keep = () => ({ on: value.slice(), for: value.join(",") });
    ctl.onSync = paintBox;
    ctl.extraHint = () => (canUpload() && !opts.compact && !value.length && ctl.errorKind === "upload" ? SP.uploadHint() : "");
    ctl.canUpload = canUpload;
    ctl.setStatus = (text, tone) => { status.textContent = text || ""; status.className = "fm-upstatus" + (tone ? " " + tone : ""); };
    ctl.setBusy = on => { busy = !!on; upBtn.disabled = busy || locked; upBtn.classList.toggle("busy", busy); };
    ctl.lockUpload = on => { locked = !!on; upBtn.disabled = busy || locked; };
    ctl.isFile = true;
    ctl.kind = kind;
    paint();
  }
  
  /**
   * 多份附件（type "attachments"，打样设计稿）：
   * - 「选择文件」一次可选多份。选中的文件先暂存在本页、不立即上传；每份写明大小和版本说明（本单已有同名文件时，
   *   上传后算新版本），可以预览（图片看缩略图、点开看大图，PDF 在新标签打开）和删除。
   * - 本单已上传的同类文件逐份列出，勾选「使用」的随本次提交；本页刚传上去的默认勾选，其余默认不勾。
   * - 选择时就拦下格式、大小、空文件和文件名不合规的文件（fileProblem），同一份文件（名称、大小、修改时间相同）只暂存一次。
   * - 提交时由表单按显示顺序逐份上传（renderForm 的 flushStaged），传好的变成勾选的已上传项；
   *   取值是勾选的附件 id 数组（按显示顺序），草稿里另存暂存的文件，表单重绘后仍在。
   */
  const MAX_FILES = 30;
  const stageKey = file => [file.name, file.size, file.lastModified].join("|");
  const sameName = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
  let stageSeq = 0;
  function attachmentsControl(F, f, opts, ctl, { id, described, changed, labelId }) {
    const kind = f.kind || f.key;
    // 打样设计稿按同名文件编版本（V1、V2…）；寄样资料、签回资料等只是并列的几份文件，不写版本说明
    const named = NAMED_KINDS.has(kind);
    const canUpload = () => !!(F.state.c.upload_kinds && F.state.c.upload_kinds[kind]);
    const what = () => val(opts.label) || cleanLabel(f.label);
    // 草稿或重绘前保留的内容：{ids, fresh, staged}；也接受 id 数组或单个 id（服务端默认值）
    const kept = F.state.preserved && Object.prototype.hasOwnProperty.call(F.state.preserved, f.key) ? F.state.preserved[f.key] : undefined;
    const keptObj = kept && typeof kept === "object" && !Array.isArray(kept) ? kept : null;
    const idList = v => (Array.isArray(v) ? v : v != null && v !== "" ? [v] : []).map(str).filter(Boolean);
    const checked = new Set(idList(keptObj ? keptObj.ids : kept !== undefined ? kept : f.default));
    const fresh = new Set(idList(keptObj && keptObj.fresh));
    const staged = ((keptObj && keptObj.staged) || []).filter(s => s && s.file instanceof File)
      .map(s => ({ file: s.file, key: s.key || stageKey(s.file), uid: ++stageSeq, uncertain: s.uncertain || null, failed: !!s.failed }));
    let busy = false, locked = false;
    const files = () => SP.filesOf(F.state.c, kind);
    const ids = () => files().filter(x => checked.has(String(x.id))).map(x => String(x.id));
    const count = () => ids().length + staged.length;

    const picker = h("input", { type: "file", multiple: true, class: "visually-hidden", tabindex: "-1", "aria-hidden": "true", accept: SP.uploadAccept() });
    const pickBtn = SP.button("选择文件", { variant: "ghost", icon: "upload", small: true, onClick: () => picker.click() });
    pickBtn.setAttribute("aria-describedby", described);
    const upHead = id + "-up", stHead = id + "-st";
    const upList = h("ul", { class: "fm-items", "aria-labelledby": upHead });
    const stList = h("ul", { class: "fm-items", "aria-labelledby": stHead });
    const upGroup = h("div", { class: "fm-group" }, h("p", { class: "fm-grouph", id: upHead }, "本单已上传", h("small", {}, " · 勾选「使用」的随本次提交")), upList);
    const stGroup = h("div", { class: "fm-group" }, h("p", { class: "fm-grouph", id: stHead }, "待上传", h("small", {}, " · 提交时按顺序上传")), stList);
    const countEl = h("span", { class: "fm-multicount" });
    const box = h("div", { class: "fm-multi" }, upGroup, stGroup, h("div", { class: "fm-multibar" }, countEl, pickBtn));
    const status = h("p", { class: "fm-upstatus", role: "status" });
    const rows = new Map(); // "f<附件 id>" / "s<暂存序号>" → {node, update, focus}；重画时复用，焦点不丢

    /** 暂存文件的版本说明：本单（含排在前面的暂存）已有同名文件时，上传后是它的新版本 */
    const versionNote = s => {
      if (!named) return "";
      const earlier = staged.slice(0, Math.max(0, staged.indexOf(s)));
      const n = files().filter(x => sameName(x.name, s.file.name)).length + earlier.filter(x => sameName(x.file.name, s.file.name)).length;
      return n ? `将作为 V${n + 1}，同名文件的新版本` : "新文件";
    };
    const hidden = srOnly;

    function uploadedRow(file) {
      const fid = String(file.id), ext = SP.fileExt(file.name);
      const version = named ? SP.fileVersion(F.state.c, file) : "";
      const tick = h("input", { type: "checkbox", value: fid, checked: checked.has(fid), onchange: () => {
        if (tick.checked) checked.add(fid); else checked.delete(fid);
        paintCount();
        changed();
      } });
      const meta = h("span", { class: "fm-itemmeta" });
      const mark = h("span", { class: "tbadge green fm-fresh" }, "本次上传");
      const node = h("li", { class: "fm-item" },
        h("span", { class: ["format", ext] }, ext.slice(0, 4)),
        h("div", { class: "fm-itemmain" },
          h("a", { class: "fm-itemname", href: SP.url.file(F.state.c.id, file.id), title: "下载 " + file.name }, file.name), meta, mark),
        h("span", { class: "fm-itemacts" },
          h("label", { class: "fm-use" }, tick, "使用", hidden(` ${file.name}${version ? " " + version : ""}`)),
          SP.canPreview(file.name) ? h("a", { class: "linkbtn fm-act", href: SP.url.view(F.state.c.id, file.id), target: "_blank", rel: "noopener" },
            "预览", hidden(` ${file.name}（在新标签打开）`)) : null));
      return {
        node,
        update: () => {
          meta.textContent = [version, SP.person(file.uploader_id), SP.fmtDateTime(file.created)].filter(Boolean).join(" · ");
          mark.hidden = !fresh.has(fid);
          tick.checked = checked.has(fid);
          tick.disabled = busy;
        },
        focus: () => tick.focus(),
      };
    }
    function stagedRow(s) {
      const file = s.file, ext = SP.fileExt(file.name);
      const meta = h("span", { class: "fm-itemmeta" });
      const acts = h("span", { class: "fm-itemacts" });
      let preview = null;
      if (SP.isImage(file.name)) {
        // 图片：在行下展开缩略图，点缩略图在新标签看大图
        const pid = `${id}-pv${s.uid}`;
        const text = h("span", {}, "预览");
        const btn = h("button", { type: "button", class: "linkbtn fm-act", "aria-expanded": "false", "aria-controls": pid }, text, hidden(" " + file.name));
        preview = h("div", { class: "fm-preview", id: pid, hidden: true });
        btn.addEventListener("click", () => {
          const open = preview.hidden;
          if (open && !preview.firstChild) {
            const url = blobUrl(file);
            preview.append(h("a", { href: url, target: "_blank", rel: "noopener", title: "在新标签打开大图" },
              h("img", { src: url, alt: file.name }), hidden("（在新标签打开大图）")));
          }
          preview.hidden = !open;
          btn.setAttribute("aria-expanded", String(open));
          text.textContent = open ? "收起" : "预览";
        });
        acts.append(btn);
      } else if (ext === "pdf") {
        acts.append(h("a", { class: "linkbtn fm-act", href: blobUrl(file), target: "_blank", rel: "noopener" }, "预览", hidden(` ${file.name}（在新标签打开）`)));
      } else {
        acts.append(h("span", { class: "fm-nopreview" }, "此格式不能预览"));
      }
      const del = h("button", { type: "button", class: "linkbtn fm-act fm-del", "aria-label": "删除 " + file.name, onclick: () => remove(s) }, "删除");
      acts.append(del);
      const node = h("li", { class: ["fm-item", "is-staged"] },
        h("span", { class: ["format", ext] }, ext.slice(0, 4)),
        h("div", { class: "fm-itemmain" }, h("span", { class: "fm-itemname" }, file.name), meta),
        acts, preview);
      return {
        node,
        update: () => {
          meta.textContent = [SP.fileSize(file.size), versionNote(s),
            s.uncertain ? "上次上传结果不确定，提交时先核对" : s.failed ? "上次没有传上去，提交时重传" : ""].filter(Boolean).join(" · ");
          node.classList.toggle("is-uncertain", !!(s.uncertain || s.failed));
          del.disabled = busy;
        },
        focus: () => del.focus(),
      };
    }
    const rowFor = (key, make) => { if (!rows.has(key)) rows.set(key, make()); return rows.get(key); };
    /** 按顺序摆放行节点：只移动位置变了的，留在原处的节点不失去焦点 */
    const place = (list, items) => {
      items.forEach((r, i) => { if (list.children[i] !== r.node) list.insertBefore(r.node, list.children[i] || null); });
      while (list.children.length > items.length) list.lastElementChild.remove();
    };
    function paintCount() {
      const n = ids().length, m = staged.length;
      const optional = !F.isRequired(f); // 选填的（寄样资料、签回资料）空着也能提交
      countEl.textContent = !files().length && !m ? (canUpload() ? (optional ? "还没有选择文件，可以空着提交。" : "还没有选择文件。") : joinText("本单还没有", what(), "。"))
        : !n && !m ? (optional ? "没有勾选文件，可以空着提交。" : "还没有勾选要使用的文件。")
          : `本次提交 ${n + m} 份` + (!m ? "" : n ? `，其中 ${m} 份提交时上传` : "，提交时一起上传") + "。";
    }
    function paint() {
      const up = files().map(file => rowFor("f" + file.id, () => uploadedRow(file)));
      const st = staged.map(s => rowFor("s" + s.uid, () => stagedRow(s)));
      const live = new Set([...up, ...st]);
      for (const [key, r] of rows) if (!live.has(r)) rows.delete(key);
      place(upList, up);
      place(stList, st);
      for (const r of live) r.update();
      upGroup.hidden = !up.length;
      stGroup.hidden = !st.length;
      box.classList.toggle("fm-empty", !up.length && !st.length);
      pickBtn.hidden = !canUpload();
      pickBtn.disabled = busy || locked;
      paintCount();
      if (ctl.sync) ctl.sync();
    }
    /** 选中文件：不合规的、超出份数的不加入并说明原因；同一份文件不重复暂存 */
    function add(list) {
      const rejected = [], dup = [];
      let added = 0, over = 0;
      for (const file of list) {
        const problem = fileProblem(file);
        if (problem) { rejected.push(`「${file.name}」${problem.replace(/。$/, "")}`); continue; }
        const key = stageKey(file);
        if (staged.some(s => s.key === key)) { dup.push(file.name); continue; }
        if (count() >= MAX_FILES) { over++; continue; }
        staged.push({ file, key, uid: ++stageSeq, uncertain: null, failed: false });
        added++;
      }
      paint();
      changed();
      if (rejected.length || over) {
        const cap = `一次最多 ${MAX_FILES} 份，多出的 ${over} 份没有加入`;
        ctl.setError(!rejected.length ? cap + "。"
          : `${rejected.length} 份文件没有加入：${rejected.join("；")}` + (over ? `。另外，${cap}。` : "。"), "upload");
        if (F.syncSummary) F.syncSummary();
      }
      const notes = [added ? `已加入 ${added} 份，提交时上传` : "", dup.length ? `「${dup.join("」「")}」已在待上传里，没有重复加入` : ""].filter(Boolean);
      ctl.setStatus(notes.length ? notes.join("；") + "。" : "", added ? "ok" : "");
    }
    function remove(s) {
      const i = staged.indexOf(s);
      if (busy || i < 0) return;
      staged.splice(i, 1);
      dropBlob(s.file);
      paint();
      changed();
      ctl.setStatus(`已从待上传里删除「${s.file.name}」。`, "");
      // 焦点落到同一位置的下一份（没有就上一份），都删完回到「选择文件」
      const next = staged[i] || staged[i - 1];
      const row = next && rows.get("s" + next.uid);
      if (row) row.focus(); else pickBtn.focus();
    }
    picker.addEventListener("change", () => {
      const list = [...(picker.files || [])];
      picker.value = "";
      if (list.length) add(list);
    });

    ctl.body = h("div", { class: "fm-files", role: "group", "aria-labelledby": labelId, "aria-describedby": described }, box, picker, status);
    ctl.isFile = true;
    ctl.isMulti = true;
    ctl.kind = kind;
    ctl.canUpload = canUpload;
    ctl.get = ids;
    ctl.set = v => { checked.clear(); for (const x of idList(v)) checked.add(x); paint(); };
    /** 记进草稿、重绘时保留：勾选的 id、本页传上去的 id 和还没上传的文件 */
    ctl.keep = () => ({ ids: ids(), fresh: [...fresh], staged: staged.map(s => ({ file: s.file, key: s.key, uncertain: s.uncertain, failed: s.failed })) });
    ctl.pending = () => staged.slice();
    ctl.problems = () => {
      const out = [];
      const n = count();
      if (!n && F.isRequired(f)) out.push(joinText("请至少上传一份", what(), "。"));
      const bad = staged.find(s => fileProblem(s.file));
      if (bad) out.push(`「${bad.file.name}」${fileProblem(bad.file)}`);
      if (n > MAX_FILES) out.push(`一次最多提交 ${MAX_FILES} 份，请删除或取消勾选 ${n - MAX_FILES} 份。`);
      return out;
    };
    /** 暂存的文件传上去了：变成勾选的已上传项（file 为服务端返回的附件；没认出来时只从暂存里去掉） */
    ctl.markUploaded = (s, file) => {
      const i = staged.indexOf(s);
      if (i >= 0) staged.splice(i, 1);
      dropBlob(s.file);
      if (file) { checked.add(String(file.id)); fresh.add(String(file.id)); }
      paint();
    };
    /** 网络中断、不知道传没传上去：记下发送前已有的附件 id，再提交时先核对；before 为 null 表示已确认没传上去 */
    ctl.markUncertain = (s, before) => { s.uncertain = before ? before.map(String) : null; paint(); };
    /** 这份没传上去（行里标出，再提交时重传） */
    ctl.markFailed = (s, on) => { s.failed = !!on; paint(); };
    ctl.refresh = paint;
    ctl.setStatus = (text, tone) => { status.textContent = text || ""; status.className = "fm-upstatus" + (tone ? " " + tone : ""); };
    ctl.setBusy = on => { busy = !!on; paint(); };
    ctl.lockUpload = on => { locked = !!on; pickBtn.disabled = busy || locked; };
    ctl.focus = () => {
      const target = !pickBtn.hidden && !pickBtn.disabled ? pickBtn : upList.querySelector("input:not(:disabled)") || stList.querySelector("button:not(:disabled)");
      if (target) target.focus();
    };
    ctl.extraHint = () => (canUpload() && (!count() || ctl.errorKind === "upload") ? SP.uploadHint() : "");
    paint();
  }

  /* ======================= DSS 归档核对：三份文件在页面里预览 ======================= */
  // XLSX / CSV 由服务端读成表格（/table：最多 6 张表、每张 300 行、40 列）；同一份文件在本页只读一次
  const tables = new Map();
  function readTable(c, fileId) {
    const key = `${c.id}|${fileId}`;
    if (!tables.has(key)) {
      tables.set(key, SP.api(SP.apiPath(c.id) + "/files/" + encodeURIComponent(fileId) + "/table").catch(err => { tables.delete(key); throw err; }));
    }
    return tables.get(key);
  }
  /** 列名：0 → A，25 → Z，26 → AA */
  const colName = i => { let s = "", n = i + 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  /** 一张工作表：像表格软件那样带列名和行号；可以横向、纵向滚动（键盘可聚焦） */
  function sheetNode(sheet, label) {
    const rows = (sheet && sheet.rows) || [];
    const width = rows.reduce((m, r) => Math.max(m, (r || []).length), 0);
    if (!rows.length || !width) return h("p", { class: "fm-pvnote" }, "这张表是空的。");
    return h("div", { class: "fm-sheetwrap", tabindex: "0", role: "region", "aria-label": label },
      h("table", { class: "fm-sheet" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col", class: "fm-rowno" }, srOnly("行号")),
          Array.from({ length: width }, (_, i) => h("th", { scope: "col" }, colName(i))))),
        h("tbody", {}, rows.map((r, i) => h("tr", {}, h("th", { scope: "row", class: "fm-rowno" }, String(i + 1)),
          Array.from({ length: width }, (_, j) => h("td", {}, str((r || [])[j]))))))));
  }
  function tablePreview(c, file) {
    const slot = h("div", { class: "fm-pvtable" }, SP.loading("正在读取表格…"));
    readTable(c, file.id).then(data => {
      const sheets = (data && data.sheets) || [];
      if (!sheets.length) { put(slot, h("p", { class: "fm-pvnote" }, "表格里没有内容。")); return; }
      // 多张表依次列出，每张带表名
      put(slot, sheets.map((s, i) => h("section", { class: "fm-pvsheet" },
        sheets.length > 1 ? h("h4", {}, `工作表 ${i + 1}/${sheets.length}：${s.name || "未命名"}`) : null,
        sheetNode(s, `${file.name} · ${s.name || "工作表 " + (i + 1)}`),
        s.truncated ? h("p", { class: "fm-pvnote" }, "只显示前 300 行，完整内容请下载后查看。") : null)));
    }, err => {
      put(slot, h("p", { class: "fm-pvnote" }, (err && err.message) || "表格没有读出来，请下载后查看。"));
    });
    return slot;
  }
  /** 一份文件的预览：PDF 内嵌、图片直接显示、XLSX / CSV 渲染成表格，其他格式给下载链接 */
  function filePreview(c, file) {
    const ext = SP.fileExt(file.name);
    const view = SP.url.view(c.id, file.id);
    const openLink = h("a", { class: "linkbtn fm-act", href: view, target: "_blank", rel: "noopener" }, "在新标签打开", srOnly(" " + file.name));
    const downLink = h("a", { class: "linkbtn fm-act", href: SP.url.file(c.id, file.id) }, "下载", srOnly(" " + file.name));
    let body, tools;
    if (ext === "pdf") {
      body = h("iframe", { class: "fm-pvframe", src: view, title: "预览：" + file.name, loading: "lazy" });
      tools = [openLink, downLink];
    } else if (SP.isImage(file.name)) {
      body = h("a", { class: "fm-pvimg", href: view, target: "_blank", rel: "noopener", title: "在新标签看大图" },
        h("img", { src: view, alt: file.name, loading: "lazy" }), srOnly("（在新标签看大图）"));
      tools = [openLink, downLink];
    } else if (ext === "xlsx" || ext === "csv") {
      body = tablePreview(c, file);
      tools = [downLink];
    } else {
      body = h("p", { class: "fm-pvnote" }, "此格式不能在网页里预览，请下载后查看。");
      tools = [downLink];
    }
    return h("div", { class: "fm-pv" }, body, h("div", { class: "fm-pvtools" }, tools));
  }
  /**
   * DSS 归档核对的一份文件：文件卡（更换版本 / 上传最终版）+ 页面内预览 +「已核对」勾选。
   * 换了文件（选了别的版本、上传了最终版）时，这份文件的「已核对」自动取消，预览换成新文件。
   */
  function archiveDoc(F, key, name) {
    if (!F.has(key)) return null;
    const att = F.control(key, { uploadLabel: "上传最终版", changeLabel: "更换版本", compact: true });
    const checkKey = key + "_checked";
    const ck = F.has(checkKey) ? F.control(checkKey, { checkText: "已核对", guard: () => att.get() }) : null;
    const icon = h("span", { class: "fm-fileicon", "aria-hidden": "true" });
    const pv = h("div", { class: "fm-pvslot", role: "group", "aria-label": "预览：" + name });
    const again = h("p", { class: "fm-recheck", role: "status" });
    let shown = null, lastId = str(att.get());
    const paint = () => {
      const id = str(att.get());
      const file = SP.attachment(F.state.c, id);
      const ext = file ? SP.fileExt(file.name) : "";
      icon.className = "fm-fileicon " + ext;
      icon.textContent = file ? ext.slice(0, 4).toUpperCase() : "—";
      if (id !== lastId) {
        lastId = id;
        if (ck && ck.get()) { ck.set(false); again.textContent = `已换成 ${versionOf(F.state.c, id) || "其他文件"}，请预览后重新勾选「已核对」。`; }
      }
      if (ck && ck.get()) again.textContent = "";
      if (id !== shown) {
        shown = id;
        put(pv, file ? filePreview(F.state.c, file) : h("p", { class: "fm-pvnote" }, "还没有选择文件。"));
      }
    };
    F.live(paint);
    paint();
    return h("li", { class: "fm-doc" }, icon,
      h("div", { class: "fm-docmain" }, att.node, pv, ck ? h("div", { class: "fm-docck" }, ck.node, again) : null));
  }

  /* ======================= 表单状态 ======================= */
  const drafts = new Map(); // `${caseId}|${act}`（签样库前面加 ledger|）→ {revision, values, confirmAgain}
  const draftKeyOf = state => (state.ledger ? "ledger|" : "") + `${state.c.id}|${state.a.key}`;

  function createForm(state, alive) {
    const defs = new Map((state.a.fields || []).map(f => [f.key, f]));
    const ctls = new Map();
    const live = [];
    const checks = [];
    const conds = new Map(); // 字段键 → () => 是否显示；收起的字段不校验、不提交
    const F = {
      state, alive,
      get c() { return state.c; },
      get a() { return state.a; },
      has: key => defs.has(key),
      def: key => defs.get(key),
      get: key => (ctls.has(key) ? ctls.get(key).get() : ""),
      decision: () => (ctls.has("decision") ? ctls.get("decision").get() : ""),
      /** 必填：服务端标的必填，加上随判定变化的（退回时的修改意见、客户判定通过时的回签样收件日期） */
      isRequired: f => {
        if (f.required) return true;
        const d = F.decision();
        const map = d === "return" ? (isV3(state.c) ? RETURN_REQUIRED_V3 : RETURN_REQUIRED) : d === "pass" ? PASS_REQUIRED : null;
        return !!map && (map[state.a.key] || []).includes(f.key);
      },
      live: fn => live.push(fn),
      check: fn => checks.push(fn),
      controls: () => [...ctls.values()],
      /** 字段只在 fn() 为真时显示；收起时不校验、不提交，暂存的文件也不上传（已填内容仍保留，展开后还在） */
      when: (key, fn) => conds.set(key, fn),
      active: key => !conds.has(key) || !!conds.get(key)(),
      /** 还没确认的状态（没勾的勾选框、没选到 must 的单选）：[{key, verb, text}]；有就不能提交 */
      unconfirmed: () => [...ctls.values()].filter(x => x.unconfirmed && F.active(x.key)).map(x => x.unconfirmed()).filter(Boolean),
      /** 生成控件（只生成一次）；常用字段带默认选项 */
      control: (key, opts = {}) => {
        if (ctls.has(key)) return ctls.get(key);
        const f = defs.get(key);
        if (!f) return null;
        const o = { ...opts };
        if (o.wide == null && (f.type === "textarea" || f.type === "attachment" || f.type === "attachments")) o.wide = true;
        if (key === "contact" && o.fallback == null) o.fallback = () => lastContact(state.c);
        if (f.type === "date" && NOT_AFTER_TODAY.has(key) && o.max == null) o.max = SP.today();
        if (f.type === "date" && EXPIRES[key] && o.min == null) o.min = addDays(SP.today(), 1);
        if (key === "quantity" && f.type === "number" && f.default != null && FIXED_QTY.has(state.a.key) && o.fixed == null) o.fixed = true;
        if (key === "decision" && f.type === "select" && (f.options || []).some(x => x.value === "return") && !o.as) o.as = "decision";
        const ctl = makeControl(F, f, o);
        ctls.set(key, ctl);
        return ctl;
      },
      field: (key, opts) => { const ctl = F.control(key, opts); return ctl ? ctl.node : null; },
      /** 布局没用到的服务端字段，按原顺序补上 */
      rest: () => [...defs.keys()].filter(k => !ctls.has(k)).map(k => F.field(k)),
      // 草稿与重绘保留的内容；多份附件另存暂存的文件（keep）
      values: () => {
        const out = {};
        for (const [key, ctl] of ctls) if (!ctl.opts.fixed && !ctl.opts.bound) out[key] = ctl.keep ? ctl.keep() : ctl.get();
        return out;
      },
      payload: () => {
        const out = {};
        for (const [key, ctl] of ctls) {
          if (!F.active(key)) continue; // 收起的字段不提交（例如客户判定退回时的收件内容）
          const raw = ctl.get();
          if (Array.isArray(raw)) { out[key] = raw.slice(); continue; } // 多份附件：按显示顺序的 id 数组
          if (typeof raw === "boolean") { out[key] = raw; continue; } // 勾选框
          const v = str(raw).trim();
          out[key] = ctl.f.type === "number" && v !== "" ? Number(v) : v;
        }
        return out;
      },
      sync: () => { for (const ctl of ctls.values()) ctl.sync(); for (const fn of live) fn(); },
      /** 某个控件改动后：刷新联动、记草稿、重新核对已标出的错误；source 为改动的控件 */
      changed: source => { F.sync(); F.saveDraft(); markDirty(true); if (F.onChanged) F.onChanged(source || null); },
      saveDraft: () => drafts.set(draftKeyOf(state), { revision: state.c.revision, values: F.values(), confirmAgain: state.confirmAgain || null }),
      refreshFiles: kind => { for (const ctl of ctls.values()) if (ctl.isFile && ctl.kind === kind) ctl.refresh(); },
      validate: () => {
        const errors = [];
        const add = (key, msg) => { if (!errors.some(e => e.key === key)) errors.push({ key, msg }); };
        const today = SP.today();
        for (const [key, ctl] of ctls) {
          if (ctl.opts.fixed || ctl.opts.bound || !F.active(key)) continue;
          if (ctl.problems) { for (const msg of ctl.problems()) add(key, msg); continue; } // 多份附件自己核对份数和文件
          const f = ctl.f, name = cleanLabel(f.label);
          if (f.type === "check") { if (ctl.get() !== true) add(key, `请先勾选「${name}」。`); continue; }
          const v = str(ctl.get()).trim();
          if (f.type === "choice") {
            const options = f.options || [];
            const must = options.find(o => str(o.value) === str(f.must));
            if (!options.some(o => str(o.value) === v)) add(key, joinText("请选择", name, "。"));
            else if (must && v !== str(must.value)) add(key, `选「${must.label}」后才能提交。`);
            continue;
          }
          if (!v) {
            if (F.isRequired(f)) add(key, joinText(ctl.isFile ? "请选择或上传" : f.type === "select" || f.type === "date" ? "请选择" : "请填写", val(ctl.opts.label) || name, "。"));
            continue;
          }
          if (f.type === "number") {
            const n = num(v);
            if (n == null || n < 1) add(key, joinText(val(ctl.opts.label) || name, "须为 1 至 99999999 的整数。"));
            else if (f.min != null && n < f.min) add(key, `至少 ${f.min} 件。`);
            else if (f.max != null && n > f.max) add(key, `最多 ${f.max} 件。`);
          } else if (f.type === "date") {
            if (!isDate(v)) add(key, "请填写有效日期（YYYY-MM-DD）。");
            else if (NOT_AFTER_TODAY.has(key) && v > today) add(key, `不能晚于今天（${today}）。`);
            else if (EXPIRES[key]) {
              const start = F.get(EXPIRES[key]);
              if (v <= today) add(key, "到期日须晚于今天。");
              else if (isDate(start) && v <= start) add(key, "到期日须晚于对应的生效日期。");
            }
          } else if (f.type === "select" && !(f.options || []).some(o => str(o.value) === v)) {
            add(key, joinText("请重新选择", name, "。"));
          } else if (v.length > (f.type === "textarea" ? 2000 : 500)) {
            add(key, `最多 ${f.type === "textarea" ? 2000 : 500} 字。`);
          }
        }
        for (const fn of checks) for (const e of fn() || []) add(e.key, e.msg);
        return errors;
      },
    };
    return F;
  }

  /* ======================= 各步骤的版式 ======================= */
  const T = {}; // 动作键 → F => {title?, subtitle, submit, note, context?, team?, body, check?}

  T.notice = F => ({
    team: true,
    subtitle: "根据采购通知登记设计稿、数量和交样日期。",
    submit: "登记打样通知",
    // 照草图 11 的写法不点名：经办人就在右侧「案件经办人」里，名字是「业务1」这类时也不会读成「业务业务1」
    note: "登记后，业务核对买手样，采购提供 Spec，我方 QA 编制 Checklist，三项可同时办理。",
    // 打样设计稿可以一次上传多份（旧单仍是单个附件，走原来的附件控件）；要求完成日期选填，标签只标一次「（选填）」
    body: [fields(F.field("artwork", { hint: "可以一次选多份：设计稿、Spec、参考图等。同名文件重新上传算新版本，不同文件并列存放。" }),
      F.field("quantity", { label: "打样数量" }), F.field("due"), F.field("issuer"), F.field("instructions"))],
  });
  T.buyer = F => {
    // “可以空着提交”写在附件框里，提示只说什么时候需要附上
    const record = () => F.field("buyer_check", { hint: "有截图、邮件等确认记录时，选择或上传后一并归档。" });
    if (F.has("style_check")) {
      // 旧版（V2）逐项核对
      return {
        subtitle: "对照买手确认样逐项记录款式、颜色和辅料。",
        submit: "提交核对结果",
        context: () => parallelPanel(F),
        note: "本环节与采购提供 Spec、我方 QA 编制 Checklist 并行。",
        body: [fields(F.field("style_check"), F.field("color_check"), F.field("spec_check"), record())],
      };
    }
    // 现在只有一个「信息核对」：款式、颜色、规格和辅料写在一段里（页面说明就是服务端的提示，不再重复）
    return {
      subtitle: "核对买手确认样的款式、颜色、规格和辅料，写在一段里。",
      submit: "提交核对结果",
      serverHint: false,
      context: () => parallelPanel(F),
      note: "本环节与采购提供 Spec、我方 QA 编制 Checklist 并行。",
      body: [fields(F.field("info_check", { wide: true, rows: 5, placeholder: "例如：款式与设计稿一致；颜色与买手确认样一致；规格及辅料已核对。" }), record())],
    };
  };
  T.spec = F => ({
    subtitle: "选择本次随样使用的规格文件。",
    submit: "提交 Spec",
    context: () => parallelPanel(F),
    note: says`三项准备齐全后，${who(F.c, "qa")}即可登记寄样。寄出前仍可更新当前版本。`,
    body: [fields(F.field("spec"))],
  });
  T.checklist = F => ({
    subtitle: "上传供样品核对和后续测试使用的检查清单。",
    submit: "提交 Checklist",
    context: () => parallelPanel(F),
    note: "QA 样寄出时将记录本轮使用的 Checklist 版本。",
    body: [fields(F.field("checklist"))],
  });
  const revise = (kind, name, subtitle, note) => F => {
    const cur = str(taskData(F.c, kind)[kind]);
    F.check(() => (cur && F.get(kind) === cur ? [{ key: kind, msg: "这是现行版本。请选择或上传新的版本。" }] : []));
    return {
      subtitle, note,
      submit: "提交新版 " + name,
      context: () => parallelPanel(F),
      body: [fields(readBox("现行版本", fileLine(F.c, cur) || "—"),
        F.field(kind, { label: "新版 " + name, currentId: cur, uploadLabel: "上传新版本" }))],
    };
  };
  T.revise_spec = revise("spec", "Spec", "QA 样待寄时，可以替换本轮使用的规格资料。", "此前寄出的批次仍保留当时随样的资料版本。");
  T.revise_checklist = revise("checklist", "Checklist", "QA 样待寄时，可以更新本轮使用的检查清单。", "新寄出的 QA 样将使用本次选定的清单。");

  T.qa_sample = F => {
    const c = F.c;
    const ret = pendingReturn(c, "qa_sample");
    const round = events(c, "qa_sample").length + 1;
    const prev = lastEvent(c, "qa_sample");
    const spec = taskData(c, "spec").spec, chk = taskData(c, "checklist").checklist;
    const changedMark = (now, before) => (before && now && str(before) !== str(now) ? h("span", { class: "tbadge amber fm-newver" }, "新版本") : null);
    const docs = h("span", {}, `Spec ${versionOf(c, spec) || "—"}`, changedMark(spec, prev && prev.data.spec), " · ",
      `Checklist ${versionOf(c, chk) || "—"}`, changedMark(chk, prev && prev.data.checklist));
    // 旧单还有「客户收样」一步；现在寄出后结果回来直接登记判定
    const receiveStep = !!task(c, "receive");
    return {
      subtitle: ret ? "查看上一轮退回意见，登记修正后的新批次。" : round === 1 ? "买手样、Spec 和 Checklist 已齐，可以登记第一轮寄送。" : `登记第 ${round} 轮寄送。`,
      submit: ret ? `登记第${cn(round)}轮寄样` : "登记寄样",
      context: () => qaRoundPanel(F, { here: 0, round, batch: F.get("batch"), spec, checklist: chk, tracking: F.get("tracking_no"),
        foot: ret ? "上轮退回：" + clip(ret.feedback, 34) : receiveStep ? "客户收样与判定由我方 QA 登记。" : "客户判定由我方 QA 登记。" }),
      note: receiveStep
        ? (ret ? `第${cn(round)}轮仍需登记客户收样和判定，每一轮的批号与资料版本可在办理历史中查阅。` : "系统记录本轮 QA 样及随件资料的版本，随后由我方 QA 登记客户收样。")
        : (ret ? `第${cn(round)}轮寄出后，客户结果回来时再登记判定。每一轮的批号、单号和资料版本可在办理历史中查阅。`
          : "系统记录本轮 QA 样及随样资料的版本。客户结果回来后，由我方 QA 登记判定。"),
      body: [
        ret ? historyBox([["上一轮客户反馈", ret.feedback], ret.requirements ? ["客户测试要求", ret.requirements] : null,
          prev ? ["上一轮样品", [prev.data.batch || "—", `QA 样 ${prev.data.qa_version || ""}`, prev.data.tracking_no ? "单号 " + prev.data.tracking_no : "",
            `${SP.fmtDate(prev.at)} 寄出`].filter(Boolean).join(" · ")] : null]) : null,
        fields(F.field("batch", { label: "样品批次" }), F.field("quantity", { label: "寄样数量" }),
          F.field("tracking_no"), readBox("本轮随样资料", docs, { hint: reviseHint(F) }),
          F.field("shipment", { wide: true }),
          F.field("shipping_files", { hint: "快递面单、交接照片等，可以一次选多份；不传也能提交。" })),
      ],
    };
  };
  /** 寄样前可更新的资料：只列出当前账号能办的更新入口（采购更新 Spec，我方 QA 更新 Checklist） */
  function reviseHint(F) {
    const mine = (F.c.available_actions || []).filter(x => x.key === "revise_spec" || x.key === "revise_checklist");
    const from = F.state.route.from;
    if (!mine.length) return "寄出时记录当时的 Spec 和 Checklist 版本；需要更换请联系对应经办人先更新。";
    return h("span", {}, "寄出时记录当时的版本。需要更换可先",
      mine.map((x, i) => [i ? "、" : "", h("a", { class: "fm-inlink", href: SP.url.case(F.c.id, { act: x.key, from }) }, SP.actionTitle(F.c, x))]), "。");
  }
  T.receive = F => {
    const qs = taskData(F.c, "qa_sample");
    return {
      subtitle: "根据客户反馈，核对实物和两份随样资料。",
      submit: "登记客户收样",
      context: () => qaRoundPanel(F, { here: 1, round: events(F.c, "qa_sample").length || 1, batch: qs.batch, spec: qs.spec, checklist: qs.checklist, foot: "客户收样与判定由我方 QA 登记。" }),
      note: "客户收件情况由我方 QA 代为登记。",
      body: [fields(readBox("对应样品", `${qs.batch || "—"} · QA 样 ${qs.qa_version || ""}`), F.field("contact"), F.field("receipt", { wide: true }))],
    };
  };

  /** 判定类（judge / test_decision / sign_decision）：通过 / 退回，退回时原因必填并突出、写明接手人 */
  function decisionLayout(F, cfg) {
    const isRet = () => F.decision() === "return";
    const pick = map => { const d = F.decision(); return map[d] != null ? map[d] : map.none != null ? map.none : map.pass; };
    const decision = F.field("decision");
    const conclusion = h("div", { class: "fm-conclusion" }, decision);
    F.live(() => conclusion.classList.toggle("warn", isRet()));
    let owner = null;
    if (cfg.handover && SP.holder(F.c, cfg.handover.role) != null) {
      owner = readBox("返工岗位", whoFull(F.c, cfg.handover.role), { hint: says(cfg.handover.text.split("{name}"), who(F.c, cfg.handover.role)) });
      F.live(() => { owner.hidden = !isRet(); });
    }
    const contact = F.field("contact");
    const bound = cfg.bound && F.has(cfg.bound) ? F.field(cfg.bound, { bound: true }) : null;
    const req = F.has("requirements") ? F.field("requirements", { wide: true }) : null;
    let feedback = null;
    if (F.has("feedback")) {
      feedback = F.field("feedback", { wide: true, label: () => (isRet() ? cfg.feedback.return : cfg.feedback.pass),
        placeholder: () => (isRet() ? "写明退回原因或修改意见，接手人会据此返工。" : "选填") });
      F.live(() => feedback.classList.toggle("fm-feedback", isRet()));
    }
    const top = [contact, bound, owner].filter(Boolean);
    return {
      title: () => pick(cfg.title),
      subtitle: () => pick(cfg.subtitle),
      submit: () => pick(cfg.submit),
      note: () => pick(cfg.note),
      context: cfg.context,
      team: cfg.team,
      body: [conclusion, top.length || req ? fields(...top, req) : null, feedback ? fields(feedback) : null],
    };
  }
  T.judge = F => {
    const qs = taskData(F.c, "qa_sample");
    // 现在判定退回只要求修改意见，客户测试要求选填；修改意见的标签跟着判定变成「（选填）」「（必填）」
    const v3 = isV3(F.c);
    return decisionLayout(F, {
      title: { none: "登记 QA 样判定", return: "登记 QA 样退回" },
      subtitle: { none: "登记客户对本轮 QA 样的判定及后续测试要求。", return: "把客户的修改意见带回下一轮寄样。" },
      submit: { none: "登记判定", pass: "登记通过结果", return: "登记退回" },
      note: v3
        ? { none: "通过后，我方 QA 提报测试样数量，直接交采购交付；退回则重新寄送 QA 样。", pass: "通过后，我方 QA 提报测试样数量，直接交采购交付。",
          return: "由我方 QA 重新寄送 QA 样（可以再填单号）。需要更新资料时，采购可更新 Spec，我方 QA 可更新 Checklist。" }
        : { none: "通过后，我方 QA 根据客户要求提出测试样数量；退回则重新寄送 QA 样。", pass: "通过后，我方 QA 根据客户要求提出测试样数量。", return: "由我方 QA 重新寄样。需要更新资料时，采购可更新 Spec，我方 QA 可更新 Checklist。" },
      handover: { role: "qa", text: "退回后由{name}修改样品并重新寄送 QA 样。" },
      feedback: v3 ? { pass: "修改意见", return: "修改意见（必填）" } : { pass: "修改意见", return: "退回原因或修改意见" },
      context: () => qaRoundPanel(F, { here: 2, round: events(F.c, "qa_sample").length || 1, batch: qs.batch, spec: qs.spec, checklist: qs.checklist, tracking: qs.tracking_no,
        foot: F.decision() === "return" ? "客户退回后，修改样品再发起新一轮。" : task(F.c, "receive") ? "客户收样与判定由我方 QA 登记。" : "客户判定由我方 QA 登记。" }),
    });
  };
  T.test_decision = F => decisionLayout(F, {
    title: { none: "判定测试样是否合格", return: "登记测试样不合格" },
    subtitle: { none: "依据本轮随样 Checklist 核对测试结果。", return: "记录不合格原因，交回采购重新提供测试样。" },
    submit: { none: "登记判定", pass: "登记测试通过", return: "退回采购补样" },
    note: { none: "通过后由我方 QA 接收实验室测试报告；不合格则交回采购补样。", pass: "通过后由我方 QA 接收实验室测试报告，再进入签样。", return: "采购补样后，业务重新登记实验室测试及判定。" },
    handover: { role: "purchase", text: "不合格后由{name}补交测试样，业务重新送检。" },
    feedback: { pass: "修改意见", return: "未通过原因" },
    bound: "checklist",
    context: () => testBasisPanel(F, true),
  });
  T.sign_decision = F => {
    const bs = taskData(F.c, "buy_signed");
    const archived = taskStatus(F.c, "archive") === "done" && taskData(F.c, "archive").signed_round === bs.signed_round;
    return decisionLayout(F, {
      title: { none: "登记客户签样判定", return: "登记签样退回" },
      subtitle: { none: "根据客户 QA 反馈记录本轮判定结果。", return: "客户反馈本轮签样不合格，请写明修改意见。" },
      submit: { none: "登记判定", return: "登记退回" },
      note: { none: "通过后由我方 QA 登记客户签字和寄回记录；退回则由采购重新分两批采购。", pass: "通过后由我方 QA 登记客户签字和寄回记录。",
        return: "本轮标记为已退回，采购重新分两批办理，上一轮记录可追溯。" + (archived ? "本轮已登记的 DSS 回执保留在记录中，新一轮须重新登记回执。" : "") },
      handover: { role: "purchase", text: "退回后由{name}重新采购两批签样。" },
      feedback: { pass: "修改意见", return: "退回原因或修改意见" },
      context: () => (F.decision() === "return" ? roundBatches(F) : handoverPanel(F, "签样交接", ["我方寄出", "客户收样", "客户判定"], 2)),
    });
  };

  T.our_test_qty = F => {
    const c = F.c;
    if (!task(c, "business_test_qty")) {
      // 现在 QA 提报的数量直接生效：提交后交采购按这个数量交付，没有业务确认和复核
      const req = taskData(c, "judge").requirements;
      return {
        subtitle: "根据客户的测试要求提报测试样数量，提交后直接交采购交付。",
        submit: "提报数量并交采购",
        serverHint: false, // 服务端提示是「客户测试要求：…」，左侧已经显示
        context: () => sx("数量核对", sxOne("QA 提报数量", num(F.get("quantity"))), sxFoot("提交后，采购跟单员按这个数量采购并交付测试样。")),
        note: says`采购交付后，${who(c, "business")}对接实验室并登记测试。`,
        body: [fields(readBox("客户测试要求", req || "未填写", { wide: true }), F.field("quantity", { label: "测试样数量" }))],
      };
    }
    // 旧版（V2）：业务确认、QA 复核
    const biz = num(taskData(c, "business_test_qty").quantity);
    const mine = num(taskData(c, "our_test_qty").quantity);
    const recheck = biz != null;
    return {
      subtitle: recheck ? "业务调整了测试样需求，双方继续核对。" : "从客户的测试要求出发，与业务确认需要采购的数量。",
      submit: recheck ? "提交复核数量" : "提交给业务核对",
      context: () => qtyPanel(F, F.get("quantity"), recheck ? biz : null),
      note: recheck ? "双方件数一致后，采购按共同确认的数量交付。" : "业务与我方 QA 数量一致后，采购可办理测试样。",
      body: [
        recheck && mine != null && mine !== biz ? SP.banner(says`${who(c, "business")}把测试样数量由 ${mine} 件调整为 ${biz} 件，请复核。`, "", "info") : null,
        fields(recheck ? readBox("业务最新提报", `${biz} 件 · ${who(c, "business")}`) : readBox("客户测试要求", taskData(c, "judge").requirements || "—"),
          F.field("quantity", { label: recheck ? "我方 QA 复核数量" : "测试样数量", liveHint: () => {
            const n = num(F.get("quantity"));
            if (!recheck || n == null) return "";
            return n === biz ? `与业务一致，提交后交采购按 ${biz} 件交付。` : `与业务提报的 ${biz} 件不同，提交后再交业务确认。`;
          } })),
      ],
    };
  };
  T.business_test_qty = F => {
    const qa = num(taskData(F.c, "our_test_qty").quantity);
    return {
      subtitle: "核对 QA 提报的件数，也可提出调整。",
      submit: "提交确认数量",
      context: () => qtyPanel(F, qa, F.get("quantity")),
      note: "数量一致即可转采购，业务改填其他数量则返回我方 QA 核对。",
      body: [fields(readBox("我方 QA 已提报", qa != null ? `${qa} 件 · ${who(F.c, "qa")}` : "—"),
        F.field("quantity", { label: "本次确认数量", liveHint: () => {
          const n = num(F.get("quantity"));
          if (n == null || qa == null) return "";
          return n === qa ? `与我方 QA 一致，提交后交采购按 ${qa} 件交付。` : `与我方 QA 提报的 ${qa} 件不同，提交后返回我方 QA 复核。`;
        } }))],
    };
  };
  T.buy_test = F => {
    const c = F.c;
    const ret = pendingReturn(c, "buy_test");
    const agreed = num((F.def("quantity") || {}).default);
    const times = events(c, "buy_test").length + 1;
    const returnPanel = () => sx("测试样返工", sxPath(["采购补样", "交业务", "实验室复测"], 0),
      sxRows([["未通过原因", clip(ret.feedback, 24), ret.feedback], ["需补样", agreed != null ? agreed + " 件" : "—"], ["交付次数", `第 ${times} 次`]]),
      sxFoot(`判定：${SP.person(ret.actor_id)} · ${SP.fmtDate(ret.at)}`));
    if (F.has("submitted")) {
      // 现在按 QA 提报的数量交付（只读），勾选「已提交」后才能登记；交付记录选填
      return {
        subtitle: ret ? "根据上轮测试意见补样，并记录重新交接。" : "按 QA 提报的数量采购测试样，交给业务部门。",
        submit: ret ? "登记重新交付" : "登记交付",
        serverHint: false, // 服务端提示是「QA 提报数量：N 件。」，数量框里已经写明
        context: () => (ret ? returnPanel() : sx("数量核对", sxOne("QA 提报数量", agreed), sxFoot("按 QA 提报的数量交付，不能修改。"))),
        note: ret ? says`${who(c, "business")}重新对接实验室，按当轮 Checklist 复测。` : says`${who(c, "business")}收到测试样后，负责对接实验室并登记测试。`,
        body: [
          ret ? historyBox([["上次未通过原因", ret.feedback], ["判定", `${SP.person(ret.actor_id)} · ${SP.fmtDate(ret.at)}`]]) : null,
          fields(F.field("quantity", { label: "QA 提报数量", display: agreed != null ? `${agreed} 件` : "", hint: ret ? "按 QA 提报的数量补交，不能修改。" : "按 QA 提报的数量交付，不能修改。" }),
            F.field("submitted", { hint: "测试样交给业务部门后勾选。" }),
            F.field("handover", { wide: true })),
        ],
      };
    }
    // 旧版（V2）：按我方 QA 与业务共同确认的数量交付
    return {
      subtitle: ret ? "根据上轮测试意见补样，并记录重新交接。" : "按共同确认的数量采购测试样并交给业务。",
      submit: ret ? "登记重新交付" : "登记交付",
      context: () => (ret ? returnPanel() : qtyPanel(F, agreed, agreed)),
      note: ret ? says`${who(c, "business")}重新对接实验室，按当轮 Checklist 复测。` : says`${who(c, "business")}收到测试样后，负责对接实验室并登记测试。`,
      body: [
        ret ? historyBox([["上次未通过原因", ret.feedback], ["判定", `${SP.person(ret.actor_id)} · ${SP.fmtDate(ret.at)}`]]) : null,
        fields(F.field("quantity", { label: ret ? "需补交数量" : "双方确认数量", display: agreed != null ? `${agreed} 件` : "", hint: "按我方 QA 与业务共同确认的数量交付，不能修改。" }),
          F.field("handover")),
      ],
    };
  };
  T.lab = F => ({
    // 测试记录现在选填（标签由服务端标为「（选填）」）；右侧「测试依据」里客户测试要求为空时写「未填写」
    subtitle: F.def("test_record") && !F.def("test_record").required ? "记录本轮检测机构和实际测试日期，测试项目可以写在测试记录里。" : "记录本轮检测机构、实际测试日期和测试项目。",
    submit: "登记测试记录",
    context: () => testBasisPanel(F, false),
    note: "业务随后按本轮 QA 样随附的 Checklist 判定结果。",
    body: [fields(F.field("lab"), F.field("test_date"), F.field("test_record"))],
  });
  T.report = F => ({
    subtitle: "业务已按本次 Checklist 判定测试样合格。",
    submit: "登记测试报告",
    context: () => signPathPanel(F, 0),
    note: "报告接收后，可确定签样数量并通知采购。",
    body: [fields(F.field("report"))],
  });
  T.our_sign_qty = F => {
    const rep = SP.attachment(F.c, taskData(F.c, "report").report);
    const report = readBox("测试报告", rep ? SP.fileChip(F.c, rep) : "—");
    const min = (F.def("quantity") || {}).min;
    if (min >= 2) {
      // 旧版（V2）：分两批采购，签样总数至少 2 件
      return {
        subtitle: "确认两批签样的合计件数，交给采购跟单员。",
        submit: "确认数量并通知采购",
        context: () => signPathPanel(F, 1),
        note: `两批至少各 1 件，签样总数至少为 ${min} 件。`,
        body: [fields(report, F.field("quantity", { label: "签样总数量", hint: `至少 ${min} 件，由采购分两批采购。` }))],
      };
    }
    // 现在签样一次采购到位，至少 1 件
    return {
      subtitle: "确定本轮签样的件数，交给采购跟单员一次采购。",
      submit: "确认数量并通知采购",
      context: () => signPathPanel(F, 1),
      note: "签样至少 1 件。采购跟单员按这个件数一次采购到位。",
      body: [fields(report, F.field("quantity", { label: "签样件数", hint: "至少 1 件。" }))],
    };
  };
  T.buy_signed = F => {
    if (F.has("batch1")) return twoBatchSigned(F);
    if (!F.has("batch")) return null; // 旧版流程只有数量和采购记录，走通用表单
    // 现在签样一次采购：一组批号和数量（数量只读 = QA 确定的件数），勾选「已提交」后才能登记，采购记录选填
    const c = F.c;
    const target = num((F.def("quantity") || {}).default != null ? F.def("quantity").default : taskData(c, "our_sign_qty").quantity);
    const ret = pendingReturn(c, "buy_signed");
    const round = events(c, "buy_signed").length + 1;
    const prev = lastEvent(c, "buy_signed");
    const prevText = prev ? `第 ${prev.data.signed_round || round - 1} 轮 · ${batchesText(prev.data)}` : "";
    return {
      subtitle: ret ? `第 ${round - 1} 轮签样被客户退回，为第 ${round} 轮重新采购签样。` : `按 QA 确定的 ${target != null ? target : "—"} 件一次采购签样。`,
      submit: ret ? "登记重新采购" : "登记采购",
      serverHint: false, // 服务端提示是「QA 确定签样：N 件，一次采购到位。」，数量框里已经写明
      context: () => sx("本轮签样", sxRows([["批号", F.get("batch") || "待填写"], ["数量", target != null ? `${target} 件` : "—"], ["轮次", `第 ${round} 轮`]]),
        sxFoot(ret ? "上一轮被客户退回，本轮采购后由我方 QA 重新收件、寄出并核对 DSS 归档。" : "采购后由我方 QA 接收签样，再寄给对方 QA。")),
      note: ret ? "重新收件后，我方 QA 继续办理本轮寄出、客户判定和 DSS 归档核对。" : "签样一次采购到位，不分批。我方 QA 收件后，寄出签样和 DSS 归档核对可以同时办理。",
      body: [
        ret ? historyBox([["上一轮退回意见", ret.feedback], prevText ? ["上一轮签样", prevText] : null]) : null,
        fields(F.field("batch", { label: "批号" }),
          F.field("quantity", { label: "签样数量", display: target != null ? `${target} 件` : "", hint: "按 QA 确定的件数一次采购，不能修改。" }),
          F.field("submitted", { hint: "签样采购好并交出后勾选。" }),
          F.field("procurement", { wide: true })),
      ],
    };
  };
  /** 旧版（V2）分两批采购签样 */
  function twoBatchSigned(F) {
    const c = F.c;
    const target = num(taskData(c, "our_sign_qty").quantity);
    const ret = pendingReturn(c, "buy_signed");
    const round = events(c, "buy_signed").length + 1;
    const prev = lastEvent(c, "buy_signed");
    const total = () => { const a = num(F.get("qty1")), b = num(F.get("qty2")); return a == null && b == null ? null : (a || 0) + (b || 0); };
    const totalBox = h("div", { class: "fm-total", "aria-live": "polite" });
    F.live(() => {
      const t = total();
      const diff = t == null || target == null ? null : t - target;
      put(totalBox, h("span", {}, "两批合计"), h("strong", {}, t == null ? "—" : String(t), h("small", {}, " 件")),
        target == null ? null
          : diff === 0 ? h("span", { class: "fm-ok" }, SP.icon("check", "sm"), `与我方 QA 确认的 ${target} 件一致`)
            : h("span", { class: diff == null ? "muted" : "fm-bad" }, diff == null ? `须等于我方 QA 确认的 ${target} 件` : diff < 0 ? `还差 ${-diff} 件（确认 ${target} 件）` : `多出 ${diff} 件（确认 ${target} 件）`));
    });
    F.check(() => {
      const out = [];
      const b1 = F.get("batch1"), b2 = F.get("batch2");
      if (b1 && b2 && b1.toLocaleLowerCase() === b2.toLocaleLowerCase()) out.push({ key: "batch2", msg: "两批批号须不同。" });
      const t = total();
      if (target != null && num(F.get("qty1")) != null && num(F.get("qty2")) != null && t !== target) out.push({ key: "qty2", msg: `两批合计 ${t} 件，须等于我方 QA 确认的 ${target} 件。` });
      return out;
    });
    return {
      subtitle: ret ? `第 ${round - 1} 轮已退回，为第 ${round} 轮登记新的采购批次。` : `将我方 QA 确认的 ${target != null ? target : "—"} 件签样拆为两个批次。`,
      submit: ret ? "登记新一轮采购" : "登记两批采购",
      context: () => batchesPanel("本轮两批签样", F.get("batch1"), F.get("qty1"), F.get("batch2"), F.get("qty2"), `本轮合计 ${total() != null ? total() : "—"} 件 · 第 ${round} 轮`),
      note: ret ? "重新收件后，我方 QA 继续办理本轮寄送、客户确认和 DSS 归档。" : `批号须不同，两批实数之和须等于 ${target != null ? target : "确认的"} 件。`,
      body: [
        ret ? historyBox([["上一轮退回意见", ret.feedback], prev && prev.data.batch1 ? ["上一轮批次", `第 ${prev.data.signed_round || round - 1} 轮 · ${prev.data.batch1} ${prev.data.qty1} 件、${prev.data.batch2} ${prev.data.qty2} 件`] : null]) : null,
        h("div", { class: "fm-pair" }, batchCard("第一批", F.field("batch1"), F.field("qty1")), batchCard("第二批", F.field("batch2"), F.field("qty2"))),
        totalBox,
        fields(F.field("procurement", { wide: true })),
      ],
    };
  }
  /** 签样交接的进度：我方收件 → 寄给对方 QA → 客户判定 */
  const SIGN_PATH = ["我方收件", "寄给对方 QA", "客户判定"];
  T.sign_receive = F => {
    const bs = taskData(F.c, "buy_signed");
    if (F.has("received")) {
      // 现在收件和寄出都是单选：选「已收到」才能登记收件；可以先不寄，寄出时快递单号选填
      const shipped = () => F.get("shipped") === "yes";
      F.when("tracking_no", shipped);
      const track = F.field("tracking_no");
      F.live(() => { track.hidden = !shipped(); });
      return {
        subtitle: "核对采购交来的签样，登记收件；已寄给对方 QA 时可以一并登记。",
        submit: () => (shipped() ? "登记收件并寄出" : "登记收件"),
        context: () => signedPanel(F, { labels: SIGN_PATH, here: shipped() ? 1 : 0, foot: () => archiveLine(F.c) || "收件后即可办理 DSS 归档核对。" }),
        note: () => (shipped() ? "选了已寄出：提交后可以一页登记客户判定、寄回并收件；DSS 归档核对也可以开始办理。"
          : "收件后即可办理 DSS 归档核对。还没寄出的签样，可以稍后在「寄出签样」里登记。"),
        body: [fields(readBox("本轮签样", `第 ${bs.signed_round || 1} 轮 · ${batchesText(bs)}`, { wide: true }),
          F.field("received"), F.field("receipt", { wide: false, rows: 2 }),
          F.field("shipped"), track)],
      };
    }
    // 旧版（V2）：收件记录必填，寄出时填邮寄记录
    return {
      subtitle: "核对采购交来的两批实物；已寄出时可一并登记邮寄记录。",
      submit: () => (F.get("shipment") ? "登记收件并寄出" : "登记收件"),
      context: () => roundBatches(F),
      note: () => (F.get("shipment") ? "填了邮寄记录，提交后同时交给客户收件；DSS 归档也可以开始办理。" : "收件后即可办理 DSS 归档。尚未寄出的签样可稍后登记寄出。"),
      body: [fields(readBox("采购批次", batchText(bs)), F.field("receipt", { wide: true }),
        F.field("shipment", { wide: true, hint: "现在填写会同时交给客户收件；不填可稍后在「寄出签样」补登。" }))],
    };
  };
  T.sign_ship = F => {
    const bs = taskData(F.c, "buy_signed");
    if (F.has("shipped")) {
      // 现在是「已寄出 / 未寄出」单选（默认未寄出，选已寄出才能登记），快递单号和资料都选填
      return {
        subtitle: "签样寄给对方 QA 后登记寄出，快递单号和寄样资料可以不填。",
        submit: "登记寄出",
        context: () => signedPanel(F, { labels: SIGN_PATH, here: 1, foot: () => archiveLine(F.c) }),
        note: "寄出后，客户结果回来时由我方 QA 一页登记客户判定、寄回并收件。",
        body: [fields(readBox("本轮签样", `第 ${bs.signed_round || 1} 轮 · ${batchesText(bs)}`, { wide: true }),
          F.field("shipped"), F.field("tracking_no"),
          F.field("shipping_files", { hint: "快递面单、交接照片等，可以一次选多份；不传也能提交。" }))],
      };
    }
    // 旧版（V2）：补登邮寄记录
    return {
      subtitle: "补登记已收件签样寄给客户 QA 的邮寄记录。",
      submit: "登记寄出",
      context: () => handoverPanel(F, "签样交接", ["我方寄出", "客户收样", "客户判定"], 0),
      note: "下一步由我方 QA 依据客户反馈登记收件。",
      body: [fields(readBox("本轮签样", batchText(bs)), F.field("shipment"))],
    };
  };
  /**
   * DSS 归档核对：三份文件（打样设计稿、Checklist、实验室测试报告）逐份在页面里预览，逐份勾「已核对」，
   * 三份都勾上才能「确认已上传 DSS」。没有回执；签样退回后，新一轮须重新核对三份文件。
   */
  T.archive = F => {
    const c = F.c;
    const round = taskData(c, "buy_signed").signed_round || null;
    const DOCS = [["artwork", "打样设计稿"], ["checklist", "Checklist"], ["report", "实验室测试报告"]].filter(([k]) => F.has(k));
    const checkKeys = new Set(DOCS.map(([k]) => k + "_checked").filter(k => F.has(k)));
    // 以前轮次核对过的版本（签样退回后重新核对时对照）
    const earlier = events(c, "archive").filter(e => e.data && e.data.versions && (!round || e.data.signed_round !== round));
    const NAMES = { artwork: "设计稿", checklist: "Checklist", report: "测试报告" };
    const versionsText = v => Object.entries(v || {}).map(([k, x]) => `${NAMES[k] || k} ${x || "—"}`).join("、");
    const docState = k => {
      const v = versionOf(F.c, F.get(k)) || "未选择";
      return checkKeys.has(k + "_checked") ? `${v} · ${F.get(k + "_checked") === true ? "已核对" : "待核对"}` : v;
    };
    return {
      subtitle: "逐份预览三份归档文件，核对无误后确认已上传 DSS。",
      submit: "确认已上传 DSS",
      serverHint: false, // 服务端提示的内容已写在页面说明和流程提示里
      // 还差的只是「已核对」时，按钮旁写一句总的说明
      gateText: list => (list.length && list.every(x => checkKeys.has(x.key)) ? `${cn(DOCS.length)}份文件都勾「已核对」后才能确认。` : ""),
      // 版本号按当前案件取（F.c）：表单里上传最终版后案件会换成新数据，构建时的 c 里查不到新文件
      context: () => sx("DSS 归档文件",
        sxRows(DOCS.map(([k, name], i) => [`${pad(i + 1)} ${name}`, docState(k)])),
        sxFoot(`${round ? `第 ${round} 轮 · ` : ""}与寄出签样、客户判定同时办理。`)),
      note: "确认后记下确认人、时间和三份文件的版本。签样退回后，新一轮须重新核对三份文件。",
      body: [
        round ? h("p", { class: "fm-lead" }, `本次核对第 ${round} 轮签样的归档文件。`) : null,
        earlier.length ? historyBox(earlier.map(e => [`第 ${e.data.signed_round || "?"} 轮核对`,
          `${versionsText(e.data.versions)} · ${SP.fmtDate(e.at)}${e.data.signed_round && e.data.signed_round !== round ? " · 签样已退回" : ""}`])) : null,
        h("ul", { class: "fm-docs fm-dss" }, DOCS.map(([k, name]) => archiveDoc(F, k, name))),
        DOCS.some(([k]) => (c.upload_kinds || {})[k]) ? h("p", { class: "fhint fm-docshint" }, "可换成本单已上传的其他版本，或上传最终版；换了文件要重新勾「已核对」。", SP.uploadHint()) : null,
      ],
    };
  };
  /**
   * 客户判定、寄回并收件（一页）：判定结果必选。
   * - 退回：修改意见必填，交回采购重新采购签样；收件相关的字段收起，不提交；
   * - 通过：回签样收件日期必填（不晚于今天，带入签样生效日期），签字记录、寄回单号、收件记录和签回资料都选填。
   * 迁移来的旧单会带上已登记的内容（服务端给的 default），照常显示。
   */
  T.client_result = F => {
    const c = F.c;
    const isRet = () => F.decision() === "return", isPass = () => F.decision() === "pass";
    const pick = map => { const d = F.decision(); return map[d] != null ? map[d] : map.none; };
    const bs = taskData(c, "buy_signed");
    const round = bs.signed_round || 1;
    const sr = taskData(c, "sign_receive");
    const shipNo = sr.tracking_no || sr.shipment || ""; // 旧单寄出时写的是邮寄记录
    const PASS_KEYS = ["received_on", "signature", "return_tracking", "receipt", "return_files"].filter(k => F.has(k));
    if (F.has("feedback")) F.when("feedback", isRet);
    for (const k of PASS_KEYS) F.when(k, isPass);

    const conclusion = h("div", { class: "fm-conclusion" }, F.field("decision"));
    F.live(() => conclusion.classList.toggle("warn", isRet()));
    let owner = null;
    if (SP.holder(c, "purchase") != null) {
      owner = readBox("返工岗位", whoFull(c, "purchase"), { hint: says`退回后由${who(c, "purchase")}重新采购签样（第 ${round + 1} 轮）。` });
      F.live(() => { owner.hidden = !isRet(); });
    }
    const feedback = F.has("feedback") ? F.field("feedback", { wide: true, label: "修改意见（必填）",
      placeholder: "写明客户的修改意见，采购会据此重新采购签样。" }) : null;
    const retGroup = feedback ? fields(feedback) : null;
    if (feedback) feedback.classList.add("fm-feedback");
    const passGroup = fields(
      F.field("received_on", { hint: "不晚于今天，会带入签样生效日期。" }), F.field("signature"),
      F.field("return_tracking"), F.field("receipt", { wide: false, rows: 2 }),
      F.field("return_files", { hint: "客户签字页、寄回面单等，可以一次选多份；不传也能提交。" }));
    const prompt = h("p", { class: "fm-pick" }, SP.icon("info", "sm"), h("span", {}, "先选择判定结果：通过时登记回签样收件，退回时写明修改意见。"));
    F.live(() => {
      if (retGroup) retGroup.hidden = !isRet();
      passGroup.hidden = !isPass();
      prompt.hidden = !!F.decision();
    });
    return {
      subtitle: () => pick({ none: "登记客户对本轮签样的判定；通过时一并登记签字、寄回和我方收件。",
        pass: "客户判定通过：登记回签样收件日期，签字记录、寄回单号和收件记录可以补充。",
        return: "客户判定退回：写明修改意见，交回采购重新采购签样。" }),
      submit: () => pick({ none: "登记判定", pass: "登记通过并收件", return: "登记退回" }),
      context: () => sx("签样交接", sxPath(["我方寄出", "客户判定并寄回", "登记有效期"], 1),
        sxRows([["本轮签样", `第 ${round} 轮 · ${batchesText(bs)}`], ["寄出单号", shipNo || "未填写"]]),
        sxFoot(isRet() ? "退回后由采购重新采购签样，本轮 DSS 归档核对要重做。" : archiveLine(c) || "通过后直接登记有效期。")),
      note: () => pick({ none: "通过后直接登记有效期；退回则由采购重新采购签样，本轮 DSS 归档核对要重做。",
        pass: "回签样收件日期会带入签样生效日期，提交后由我方 QA 登记有效期。",
        return: "本轮签样标记为已退回，采购重新采购后进入新一轮；新一轮须重新核对 DSS 归档的三份文件。" }),
      body: [conclusion, fields(F.field("contact"), owner), retGroup, prompt, passGroup],
    };
  };
  T.client_sign_receive = F => {
    const ship = taskData(F.c, "sign_receive").shipment;
    return {
      subtitle: "根据对方 QA 的反馈，登记客户收件情况。",
      submit: "登记客户收件",
      context: () => handoverPanel(F, "签样交接", ["我方寄出", "客户收样", "客户判定"], 1),
      note: (ship ? `邮寄记录：${ship}。` : "") + "登记后等待客户反馈签样判定。",
      body: [fields(F.field("contact"), F.field("receipt", { wide: true }))],
    };
  };
  T.sign_return = F => ({
    subtitle: "客户确认签样通过后，由我方 QA 登记签字和寄回信息。",
    submit: "登记签字与寄回",
    context: () => handoverPanel(F, "签回交接", ["客户寄回", "我方收件", "登记有效期"], 0),
    note: "提交后等待我方 QA 实际收到回签样。",
    body: [fields(F.field("contact"), F.field("signature"), F.field("shipment"))],
  });
  T.sign_back = F => ({
    subtitle: "核对客户寄回的签字样品，登记实际收件日期。",
    submit: "登记回签收件",
    context: () => handoverPanel(F, "签回交接", ["客户寄回", "我方收件", "登记有效期"], 1),
    note: "回签样收件日期将带入签样生效日期。",
    body: [fields(F.field("receipt", { wide: true }), F.field("received_on"))],
  });
  T.validity = F => {
    const result = (startKey, dueKey, years) => {
      const start = F.get(startKey), due = F.get(dueKey);
      const expires = due && isDate(due) ? due : isDate(start) ? addYears(start, years) : "";
      return { expires, custom: !!(due && isDate(due)), remind: expires ? addDays(expires, -45) : "" };
    };
    const box = (startKey, dueKey, years) => {
      const node = h("div", { class: "box read fm-calc" });
      const hint = h("p", { class: "fhint" });
      F.live(() => {
        const r = result(startKey, dueKey, years);
        put(node, r.expires ? h("b", {}, r.expires) : "—", r.remind ? h("span", { class: "fm-filemeta" }, `提醒日 ${r.remind}`) : null);
        hint.textContent = r.custom ? "已填自定义到期日，以服务端认定为准。" : `按生效日 +${years} 年计算，到期前 45 天提醒我方 QA。`;
      });
      return [node, hint];
    };
    const has = F.has("sample_start") && F.has("test_start");
    return {
      subtitle: "核对回签收件日期和通过测试的日期，确认各自的生效时间。",
      submit: "登记有效期",
      context: () => sx("有效期规则", sxDual([["签样", 1, "年"], ["测试", 2, "年"]]), sxFoot("分别按实际生效日计算，提前 45 天提醒我方 QA。")),
      note: "签样有效期 1 年，测试有效期 2 年，各自到期前 45 天提醒我方 QA。",
      body: [fields(
        F.field("sample_start"), F.field("test_start"),
        has ? h("div", { class: "field" }, h("span", { class: "flabel" }, "签样有效至"), box("sample_start", "sample_expires", 1)) : null,
        has ? h("div", { class: "field" }, h("span", { class: "flabel" }, "测试有效至"), box("test_start", "test_expires", 2)) : null,
        F.field("sample_expires", { label: "自定义签样到期日", hint: "留空按生效日 +1 年；须晚于今天和生效日。" }),
        F.field("test_expires", { label: "自定义测试到期日", hint: "留空按生效日 +2 年；须晚于今天和生效日。" }))],
    };
  };
  /** 签样收件入库：现在由业务部门办理，按本轮签样数量入库，入库后进入签样库，由 QC 登记领用和归还 */
  T.stock = F => {
    const bs = taskData(F.c, "buy_signed");
    const total = num((F.def("quantity") || {}).default);
    const archived = taskStatus(F.c, "archive") === "done";
    const list = signedBatches(bs);
    return {
      subtitle: says`${SP.roleName(F.a.role)}登记本轮签样的存放位置、数量和收件日期。`,
      submit: "登记入库",
      serverHint: false, // 服务端提示是「本次数量为 N 件。」，数量框里已经写明
      context: () => sx("本轮待入库",
        sxRows([...list.map(([b, q]) => ["批号", `${b} · ${q} 件`]), ["入库数量", total != null ? `${total} 件` : "—"],
          F.get("stock_location") ? ["存放位置", F.get("stock_location")] : null]),
        sxFoot(`第 ${bs.signed_round || 1} 轮签样`)),
      note: "入库后签样进入签样库，由 QC 登记领用和归还。" + (archived ? "本轮 DSS 归档核对已完成，入库后案件即归档。" : "本轮 DSS 归档核对和入库都完成后，案件转为已归档。"),
      body: [fields(F.field("stock_location"),
        F.field("quantity", { label: "入库数量", display: total != null ? `${total} 件` : "", hint: "按本轮签样数量入库，不能修改。" }),
        F.field("stock_date"))],
    };
  };
  T.borrow = F => {
    const st = SP.stock(F.c);
    F.check(() => {
      const n = num(F.get("quantity"));
      return n != null && n > st.available ? [{ key: "quantity", msg: `不能超过在库可领的 ${st.available} 件。` }] : [];
    });
    return {
      subtitle: "从样品间领用现行签样，用于指定验货批次。",
      submit: "登记领用",
      context: () => stockPanel(F),
      note: () => { const n = num(F.get("quantity")); return n && n <= st.available ? `领用后，可领用数量由 ${st.available} 件变为 ${st.available - n} 件。` : `当前可领用 ${st.available} 件。`; },
      body: [h("div", { class: "fm-voucher" },
        h("div", { class: "fm-stockstrip" }, h("div", {}, h("span", {}, "存放位置"), h("b", {}, st.location || "—")), h("div", {}, h("span", {}, "当前可领用"), h("b", {}, `${st.available} 件`))),
        h("div", { class: "fm-voucherbody" }, fields(
          F.field("borrower", { fallback: SP.person(SP.userId) }),
          F.field("quantity", { fallback: st.available > 0 ? "1" : "", hint: `不超过 ${st.available} 件。` }),
          F.field("purpose", { wide: true }))))],
    };
  };
  T.return = F => {
    const f = F.def("loan_id");
    const options = (f && f.options) || [];
    const loanOf = id => ((F.c.loans || []).find(l => str(l.id) === str(id)) || null);
    const info = h("dl", { class: "fm-loaninfo", "aria-live": "polite" });
    F.live(() => {
      const loan = loanOf(F.get("loan_id"));
      info.hidden = !loan;
      // 领用时间：新记录有具体时间（borrowed_at），旧记录只有日期
      put(info, (loan ? [["领用人", loan.borrower], ["数量", loan.quantity + " 件"], ["用途", loan.purpose],
        ["领用时间", loan.borrowed_at ? SP.fmtDateTime(loan.borrowed_at) : SP.fmtDate(loan.borrowed_on)]]
        .flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v || "—")]) : []));
    });
    return {
      subtitle: "选择一笔未归还领用记录，登记本次验货结果。",
      submit: "登记归还",
      context: () => stockPanel(F),
      note: () => { const loan = loanOf(F.get("loan_id")); return loan ? `本笔记录整笔归还，${loan.quantity} 件签样回到可领用库存。` : "选择待归还记录后，整笔归还到可领用库存。"; },
      body: [h("div", { class: "fm-voucher" },
        h("div", { class: "fm-loanref" }, fields(F.field("loan_id", { wide: true, prompt: "选择待归还记录", fallback: options.length === 1 ? options[0].value : "" })), info),
        h("div", { class: "fm-voucherbody" }, fields(F.field("result", { wide: true }))))],
    };
  };

  /** 通用：按服务端字段顺序渲染；有通过/退回判定时套判定版式 */
  function genericLayout(F) {
    const REDO = { judge: "qa_sample", test_decision: "buy_test", sign_decision: "buy_signed" };
    const title = SP.actionTitle(F.c, F.a);
    if (F.has("decision") && (F.def("decision").options || []).some(o => o.value === "return")) {
      const redoTask = task(F.c, REDO[F.a.key]);
      return decisionLayout(F, {
        title: { none: title }, subtitle: { none: "按客户反馈登记判定结果，退回时写明原因。" },
        submit: { none: "登记判定", pass: "登记通过结果", return: "登记退回" },
        note: { none: "提交后写入办理历史，下一步由对应岗位的经办人继续办理。" },
        handover: redoTask ? { role: redoTask.role, text: "退回后由{name}重新办理。" } : null,
        feedback: { pass: "修改意见", return: "退回原因或修改意见" },
        team: true,
      });
    }
    return {
      team: true,
      subtitle: "按实际情况填写这一步的办理信息，提交后写入办理历史。",
      note: "提交后写入办理历史，下一步由对应岗位的经办人继续办理。",
      body: [],
    };
  }

  /* ======================= 页面 ======================= */
  /**
   * state：{route, c, a, preserved?, banner?, confirmAgain?, notes?, replaceRoot?, ledger?}
   * - preserved：要恢复的已填内容（草稿，或冲突、网络中断前填写的）；
   * - replaceRoot：表单内重绘（提交冲突、网络中断后核对、上传冲突）只替换旧表单节点，不经过 SP.mount，
   *   免得流程模块把“本页有未提交内容”的标记清掉，离开提示失效；
   * - confirmAgain：核对到本人已登记过同一动作（领用、归还、更新版本等可重复办理），再提交前要二次确认；
   * - notes：重绘后附件字段下的状态文字（如“已上传并选中”）；
   * - ledger：{home}，签样库模式（QC、管理员登记领用、归还）：c 是签样库条目拼成的“案件”（见 ledgerCase），提交到签样库接口；
   *   面包屑是「签样库 / 名称 / 登记领用」，不显示阶段条、完整流程，只有能打开案件的人才链接案件页，办完回到签样库。
   */
  function renderForm(state, isCurrent) {
    const { route } = state;
    const ledger = !!state.ledger;
    const home = ledger ? state.ledger.home : "";
    const draftKey = draftKeyOf(state);
    if (!state.preserved) {
      const d = drafts.get(draftKey);
      if (d && d.revision === state.c.revision) {
        state.preserved = d.values;
        if (d.confirmAgain && !state.confirmAgain) { state.confirmAgain = d.confirmAgain; state.banner = state.banner || d.confirmAgain.banner; }
      }
    }
    let root = null;
    const alive = () => isCurrent() && !!root && root.isConnected;
    const F = createForm(state, alive);
    const c = state.c, a = state.a;
    const builder = SP.versionOf(c) >= 2 ? T[a.key] : null;
    const L = (builder && builder(F)) || genericLayout(F);
    const restNodes = F.rest();
    // 签样库模式用接口给的名称（「登记领用」「登记归还」）
    const baseTitle = ledger ? a.label || SP.stepTitle(a.key) : SP.actionTitle(c, a);
    const titleNow = () => val(L.title) || baseTitle;
    const phase = SP.phaseOf(a.key);
    const entry = ledger ? { key: "stock", label: "签样库", href: home } : entryOf(route.from);
    SP.setNav(entry.key);
    // 面包屑末项和窗口标题跟着页面标题走（判定选「退回」后标题变成「登记 QA 样退回」等，两处保持一致）
    let crumbTitle = "";
    const syncCrumb = t => {
      if (t === crumbTitle) return;
      crumbTitle = t;
      // 打不开案件页的人（QC 等）：签样库模式的名称只是文字
      SP.crumb({ label: entry.label, href: entry.href }, ledger ? ledgerCrumbName(c.id, c.title, home, c.can_open) : { label: c.title, href: caseHome(c, route) }, t);
      SP.setTitle(t + " · " + c.title);
    };
    syncCrumb(titleNow());

    const head = SP.pageHead({ eyebrow: ledger ? "签样库" : `阶段 ${pad(phase.no)} / ${phase.short}`, title: titleNow(), subtitle: val(L.subtitle) || " ",
      actions: ledger ? [] : [flowButton(c)] });
    const h1 = head.querySelector("h1"), sub = head.querySelector(".subtitle");
    const msgs = h("div", { class: "fm-msgs" });
    const submitLabel = h("span", {}, val(L.submit) || titleNow());
    // 状态确认（勾选、单选）还没确认时，按钮是灰色，旁边写明还差哪一项（见 syncBusy）
    const gateId = `fm-gate-${++seq}`;
    const gateNote = h("p", { class: "fm-gate", id: gateId, "aria-live": "polite" });
    const submitBtn = h("button", { class: "primary fm-submit", type: "submit", "aria-describedby": gateId }, submitLabel, SP.icon("arrowRight", "sm"));
    const back = ledger ? { href: home, label: "返回签样库" } : backLink(c, route);
    const me = SP.person(SP.userId);
    const form = h("form", { class: "panelbody", novalidate: true, "aria-labelledby": "fm-form-title" },
      h("div", { class: "paneltitle" }, h("h2", { id: "fm-form-title" }, ledger ? "登记信息" : "办理信息"), SP.ownerLabel(`${SP.roleName(a.role)} · ${me}`)),
      msgs,
      L.body,
      restNodes.length ? fields(...restNodes) : null,
      h("div", { class: "actions" }, SP.button(back.label, { variant: "ghost", icon: "arrowLeft", href: back.href, class: "spacer" }), gateNote, submitBtn));
    const contextSlot = h("div", { class: "fm-context" });
    const noteSlot = h("div", { class: "fm-noteslot" });
    const card = SP.caseCard(c, { team: !ledger && (!!L.team || !L.context) });
    if (ledger || (!L.team && L.context)) card.classList.add("fm-caseref");
    root = h("div", { class: ["fm-page", ledger && "fm-ledger"], dataset: { act: a.key } },
      head,
      ledger ? null : SP.stages(c, { current: phase.no }),
      h("div", { class: "cols" },
        h("section", { class: "panel fm-form" }, form),
        h("aside", { class: "stack fm-aside", "aria-label": ledger ? "签样与登记提示" : "案件与流程提示" }, card, contextSlot, noteSlot)));

    const busyLabel = () => (state.busy ? state.busyText || "正在提交…" : val(L.submit) || titleNow());
    const paintNote = () => {
      // 版式已经把服务端提示写进页面说明或字段时（serverHint: false），不再重复
      const hint = a.hint && L.serverHint !== false ? h("p", { class: "fm-serverhint" }, a.hint) : null;
      const text = val(L.note);
      noteSlot.replaceChildren(SP.note({ title: ledger ? "登记提示" : "流程提示", ic: ledger ? "box" : "flow", text: h("div", {}, hint, text ? h("p", {}, text) : null) }));
    };
    F.live(() => {
      const t = titleNow();
      if (h1.textContent !== t) h1.textContent = t;
      syncCrumb(t);
      const s = val(L.subtitle) || "";
      if (sub && sub.textContent !== s) sub.textContent = s;
      submitLabel.textContent = busyLabel();
      put(contextSlot, L.context ? L.context() : null);
      paintNote();
    });
    for (const fn of [].concat(L.check || [])) F.check(fn);

    /* ---------- 提示条 ---------- */
    const showMsg = (tone, text, extra) => {
      const node = h("div", { class: tone === "err" ? "formerror" : "formwarn", role: tone === "err" ? "alert" : "status", tabindex: "-1" },
        SP.icon(tone === "err" ? "alert" : "info", "sm"), h("div", {}, h("p", {}, text), extra || null));
      msgs.replaceChildren(node);
      return node;
    };
    const clearMsg = () => msgs.replaceChildren();
    const summaryText = n => (n === 1 ? "有 1 处需要补充或修改，已在下方标出。" : `有 ${n} 处需要补充或修改，已在下方标出。`);
    /** 校验汇总：条数跟着字段上的错误走，全部改好后收起 */
    const syncSummary = () => {
      const sum = msgs.querySelector("[data-kind=validation]");
      if (!sum) return;
      const n = F.controls().filter(x => x.hasError()).length;
      if (!n) { clearMsg(); return; }
      const p = sum.querySelector("p");
      if (p && p.textContent !== summaryText(n)) p.textContent = summaryText(n);
    };
    F.syncSummary = syncSummary;
    // 每次改动后重新核对已标出的错误：改好的、或判定改为「通过」后不再必填的收起，仍不对的保留并更新说明。
    // 上传被拒的提示只在这个附件字段再次改动时重新核对。
    F.onChanged = source => {
      const marked = F.controls().filter(x => x.hasError() && (x.errorKind !== "upload" || x === source));
      if (marked.length) {
        const errors = F.validate();
        for (const ctl of marked) {
          const e = errors.find(x => x.key === ctl.key);
          if (!e) ctl.clearError();
          else if (ctl.errorText !== e.msg || ctl.errorKind !== "validation") ctl.setError(e.msg);
        }
      }
      syncSummary();
    };
    /** 还没确认的状态：「勾选「已提交」后才能登记交付。」「选「已收到」后才能登记收件。」；版式可以给一句总的说明（gateText） */
    const gateText = list => {
      if (!list.length) return "";
      const custom = L.gateText ? L.gateText(list) : "";
      return custom || `${list.map(x => `${x.verb}「${x.text}」`).join("、")}后才能${val(L.submit) || titleNow()}。`;
    };
    const syncBusy = () => {
      const blocked = state.busy || state.uploading > 0 || state.lost;
      const waiting = blocked ? [] : F.unconfirmed();
      submitBtn.disabled = blocked || waiting.length > 0;
      submitBtn.classList.toggle("busy", !!state.busy);
      submitBtn.setAttribute("aria-busy", state.busy ? "true" : "false");
      submitLabel.textContent = busyLabel();
      const why = gateText(waiting);
      if (gateNote.textContent !== why) gateNote.textContent = why;
      for (const x of F.controls()) if (x.lockUpload) x.lockUpload(state.uploading > 0 || !!state.busy);
    };
    state.uploading = state.uploading || 0;
    F.syncBusy = syncBusy;
    F.live(syncBusy); // 每次勾选、改选后重新核对按钮能不能点
    const lost = () => {
      state.lost = true;
      syncBusy();
      if (ledger) {
        showMsg("warn", "签样库已更新，这一项现在不能登记。", SP.button("回到签样库", { variant: "ghost", small: true, href: home, iconAfter: "arrowRight" }));
        return;
      }
      showMsg("warn", SP.isDeleted(state.c) ? "这张打样单已删除，恢复后才能继续办理。" : "单据已被他人更新，这一步已办理或暂时不能办理。",
        SP.button("回到案件查看最新进度", { variant: "ghost", small: true, href: caseHome(state.c, route), iconAfter: "arrowRight" }));
    };
    /** 签样库里已经找不到这份签样（已删除，或已不在库） */
    const gone = () => {
      state.lost = true;
      syncBusy();
      showMsg("warn", "这份签样已不在签样库里（可能已被删除）。", SP.button("返回签样库", { variant: "ghost", small: true, href: home, icon: "arrowLeft" })).focus();
    };

    /* ---------- 上传（附件字段） ---------- */
    F.upload = async (ctl, kind, file) => {
      const problem = fileProblem(file);
      if (problem) { ctl.setStatus("", ""); ctl.setError(problem, "upload"); syncSummary(); return; }
      ctl.clearError();
      state.uploading++;
      syncBusy();
      ctl.setBusy(true);
      ctl.setStatus(`正在上传 ${file.name}（${SP.fileSize(file.size)}）…`, "busy");
      let sentWith = state.c;
      try {
        let res, conflict = false;
        try { res = await sendFile(sentWith, kind, file); } catch (err) {
          if (err.status !== 409) throw err;
          // 单据刚被他人更新：重读；这一步仍可办就用新版本号重传一次，再按最新内容重绘表单，提示核对后再提交
          conflict = true;
          const fresh = await SP.data.case(state.c.id, { force: true });
          if (!alive()) return;
          if (!(fresh.case.available_actions || []).some(x => x.key === a.key)) { state.c = fresh.case; ctl.setStatus("", ""); lost(); return; }
          sentWith = fresh.case;
          res = await sendFile(sentWith, kind, file);
        }
        if (!alive()) return;
        SP.data.accept(res.case.id, res.case);
        const added = newestFile(res.case, sentWith, kind);
        if (conflict) {
          const next = (res.case.available_actions || []).find(x => x.key === a.key);
          if (!next) { state.c = res.case; ctl.setStatus("", ""); lost(); return; }
          const kept = F.values();
          if (added) kept[ctl.key] = String(added.id);
          renderForm({ route, c: res.case, a: next, preserved: kept, replaceRoot: root,
            banner: "单据已被他人更新，已按最新内容重新显示并保留你填写的内容，请核对后再提交。",
            notes: added ? { [ctl.key]: `已上传并选中：${added.name}` } : null }, isCurrent);
          return;
        }
        state.c = res.case;
        F.refreshFiles(kind);
        if (added) ctl.choose(added.id);
        ctl.setStatus(added ? `已上传并选中：${added.name}` : "已上传。", "ok");
        F.changed(ctl);
      } catch (err) {
        if (!alive()) return;
        ctl.setStatus("", "");
        ctl.setError(uploadError(err), "upload");
        syncSummary();
      } finally {
        state.uploading--;
        if (alive()) { ctl.setBusy(false); syncBusy(); }
      }
    };

    /* ---------- 提交前上传暂存的文件（多份附件） ---------- */
    /** 换成服务端返回的最新案件（上传成功或重读后） */
    const adopt = (fc, kind) => {
      SP.data.accept(fc.id, fc);
      state.c = fc;
      F.refreshFiles(kind);
    };
    /** 上传时单据已被他人更新：按最新内容重绘表单（保留已填内容、勾选和还没上传的文件），或提示这一步已不能办 */
    const uploadConflict = async freshCase => {
      let fc = freshCase;
      if (!fc) {
        try { fc = (await SP.data.case(state.c.id, { force: true })).case; } catch (err) {
          if (!alive()) return;
          showMsg("err", "重新读取案件没有成功：" + (err.message || "请稍后重试。")).focus();
          return;
        }
      }
      if (!alive()) return;
      const next = (fc.available_actions || []).find(x => x.key === a.key);
      if (!next) { state.c = fc; lost(); return; }
      renderForm({ route, c: fc, a: next, preserved: F.values(), replaceRoot: root,
        banner: "单据已被他人更新，已按最新内容重新显示，并保留你填写的内容和还没上传的文件，请核对后再提交。" }, isCurrent);
    };
    /**
     * 网络中断后的核对：重读案件，找发送前没有、名称和大小都对得上的同类附件。
     * 返回 {hit}（hit 为已传上去的附件或 null）；期间单据还有别的更新时返回 {conflict: 最新案件}。
     */
    const settleUncertain = async (ctl, item) => {
      const fc = (await SP.data.case(state.c.id, { force: true })).case;
      const hit = landedFile(fc, item.uncertain, ctl.kind, item.file);
      const known = new Set((state.c.attachments || []).map(x => String(x.id)));
      const expected = Number(state.c.revision) + (hit && !known.has(String(hit.id)) ? 1 : 0);
      if (Number(fc.revision) !== expected) return { hit, conflict: fc };
      adopt(fc, ctl.kind);
      return { hit };
    };
    /** 某份文件没传上去：行里标出，字段下写原因，顶部说明这次没有提交、已传上去的不会重复上传 */
    const uploadFailed = (ctl, item, done, reason) => {
      // 结果不确定（网络中断、还没法核对）时不说“没有上传成功”
      const what = `「${item.file.name}」` + (item.uncertain ? "的上传结果还不确定" : "没有上传成功");
      if (!item.uncertain) ctl.markFailed(item, true);
      ctl.setStatus("", "");
      ctl.setError(`${what}：${reason}`, "upload");
      syncSummary();
      showMsg("err", `${what}，这次还没有提交。` + (done ? `已上传的 ${done} 份不会重复上传，` : "") + "处理好后再提交即可。").focus();
    };
    /** 核对时发现期间单据还有别的更新：已传上去的先记成已上传，再按最新内容重绘表单 */
    const conflictAfterSettle = async (ctl, item, r) => {
      if (r.hit) { state.c = r.conflict; ctl.markUploaded(item, r.hit); }
      ctl.setStatus("", "");
      await uploadConflict(r.conflict);
    };
    /**
     * 上传一份暂存的文件。网络中断时马上重读核对它是否其实已经传上去；还连不上就记下来，下次提交前先核对，不会重复上传。
     * 返回 {ok: true, file}；{ok: false, reason} 表示停在这份（reason 写进提示）；{ok: false} 表示已另行处理（重绘或已离开）。
     */
    const uploadOne = async (ctl, item) => {
      if (item.failed) ctl.markFailed(item, false);
      if (item.uncertain) {
        let r;
        try { r = await settleUncertain(ctl, item); } catch (err) {
          return { ok: false, reason: err.status === 0 ? "网络仍然没有连通，还不能确认它是否已经传上去。请检查网络后再提交。"
            : "重新读取案件没有成功：" + (err.message || "请稍后重试。") };
        }
        if (!alive()) return { ok: false };
        if (r.conflict) { await conflictAfterSettle(ctl, item, r); return { ok: false }; }
        if (r.hit) return { ok: true, file: r.hit };
        ctl.markUncertain(item, null); // 确认没传上去：照常上传
      }
      const before = state.c;
      try {
        const res = await sendFile(before, ctl.kind, item.file);
        if (!alive()) return { ok: false };
        adopt(res.case, ctl.kind);
        return { ok: true, file: newestFile(res.case, before, ctl.kind) };
      } catch (err) {
        if (!alive()) return { ok: false };
        if (err.status === 409) { ctl.setStatus("", ""); await uploadConflict(); return { ok: false }; }
        if (err.status !== 0) return { ok: false, reason: uploadError(err) };
        ctl.markUncertain(item, (before.attachments || []).map(x => x.id));
        let r = null;
        try { r = await settleUncertain(ctl, item); } catch (_) { r = null; } // 还连不上：保留“结果不确定”，下次提交前再核对
        if (!alive()) return { ok: false };
        if (!r) return { ok: false, reason: "网络连接中断，还不能确认它是否已经传上去。再次提交时会先核对，不会重复上传。" };
        if (r.conflict) { await conflictAfterSettle(ctl, item, r); return { ok: false }; }
        if (r.hit) return { ok: true, file: r.hit };
        ctl.markUncertain(item, null);
        return { ok: false, reason: "网络连接中断，文件没有传上去。请检查网络后再提交。" };
      }
    };
    /**
     * 按显示顺序逐份上传暂存的文件，每次用上一次返回的版本号（revision 接力）；传好的变成勾选的已上传项。
     * 中途失败就停下并说明原因：再点提交时只传剩下的，已传上去的不会重复上传。
     * 返回 true 表示都已传完、可以提交办理；false 表示已停下（错误已显示，或表单已按最新内容重绘）。
     */
    const flushStaged = async () => {
      for (const ctl of F.controls()) {
        // 收起的字段（例如客户判定退回时的签回资料）不上传
        const queue = ctl.pending && F.active(ctl.key) ? ctl.pending() : [];
        if (!queue.length) continue;
        let done = 0;
        ctl.clearError();
        ctl.setBusy(true);
        try {
          for (const item of queue) {
            ctl.setStatus(`正在上传 ${done + 1}/${queue.length}：${item.file.name}…`, "busy");
            state.busyText = `正在上传 ${done + 1}/${queue.length}…`;
            syncBusy();
            const step = await uploadOne(ctl, item);
            if (!alive()) return false;
            if (!step.ok) {
              if (step.reason) uploadFailed(ctl, item, done, step.reason);
              return false;
            }
            ctl.markUploaded(item, step.file);
            done++;
            F.saveDraft();
          }
          ctl.setStatus(`已上传 ${done} 份。`, "ok");
        } finally {
          if (alive()) ctl.setBusy(false);
        }
      }
      return true;
    };

    /* ---------- 重读 ---------- */
    /** 页内切到办理历史：草稿还在，按浏览器后退回到表单时内容会恢复。签样库模式回到签样库（QC 看不到办理历史） */
    const historyLink = () => {
      if (ledger) return SP.button("回到签样库核对借还记录", { variant: "ghost", small: true, icon: "box", href: home });
      const link = SP.button("查看办理历史", { variant: "ghost", small: true, icon: "history", href: SP.url.case(c.id, { tab: "history", from: route.from }) });
      link.addEventListener("click", ev => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
        ev.preventDefault();
        SP.setParams({ tab: "history", act: "", drawer: "", view: "", kind: "" });
        window.scrollTo(0, 0);
      });
      return link;
    };
    const recheckButton = () => SP.button(ledger ? "重新读取签样库，核对是否已登记" : "重新读取案件，核对是否已提交", { variant: "ghost", small: true, icon: "refresh", onClick: ev => {
      const restore = typeof SP.busy === "function" ? SP.busy(ev.currentTarget, "正在核对…") : () => {};
      recheck("uncertain").finally(restore);
    } });
    /** 重读最新数据：{c, next}；签样库模式读签样库，找不到这份签样时返回 {gone: true} */
    const reload = async () => {
      if (ledger) {
        const data = await SP.data.ledger({ force: true });
        const item = (data.items || []).find(x => String(x.id) === String(state.c.id));
        if (!item) return { gone: true };
        const fc = ledgerCase(item);
        return { c: fc, next: (fc.available_actions || []).find(x => x.key === a.key) || null };
      }
      SP.data.invalidate(state.c.id);
      const fresh = await SP.data.case(state.c.id, { force: true });
      return { c: fresh.case, next: (fresh.case.available_actions || []).find(x => x.key === a.key) || null };
    };
    /**
     * 重读后决定怎么办。reason：conflict（提交时 409）/ uncertain（网络中断，提交结果不确定）。
     * 先在办理历史里找提交之后本人登记的同一动作：找到就说明那次提交其实成功了（响应在网络上丢了）。
     * 可重复办理的动作（领用、归还、更新版本）此后仍可办，不能再写“仍待办理”，要先核对、再提交前二次确认。
     * 签样库模式的“办理历史”由借还记录排成（见 loanEvents）。
     */
    const recheck = async reason => {
      const kept = F.values();
      const uncertain = !!state.pendingUncertain;
      const sent = state.sent || { revision: state.c.revision, history: (state.c.history || []).length, title: titleNow() };
      let got;
      try {
        got = await reload();
      } catch (err) {
        if (!alive()) return;
        showMsg("err", (ledger ? "重新读取签样库没有成功：" : "重新读取案件没有成功：") + (err.message || "请稍后重试。"), uncertain ? recheckButton() : null).focus();
        return;
      }
      if (!alive()) return;
      if (got.gone) { gone(); return; }
      const fc = got.c, next = got.next;
      const mine = (fc.history || []).slice(sent.history).filter(e => e.action === a.key && String(e.actor_id) === SP.userId);
      const landed = mine.length ? mine[mine.length - 1] : null;
      const when = landed ? SP.fmtDateTime(landed.at) : "";
      if (!next) {
        drafts.delete(draftKey);
        markDirty(false);
        if (ledger) {
          if (landed && uncertain) SP.flash(`已${sent.title}：${fc.title}。重新读取后已核对到这条记录。`);
          else if (landed) SP.flash(`「${sent.title}」已有你 ${when} 登记的记录（可能在另一个窗口提交），这里是签样库的最新情况。`, "warn");
          else SP.flash(`签样库已被他人更新，「${titleNow()}」现在不能登记。这里是签样库的最新情况。`, "warn");
          leave(home);
          return;
        }
        if (landed && uncertain) SP.flash("已提交：" + sent.title + "。重新读取后已核对到这条办理记录。");
        else if (landed) SP.flash(`「${sent.title}」已有你 ${when} 登记的记录（可能在另一个窗口提交），这里是案件的最新进度。`, "warn");
        else if (SP.isDeleted(fc)) SP.flash(`这张打样单已删除，「${titleNow()}」没有提交。恢复后才能继续办理。`, "warn");
        else SP.flash("单据已被他人更新，「" + titleNow() + "」已办理或暂时不能办理。这里是案件的最新进度。", "warn");
        leave(caseHome(fc, route));
        return;
      }
      const where = ledger ? "签样库" : "办理历史";
      let banner, confirmAgain = null;
      if (landed) {
        banner = uncertain
          ? `${where}里已有你 ${when} 登记的「${sent.title}」，刚才的提交很可能已经成功。请先${ledger ? "回到签样库核对借还记录" : "查看办理历史"}；确实需要再登记一次时再提交。`
          : `${ledger ? "签样库" : "单据"}已更新：${where}里已有你 ${when} 登记的「${sent.title}」（可能在另一个窗口提交）。你填写的内容已保留；确实需要再登记一次时再提交。`;
        confirmAgain = { at: landed.at, title: sent.title, banner };
      } else if (reason === "uncertain" || uncertain) {
        const what = ledger ? "签样库" : "案件";
        banner = fc.revision === sent.revision
          ? `已重新读取${what}：刚才的提交没有送达，你填写的内容已保留，可以重新提交。`
          : `已重新读取${what}：刚才的提交没有送达，期间${ledger ? "签样库" : "单据"}有其他更新。你填写的内容已保留，请核对后再提交。`;
      } else {
        banner = ledger ? "签样库已被他人更新，已按最新数量重新显示并保留你填写的内容，请核对后再提交。"
          : "单据已被他人更新，已保留你填写的内容，请核对后再提交。";
      }
      renderForm({ route, c: fc, a: next, preserved: kept, banner, confirmAgain, replaceRoot: root, ledger: state.ledger || null }, isCurrent);
    };

    /* ---------- 提交 ---------- */
    const post = payload => SP.api((ledger ? "/api/ledger/" + encodeURIComponent(state.c.id) : SP.apiPath(state.c.id)) + "/actions",
      { revision: state.c.revision, action: a.key, payload });
    const submit = async () => {
      if (state.busy || state.uploading > 0 || state.lost) return;
      // 状态还没确认（按钮是灰色）：不提交，焦点移到还差的那一项
      const waiting = F.unconfirmed();
      if (waiting.length) {
        syncBusy();
        const first = F.controls().find(x => x.key === waiting[0].key);
        if (first) first.focus();
        return;
      }
      const errors = F.validate();
      for (const ctl of F.controls()) ctl.clearError();
      if (errors.length) {
        clearMsg();
        for (const e of errors) { const ctl = F.controls().find(x => x.key === e.key); if (ctl) ctl.setError(e.msg); }
        showMsg("err", summaryText(errors.length)).dataset.kind = "validation";
        const first = F.controls().find(x => errors.some(e => e.key === x.key));
        if (first) first.focus();
        return;
      }
      const shown = titleNow();
      if (state.confirmAgain) {
        const again = state.confirmAgain;
        const ok = await SP.confirm({ title: "再登记一次？",
          body: ledger ? `签样库里已有你 ${SP.fmtDateTime(again.at)} 登记的「${again.title}」。再次提交会新增一条借还记录。`
            : `办理历史里已有你 ${SP.fmtDateTime(again.at)} 登记的「${again.title}」。再次提交会新增一条办理记录。`,
          okLabel: "仍要提交", cancelLabel: "先不提交", tone: "primary" });
        if (!ok || !alive() || state.busy) return;
        state.confirmAgain = null;
        F.saveDraft();
      }
      clearMsg();
      state.busy = true;
      syncBusy();
      // 多份附件：先把暂存的文件按顺序传上去（已传上去的不会重复上传），全部传完再提交办理
      if (F.controls().some(x => x.pending && F.active(x.key) && x.pending().length)) {
        const ok = await flushStaged();
        if (!alive()) return;
        state.busyText = "";
        if (!ok) { state.busy = false; syncBusy(); return; }
        F.saveDraft();
        syncBusy();
      }
      // 网络中断后结果未定时保留当时的快照，之后无论重交还是核对，都按它判断那次提交是否已经成功
      if (!state.pendingUncertain) state.sent = { revision: state.c.revision, history: (state.c.history || []).length, title: shown };
      try {
        await post(F.payload());
        drafts.delete(draftKey);
        markDirty(false);
        if (ledger) {
          SP.data.invalidate();
          SP.flash(`已${shown}：${state.c.title}`);
          leave(home);
          return;
        }
        SP.data.invalidate(state.c.id);
        SP.flash("已提交：" + shown);
        leave(caseHome(state.c, route));
      } catch (err) {
        state.busy = false;
        if (!alive()) return;
        syncBusy();
        if (err.status === 409) {
          showMsg("warn", (ledger ? "签样库" : "单据") + "已被他人更新，正在读取最新内容…");
          await recheck("conflict");
        } else if (err.status === 404 && ledger) {
          gone();
        } else if (err.status === 0) {
          state.pendingUncertain = true;
          showMsg("err", ledger ? "网络连接中断，登记结果不确定。请重新读取签样库，核对借还记录里是否已有这条记录，再决定是否重交。" : err.message, recheckButton()).focus();
        } else {
          showMsg("err", err.message || "暂时无法提交，请稍后重试。").focus();
        }
      }
    };
    form.addEventListener("submit", ev => { ev.preventDefault(); submit(); });

    if (state.replaceRoot && state.replaceRoot.isConnected) state.replaceRoot.replaceWith(root);
    else SP.mount(root);
    F.sync();
    syncBusy();
    if (state.notes) {
      for (const [key, text] of Object.entries(state.notes)) {
        const ctl = F.controls().find(x => x.key === key);
        if (ctl && ctl.setStatus) ctl.setStatus(text, "ok");
      }
    }
    // 恢复的内容记进草稿（版本号已更新），离开后按浏览器后退回来仍能恢复
    if (state.preserved) { F.saveDraft(); markDirty(true); }
    if (state.banner) showMsg("warn", state.banner, state.confirmAgain ? historyLink() : null).focus();
    // 地址带 drawer=flow 时由流程模块在 SP.mount 之后自动打开抽屉，这里不重复处理。
  }

  /** 动作不在 available_actions 里：说明原因，只给返回入口，不渲染提交。已删除的单写明要先恢复 */
  function renderUnavailable(c, route) {
    const known = SP.stepTitle(route.act) !== route.act;
    const title = known ? SP.stepTitle(route.act) : "办理表单";
    const phase = known ? SP.phaseOf(route.act) : SP.PHASES[SP.currentPhase(c) - 1];
    const entry = entryOf(route.from);
    const deleted = SP.isDeleted(c);
    const del = c.deleted || {};
    SP.setNav(entry.key);
    SP.crumb({ label: entry.label, href: entry.href }, { label: c.title, href: caseHome(c, route) }, title);
    SP.setTitle(title + " · " + c.title);
    const mine = typeof SP.sortActions === "function" ? SP.sortActions(c, c.available_actions || []) : (c.available_actions || []);
    // 「2026-12-11 16:30 由 业务1 删除」；能恢复的人（本单业务经办人、管理员）回案件页恢复，其他人联系业务经办人
    const deletedWhen = [del.at ? SP.fmtDateTime(del.at) : "", del.by != null ? says`由 ${SP.person(del.by)} 删除` : "已删除"].filter(Boolean).join(" ");
    const deletedText = deletedWhen + (SP.canManage(c) ? "。回到案件页可以恢复这张打样单。" : "。需要继续办理时，请联系本单的业务经办人恢复。");
    // 旧的领用、归还地址：这两项已改由 QC（和管理员）在签样库登记，不再挂在案件上
    const loan = route.act === "borrow" || route.act === "return";
    const why = loan ? "签样领用和归还由 QC 或管理员在签样库里登记，不在案件里办理。"
      : "可能已由其他经办人办理、还没轮到这一步，或当前账号不是这一步的经办人。请回到案件查看最新进度。";
    SP.mount(h("div", { class: "fm-page" },
      SP.pageHead({ eyebrow: `阶段 ${pad(phase.no)} / ${phase.short}`, title,
        subtitle: deleted ? "这张打样单已删除，恢复后才能继续办理。" : loan ? "这一项不在案件里办理。" : "这一步已办理或暂时不能办理。", actions: [flowButton(c)] }),
      SP.stages(c, { current: phase.no }),
      h("div", { class: "cols" },
        h("section", { class: "panel" }, h("div", { class: "panelbody" },
          deleted
            ? SP.empty({ icon: "trash", title: "这张打样单已删除", text: deletedText })
            : SP.empty({ icon: loan ? "box" : "info", title: loan ? "这一项在签样库登记" : "这一步已办理或暂时不能办理", text: why,
              action: loan && SP.hasLedger ? SP.button("打开签样库", { variant: "ghost", iconAfter: "arrowRight", href: SP.url.home({ view: "stock" }) }) : null }),
          mine.length ? h("div", { class: "fm-others" }, h("h3", {}, "你现在可以办理"),
            h("ul", {}, mine.map(x => h("li", {}, h("a", { href: SP.url.case(c.id, { act: x.key, from: route.from }) }, SP.actionTitle(c, x), SP.icon("arrowRight", "sm")))))) : null,
          h("div", { class: "actions" }, SP.button("返回案件", { variant: "primary", icon: "arrowLeft", href: caseHome(c, route) })))),
        h("aside", { class: "stack fm-aside", "aria-label": "案件" }, SP.caseCard(c)))));
  }

  SP.views.form = async ({ route, isCurrent }) => {
    const entry = entryOf(route.from);
    SP.setNav(entry.key);
    SP.crumb({ label: entry.label, href: entry.href }, "办理表单");
    SP.setTitle("办理表单");
    SP.showLoading("正在读取办理表单…");
    let detail;
    try {
      detail = await SP.data.case(route.caseId);
    } catch (err) {
      if (!isCurrent()) return;
      if (err.status === 404 || err.status === 403) {
        SP.crumb({ label: entry.label, href: entry.href }, "找不到打样单");
        const box = SP.fail(err);
        box.append(SP.button("返回案件台账", { variant: "ghost", icon: "arrowLeft", href: SP.url.home() }));
        SP.mount(box);
        return;
      }
      SP.mount(SP.fail(err, () => { SP.data.invalidate(route.caseId); SP.render(); }));
      return;
    }
    if (!isCurrent()) return;
    const c = detail.case;
    const a = (c.available_actions || []).find(x => x.key === route.act);
    if (!a) { renderUnavailable(c, route); return; }
    renderForm({ route, c, a }, isCurrent);
  };

  /* ======================= 签样库：QC 和管理员登记领用、归还 ======================= */
  /** 签样库条目的借还记录排成“办理历史”（按时间先后），用来核对网络中断、冲突时那次登记是否已经成功 */
  function loanEvents(loans) {
    const out = [];
    (loans || []).forEach((l, i) => {
      out.push({ step: "qc", action: "borrow", actor_id: l.borrowed_by, at: str(l.borrowed_at || l.borrowed_on), n: 2 * i, data: { loan_id: str(l.id) } });
      if (l.returned_on) out.push({ step: "qc", action: "return", actor_id: l.returned_by, at: str(l.returned_at || l.returned_on), n: 2 * i + 1, data: { loan_id: str(l.id) } });
    });
    return out.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : x.n - y.n));
  }
  /** 签样库条目 → 办理表单用的“案件”：只有入库数据、借还记录和能办的领用 / 归还表单（SP.stock 按它计算库存）；
   *  can_open 表示本人能不能打开这张案件（面包屑里的名称是否链接案件页） */
  function ledgerCase(item) {
    const stock = item.stock || {};
    return {
      id: item.id, revision: item.revision, title: item.title, style: item.style || "", customer: item.customer || "",
      status: item.status, workflow_version: 3, roles: {},
      tasks: {
        stock: { role: "business", status: "done", data: { stock_location: stock.location || "", quantity: Number(stock.quantity) || 0, stock_date: stock.date || "" } },
        qc: { role: "qc", status: "active", data: {} },
      },
      loans: item.loans || [], attachments: [], history: loanEvents(item.loans), expiries: {},
      available_actions: item.actions || [], upload_kinds: {}, can_manage: false, can_open: !!item.can_open,
    };
  }
  const LEDGER_VERB = { borrow: "登记领用", return: "登记归还" };
  /** 签样库页的外框：页头 + 正文 + 右侧签样卡（不显示阶段条和完整流程）；找不到签样时正文占满整行 */
  function ledgerPage({ title, subtitle, body, item }) {
    const panel = h("section", { class: "panel" }, h("div", { class: "panelbody" }, body));
    const card = item ? SP.caseCard(ledgerCase(item), { team: false }) : null;
    if (card) card.classList.add("fm-caseref");
    return h("div", { class: ["fm-page", "fm-ledger"] },
      SP.pageHead({ eyebrow: "签样库", title, subtitle }),
      card ? h("div", { class: "cols" }, panel, h("aside", { class: "stack fm-aside", "aria-label": "签样" }, card)) : panel);
  }
  /** 面包屑里的签样名称：能打开这张案件的人（本单经办人、管理员）可以点进案件，其他人（QC 等）只是文字 */
  const ledgerCrumbName = (id, title, from, canOpen) => (canOpen ? { label: title, href: SP.url.case(id, { from }) } : title);
  /** 签样库里没有这份签样：已删除、还没入库，或地址有误 */
  function ledgerMissing(home, verb) {
    SP.crumb({ label: "签样库", href: home }, "找不到签样");
    SP.setTitle("找不到签样");
    SP.mount(ledgerPage({ title: verb, subtitle: "请回到签样库查看最新情况。",
      body: [SP.empty({ icon: "box", title: "这份签样已不在签样库里（可能已被删除）", text: "签样库只列出已入库、没有删除的签样。" }),
        h("div", { class: "actions" }, SP.button("返回签样库", { variant: "primary", icon: "arrowLeft", href: home }))] }));
  }
  /** 这份签样现在不能登记这一项：不是 QC 或管理员；可领用为 0；没有待归还的记录 */
  function ledgerUnavailable(item, route, home, verb) {
    const st = SP.stock(ledgerCase(item));
    const text = !SP.canRegisterLoans ? "签样领用和归还由 QC 或管理员在签样库登记，其他同事可以查看在库情况和借还记录。"
      : route.act === "borrow" ? `这份签样现在没有可领用的数量：在库 ${st.stocked} 件，借出未还 ${st.out} 件。`
        : route.act === "return" ? "这份签样现在没有待归还的领用记录。"
          : "请在签样库里选择要登记的领用或归还。";
    const others = item.actions || [];
    SP.crumb({ label: "签样库", href: home }, ledgerCrumbName(item.id, item.title, home, item.can_open), verb);
    SP.setTitle(verb + " · " + item.title);
    SP.mount(ledgerPage({ title: verb, subtitle: "这一项现在不能登记。", item,
      body: [SP.empty({ icon: "info", title: "这一项现在不能登记", text }),
        others.length ? h("div", { class: "fm-others" }, h("h3", {}, "你现在可以登记"),
          h("ul", {}, others.map(x => h("li", {}, h("a", { href: SP.url.home({ view: "stock", case: item.id, act: x.key, from: route.from }) }, x.label || LEDGER_VERB[x.key] || x.key, SP.icon("arrowRight", "sm")))))) : null,
        h("div", { class: "actions" }, SP.button("返回签样库", { variant: "primary", icon: "arrowLeft", href: home }))] }));
  }

  SP.views.stockform = async ({ route, isCurrent }) => {
    const home = ledgerHome(route);
    const verb = LEDGER_VERB[route.act] || "登记借还";
    SP.setNav("stock");
    SP.crumb({ label: "签样库", href: home }, verb);
    SP.setTitle(verb);
    SP.showLoading("正在读取签样库…");
    let data;
    try {
      data = await SP.data.ledger();
    } catch (err) {
      if (!isCurrent()) return;
      if (err.status === 403 || err.status === 404) {
        // 签样库所有人都能看；读不到时（权限或地址有误）给回案件台账的入口
        const box = SP.fail(err);
        box.append(SP.button("返回案件台账", { variant: "ghost", icon: "arrowLeft", href: SP.url.home() }));
        SP.mount(box);
        return;
      }
      SP.mount(SP.fail(err, () => { SP.data.invalidate(); SP.render(); }));
      return;
    }
    if (!isCurrent()) return;
    const item = (data.items || []).find(x => String(x.id) === String(route.stockCase));
    if (!item) { ledgerMissing(home, verb); return; }
    const a = (item.actions || []).find(x => x.key === route.act);
    if (!a) { ledgerUnavailable(item, route, home, verb); return; }
    renderForm({ route, c: ledgerCase(item), a, ledger: { home } }, isCurrent);
  };
})();
