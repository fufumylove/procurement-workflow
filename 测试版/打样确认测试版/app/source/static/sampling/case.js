"use strict";
/*
 * 打样确认 · case 模块：案件详情（6 个页签）、到期提醒详情、软删除与恢复、更换经办人。
 *   SP.views.case    {base}/<id>?tab=overview|team|flow|files|ledger|history
 *   SP.views.expiry  {base}/<id>?view=expiry&kind=sample|test
 * 内容只用 SP.h / textContent 生成；办理和上传入口只来自接口返回的 available_actions / upload_kinds，
 * 删除、恢复和「更换」按 SP.canManage 显示（本单业务部门经办人或管理员），服务端仍复核权限和版本。
 * 删除是软删除：已删除的单每个页签顶部都有提示条，办理、上传和更换经办人都停用，恢复后可以继续。
 * 第二轮走查（流程 V3）：买手确认样只登记一段「信息核对」，签样一次采购一组批号和件数，DSS 归档核对勾选三份文件并记下版本，
 * 客户判定、寄回并收件合成一页。旧单（迁移来的 V2）的步骤数据和办理历史仍是原样：三段核对拼成一段显示，
 * 两批签样按「批号 · 件数」逐条列出，DSS 回执照常显示。
 */
(() => {
  const SP = window.SamplingUI;
  if (!SP) return;
  const h = SP.h;
  const doc = document;

  /* ======================= 模块状态 ======================= */
  let pendingFocus = "";       // 重绘后要聚焦的元素：data-cs-focus 的值，或 "tab:<页签>"
  let uploadNote = null;       // 上传完成后重绘时显示一次：{caseId, kind, text, tone}
  let uploading = false;
  let swap = null;             // 「经办人」页签里展开的更换：{caseId, role, value, error}；重绘（例如版本冲突重读）后保持展开
  const IMAGE_KIND = "sample_image";
  const MAX_IMAGES = 20;       // 样品图片一次最多选 20 张（与新建页一致）

  const TABS = [
    { key: "overview", label: "案件概况" },
    { key: "team", label: "经办人" },
    { key: "flow", label: "流程" },
    { key: "files", label: "附件" },
    { key: "ledger", label: "签样台账" },
    { key: "history", label: "办理历史" },
  ];
  const KINDS = { sample: { label: "签样", years: 1 }, test: { label: "测试", years: 2 } };
  const REMIND_DAYS = 45;

  /* ======================= 小工具 ======================= */
  const CN = ["零", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"];
  const cnCount = n => (n >= 0 && n <= 10 ? CN[n] : String(n));
  /** 中文后面接英文或数字时补一个空格：「上传 Spec 规格资料」 */
  const cat = (a, b) => String(a) + (/^[A-Za-z0-9]/.test(String(b)) ? " " : "") + String(b);
  const clip = (text, max = 18) => {
    const s = String(text == null ? "" : text).trim();
    return s.length > max ? s.slice(0, max) + "…" : s;
  };
  const me = () => (SP.boot.actor && (SP.boot.actor.display_name || SP.boot.actor.username)) || SP.person(SP.userId);
  const isMe = uid => uid != null && String(uid) === SP.userId;
  const versionText = c => (SP.versionOf(c) >= 2 ? "四岗流程" : "旧版流程");
  const addDays = (iso, days) => {
    const t = Date.parse(String(iso || "").slice(0, 10) + "T00:00:00Z");
    return Number.isNaN(t) ? "" : new Date(t + days * 86400000).toISOString().slice(0, 10);
  };
  const leftText = days => (days < 0 ? `已过期 ${-days} 天` : days === 0 ? "今天到期" : `还有 ${days} 天`);
  const daysLeft = iso => SP.daysBetween(SP.today(), String(iso).slice(0, 10));

  /** 我在本单的岗位徽标：「业务部门 · 名字」，管理员「管理员 · 名字」，多岗位用顿号 */
  const roleRank = role => { const i = SP.roleOrder().indexOf(role); return i < 0 ? 99 : i; };
  function myBadge(c) {
    const roles = SP.rolesOf(c).sort((a, b) => roleRank(a) - roleRank(b));
    if (roles.length) return roles.map(SP.roleName).join("、") + " · " + me();
    return (SP.isAdmin ? "管理员 · " : "") + me();
  }
  function personNode(uid) {
    const name = SP.person(uid);
    return isMe(uid) ? h("span", { class: "cs-me" }, name, h("small", {}, "（我）")) : name;
  }
  /** 步骤经办人：共用的 QC 步骤写「QC 共用」（不挂在某个人身上），其余写本单经办人 */
  const holderNode = (c, role) => (SP.isSharedRole(role) ? SP.holderName(c, role) : personNode(SP.holder(c, role)));
  function readField(label, value, { wide = false, cls } = {}) {
    return h("div", { class: ["field", wide && "wide", cls] },
      h("span", { class: "flabel" }, label),
      h("div", { class: "box read" }, value == null || value === "" ? "—" : value));
  }
  const page = (...kids) => h("div", { class: "cs-page" }, kids);

  /** 与核心 safeFrom 同一规则：只接受本站、本模块内的地址，只返回 pathname + search。
   *  核心只校验最外层 from；案件地址里再嵌一层的 from 不经核心处理，拆出来用之前必须再过这一道。 */
  function safePath(value) {
    if (!value) return "";
    try {
      const u = new URL(String(value), location.origin);
      if (u.origin !== location.origin) return "";
      if (u.pathname !== SP.base && !u.pathname.startsWith(SP.base + "/")) return "";
      return u.pathname + u.search;
    } catch (_) { return ""; }
  }
  /** 来源入口：from 是列表页（台账 / 待办 / 到期提醒 / 签样库）时回到原入口，带着筛选和页码；
   *  from 是案件页时取它自己的来源入口。每一层都重新校验，href 只会是本模块内的相对地址。 */
  function entryOf(fromValue, depth = 0) {
    const home = { label: "案件台账", href: SP.url.home(), view: "cases" };
    const from = safePath(fromValue);
    if (!from) return home;
    const u = new URL(from, location.origin);
    const isList = u.pathname === SP.base || u.pathname === SP.base + "/";
    if (!isList) return depth < 3 ? entryOf(u.searchParams.get("from"), depth + 1) : home;
    const view = u.searchParams.get("view") || "cases";
    if (view === "todo") return { label: "我的待办", href: from, view };
    if (view === "reminders") return { label: "到期提醒", href: from, view };
    if (view === "cases") return { label: "案件台账", href: from, view };
    if (view === "stock") {
      // 从签样库点进案件（所有人都能看签样库）：面包屑、返回入口和左侧高亮都是「签样库」。
      // 签样库的登记表单地址带 case / act，不算列表：回到它自己来源的签样库列表，没有时回到签样库首页。
      if (!u.searchParams.get("act")) return { label: "签样库", href: from, view };
      const list = depth < 3 ? entryOf(u.searchParams.get("from"), depth + 1) : null;
      return list && list.view === "stock" ? list : { label: "签样库", href: SP.url.home({ view: "stock" }), view };
    }
    return home;
  }

  /* ---------- 步骤名：四岗单用草图叫法，与表单、流程抽屉一致 ---------- */
  /** 旧单：流程 V1，或仍带对方 QA 岗位（五岗数据）。旧单的步骤名沿用接口返回的叫法。 */
  const legacyCase = c => SP.versionOf(c) < 2 || Object.prototype.hasOwnProperty.call((c && c.roles) || {}, "customer_qa");
  const knownTitle = key => { const t = SP.stepTitle(key); return t && t !== key ? t : ""; };
  /** 步骤的基本名称（经办人页「负责环节」用）：四岗单取草图标题，旧单或不认识的步骤取接口名称 */
  const baseStepName = (c, t) => (legacyCase(c) ? t.label || t.key : knownTitle(t.key) || t.label || t.key);
  /** 步骤的当前名称：待办理的步骤带重寄、补样、重新采购、复核等变体（同 SP.actionTitle） */
  function stepName(c, t) {
    if (!legacyCase(c) && t.status === "ready") return SP.actionTitle(c, { key: t.key, label: t.label });
    return baseStepName(c, t);
  }
  /** 判定登记为退回时，办理历史里的叫法（草图 20、28、38）；V3 的客户签样判定在「客户判定、寄回并收件」里登记 */
  const RETURN_TITLES = { judge: "登记 QA 样退回", test_decision: "登记测试样不合格", sign_decision: "登记签样退回", client_result: "登记签样退回" };
  /** 办理历史每条办理记录的名称，与 c.history 一一对应（按时间顺序算出退回、重寄、补样、重新采购、复核）。
   *  第二轮走查前登记的旧记录（两批采购签样、填回执的 DSS 归档）沿用当时的叫法。 */
  function historyTitles(c) {
    const list = (c && c.history) || [];
    if (legacyCase(c)) return list.map(e => e.label || "办理记录");
    const seen = new Set();
    return list.map(e => {
      const action = e.action || e.step || "";
      const d = e.data || {};
      const twoBatches = action === "buy_signed" && batchesOf(d).length > 1;
      const oldDss = action === "archive" && !isDssCheck(d) && d.dss_receipt != null;
      let title = "";
      if (RETURN_TITLES[action] && d.decision === "return") title = RETURN_TITLES[action];
      else if (action === "qa_sample" && seen.has("judge")) title = "重新寄送 QA 样";
      else if (action === "buy_test" && seen.has("test_decision")) title = "重新交付测试样";
      else if (action === "buy_signed" && (seen.has("sign_decision") || seen.has("client_result") || Number(d.signed_round) > 1)) {
        title = twoBatches ? "重新采购两批签样" : "重新采购签样";
      } else if (action === "our_test_qty" && seen.has("business_test_qty")) title = "复核调整后的数量";
      else if (twoBatches || oldDss) title = e.label || "";
      if (RETURN_TITLES[action] && d.decision === "return") seen.add(action);
      if (action === "business_test_qty") seen.add(action);
      return title || knownTitle(action) || e.label || "办理记录";
    });
  }

  /* ---------- 焦点：重绘后把焦点还给同一个入口 ---------- */
  function activeFocusKey() {
    const a = doc.activeElement;
    if (!a || a === doc.body || !a.closest || !a.closest("#sp-main")) return "";
    if (a.dataset && a.dataset.csFocus) return a.dataset.csFocus;
    const tab = a.closest(".detailnav a[data-tab]");
    return tab ? "tab:" + tab.dataset.tab : "";
  }
  function restoreFocus(key) {
    const want = pendingFocus || key;
    pendingFocus = "";
    if (!want) return;
    const main = doc.getElementById("sp-main");
    if (want === "main") { main.focus({ preventScroll: true }); return; }
    const el = want.startsWith("tab:")
      ? [...main.querySelectorAll(".detailnav a[data-tab]")].find(n => n.dataset.tab === want.slice(4))
      : [...main.querySelectorAll("[data-cs-focus]")].find(n => n.dataset.csFocus === want);
    if (el) el.focus({ preventScroll: !want.startsWith("tab:") });
  }

  /** 同一案件页内换页签或视图（不刷新）。普通点击走 setParams，带修饰键时按普通链接打开新页。
   *  去到期提醒详情（changes.view）时用 tab 记下出发的页签（changes.origin），详情页的「返回」回到这个页签。 */
  function inPageLink(label, changes, r, { cls = "linkbtn", icon, iconAfter, focus } = {}) {
    const tab = changes.view ? changes.origin || "" : changes.tab && changes.tab !== "overview" ? changes.tab : "";
    const params = { tab, view: changes.view || "", kind: changes.kind || "", from: r.from };
    const href = SP.url.case(r.caseId, params);
    return h("a", { class: cls, href, onclick: ev => {
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
      ev.preventDefault();
      pendingFocus = focus || (params.view ? "main" : "tab:" + (changes.tab || "overview"));
      window.scrollTo(0, 0);
      SP.setParams({ tab: params.tab, view: params.view, kind: params.kind, act: "", drawer: "" });
    } }, icon ? SP.icon(icon, "sm") : null, label, iconAfter ? SP.icon(iconAfter, "sm") : null);
  }

  /** 右上角「查看完整流程」：flow 模块未就绪时退回到本页「流程」页签（drawer=flow 自动打开由 flow 模块负责） */
  function flowButton(c, r) {
    let node = null;
    if (SP.flow && typeof SP.flow.button === "function") {
      try { node = SP.flow.button(c); } catch (_) { node = null; }
    }
    if (!node) node = inPageLink("查看完整流程", { tab: "flow" }, r, { cls: "ghost", icon: "flow" });
    node.dataset.csFocus = "flow";
    return node;
  }

  /* ---------- 读取案件 ---------- */
  async function loadCase(r, isCurrent) {
    const slow = setTimeout(() => { if (isCurrent()) SP.showLoading("正在读取打样单…"); }, 150);
    try {
      let detail = await SP.data.case(r.caseId);
      if (detail && detail.stale) detail = await SP.data.case(r.caseId, { force: true });
      return isCurrent() ? detail : null;
    } catch (err) {
      if (isCurrent()) mountError(err, r);
      return null;
    } finally {
      clearTimeout(slow);
    }
  }
  function mountError(err, r) {
    const entry = entryOf(r.from);
    const missing = err && (err.status === 404 || err.status === 403);
    SP.setNav(entry.view);
    SP.crumb(entry, missing ? "找不到打样单" : "暂时无法显示");
    SP.setTitle(missing ? "找不到打样单" : "案件详情");
    const retry = () => { SP.data.invalidate(r.caseId); SP.render(); };
    SP.mount(
      SP.pageHead({
        eyebrow: "案件查阅",
        title: missing ? "找不到这张打样单" : "暂时无法显示这张打样单",
        subtitle: missing ? "它可能已被删除，或者你不是本单的经办人。被指定为经办人后，案件会出现在台账里。" : "请检查网络后重试。",
      }),
      SP.fail(err, missing ? null : retry),
      h("div", { class: "cs-failactions" }, SP.button("回到" + entry.label, { variant: "ghost", icon: "arrowLeft", href: entry.href })));
  }

  /* ======================= 状态文字 ======================= */
  const ACTIVE_LABEL = { qc: "可借还", reminder: "提醒中", sign_receive: "待寄出" };
  const redoSet = c => new Set(SP.openReturns(c).filter(x => x.pending).map(x => x.redo));
  function taskState(t, redo) {
    if (t.status === "done") return { text: "已完成", tone: "green" };
    if (t.status === "ready") return redo.has(t.key) ? { text: "退回重办", tone: "amber" } : { text: "待办理", tone: "" };
    if (t.status === "active") return { text: ACTIVE_LABEL[t.key] || "办理中", tone: "" };
    return { text: "待前序完成", tone: "gray" };
  }
  function phaseState(c, ph) {
    if (ph.status === "done") return { text: "已完成", tone: "green" };
    if (ph.status === "current") {
      if (ph.returned) return { text: "退回重办", tone: "amber" };
      if (ph.no === 7 && c.status === "archived") return { text: "可借还", tone: "" };
      return { text: "进行中", tone: "blue" };
    }
    return { text: "待前序完成", tone: "gray" };
  }
  /** 各阶段的内容（流程页签的阶段行）：按现行流程（V3）写；旧版流程（V1）的第 3–6 阶段另有一组 */
  const PHASE_DESC = {
    1: "登记通知及设计稿", 2: "买手确认样、Spec、Checklist", 3: "寄出 QA 样与客户判定",
    4: "QA 提报数量、采购交付、送检及判定", 5: "采购签样、寄出、DSS 归档核对与客户判定", 6: "登记有效期、业务收件入库", 7: "签样库借还、到期前提醒",
  };
  const PHASE_DESC_V1 = { ...PHASE_DESC, 3: "制作寄出、收件与客户反馈", 4: "数量确认、交付、送检及判定", 5: "签样、报告与 DSS 归档", 6: "登记有效期、签样入库" };
  const PHASE_NEXT = {
    1: "登记打样通知后，买手确认样、Spec、Checklist 三项可以同时办理。",
    2: "资料齐备后，由我方 QA 制作并寄送 QA 样。",
    3: "客户判定通过后，由我方 QA 提报测试样数量、直接交采购；退回时由我方 QA 修改后重新寄送。",
    4: "测试合格后，由我方 QA 接收报告并确定签样数量；不合格时由采购重新交付测试样。",
    5: "签样寄出后，客户判定、寄回并收件与 DSS 归档核对可以同时办理；客户退回时由采购重新采购签样，新一轮须重新核对三份文件。",
    6: "业务部门将签样收件入库、且本轮 DSS 归档核对完成后，案件归档。",
    7: "归档后 QC 在签样库登记领用和归还；到期前 45 天提醒本案我方 QA。",
  };
  /** 现行流程（V3）只剩一个待办环节时的现状说明；旧版流程（V1）写「当前环节：…」 */
  const STEP_LINE = {
    notice: "打样单已建立，等待业务部门登记打样通知。",
    qa_sample: "资料已齐备，等待我方 QA 制作并寄送 QA 样。",
    judge: "QA 样已寄出，等待我方 QA 登记客户对 QA 样的判定。",
    our_test_qty: "QA 样已通过，等待我方 QA 提报测试样数量。",
    buy_test: "我方 QA 已提报测试样数量，等待采购交付测试样。",
    lab: "测试样已交给业务部门，等待对接实验室测试。",
    test_decision: "实验室测试已完成，等待按 Checklist 判定。",
    report: "测试样已判定合格，等待我方 QA 接收实验室测试报告。",
    our_sign_qty: "实验室报告已接收，等待我方 QA 确定签样数量。",
    buy_signed: "签样数量已确定，等待采购签样（一次采购到位）。",
    sign_receive: "签样已采购，等待我方 QA 接收签样。",
    archive: "签样已收到，等待我方 QA 完成 DSS 归档核对。",
    client_result: "签样已寄出，等待我方 QA 登记客户判定、寄回并收件。",
    validity: "客户判定通过、回签样已收到，等待我方 QA 登记签样及测试有效期。",
    stock: "有效期已登记，等待业务部门将签样收件入库。",
  };
  /** 页头副标题：一句话说明现状（按当前环节生成） */
  function statusLine(c) {
    if (c.status === "archived") {
      const s = SP.stock(c);
      return s.done ? `本单已归档，签样在库可领 ${s.available} 件，QC 仍可在签样库登记领用和归还。` : "本单已归档。";
    }
    const ret = SP.openReturns(c).find(x => x.pending);
    if (ret) {
      if (ret.step === "judge") return "客户退回了 QA 样，等待我方 QA 修改后重新寄送。";
      if (ret.step === "test_decision") return "测试样判定不合格，等待采购重新交付测试样。";
      return `客户退回了第 ${ret.round || 1} 轮签样，等待采购重新采购签样。`;
    }
    const open = SP.openTasks(c).filter(t => t.key !== "reminder" && t.key !== "qc");
    if (!open.length) return "当前没有进行中的环节。";
    const keys = open.map(t => t.key);
    const names = open.map(t => stepName(c, t)).join("、");
    if (legacyCase(c)) return open.length === 1 ? `当前环节：${names}。` : `接下来${cnCount(open.length)}项可以同时办理：${names}。`;
    const prep = keys.filter(k => k === "buyer" || k === "spec" || k === "checklist");
    if (prep.length && prep.length === keys.length) {
      return prep.length === 3 ? "设计稿和打样要求已登记，接下来三项可以同时办理。"
        : `设计稿和打样要求已登记，资料准备还剩${cnCount(prep.length)}项：${names}。`;
    }
    // 签样收到了、还没寄给对方 QA（接收时选了「未寄出」）：等我方 QA 登记寄出
    const received = c.tasks.sign_receive && c.tasks.sign_receive.status === "active";
    if (received && keys.includes("archive")) return "签样已收到、尚未寄给客户：可以登记寄出签样，DSS 归档核对也可以同时办理。";
    if (received && keys.length === 1) return "签样已收到、尚未寄给客户，等待我方 QA 寄出签样。";
    if (keys.includes("archive") && keys.length > 1) {
      const other = open.find(t => t.key !== "archive");
      return (STEP_LINE[other.key] || `当前环节：${stepName(c, other)}。`).replace(/。$/, "") + "；DSS 归档核对可以同时办理。";
    }
    if (keys.length === 1 && keys[0] === "archive" && SP.stock(c).done) return "签样已入库，等待我方 QA 完成本轮 DSS 归档核对，核对后本单归档。";
    if (keys.length === 1) return STEP_LINE[keys[0]] || `当前环节：${names}。`;
    return `接下来${cnCount(keys.length)}项可以同时办理：${names}。`;
  }
  function nextLine(c) {
    if (SP.versionOf(c) < 2) return "旧版流程按本单当时的岗位和步骤办理，已完成的步骤保留办理记录。";
    if (c.status === "archived") return PHASE_NEXT[7];
    return PHASE_NEXT[SP.currentPhase(c)] || "";
  }

  /* ======================= 字段明细 ======================= */
  const labels = () => SP.boot.field_labels || {};
  // 只读明细里去掉「（退回时必填）」「（选填，…）」这类填写提示
  const readLabel = key => String(labels()[key] || key).replace(/（[^）]*填[^）]*）$/, "");
  const COUNT_KEYS = new Set(["quantity", "qty1", "qty2"]);
  // 选填后留空也要写出来的字段：打样通知的「要求完成日期」空着时显示「未设定」
  const EMPTY_SHOWN = new Set(["due"]);
  const shown = (k, v) => !!labels()[k] && ((v != null && v !== "") || EMPTY_SHOWN.has(k));
  /** 字段名：接口给了就用接口的（去掉填写提示），否则用 fallback */
  const labelOr = (key, fallback) => (labels()[key] ? readLabel(key) : fallback);

  /* ---------- 第二轮走查（V3）的字段类型，以及迁移来的旧单数据 ---------- */
  /** 买手确认样：现行只登记一段「信息核对」；旧单的款式、颜色、规格及辅料三段按顺序拼成一段 */
  const BUYER_PARTS = [["style_check", "款式"], ["color_check", "颜色"], ["spec_check", "规格及辅料"]];
  const BUYER_KEYS = new Set(["info_check", ...BUYER_PARTS.map(([k]) => k)]);
  function infoCheckText(d) {
    if (!d) return "";
    if (d.info_check != null && String(d.info_check).trim()) return String(d.info_check).trim();
    return BUYER_PARTS.filter(([k]) => d[k] != null && String(d[k]).trim()).map(([k, name]) => `${name}：${String(d[k]).trim()}`).join("；");
  }
  /** 一轮签样的批次 [{batch, quantity}]：现行一次采购一组批号和件数；分两批采购的旧数据逐条列出，不合并 */
  const OLD_BATCH_KEYS = ["batch1", "qty1", "batch2", "qty2"];
  const filled = v => v != null && v !== "";
  function batchesOf(d) {
    if (!d) return [];
    if (filled(d.batch1) || filled(d.batch2)) {
      return [[d.batch1, d.qty1], [d.batch2, d.qty2]].filter(([b, q]) => filled(b) || filled(q)).map(([batch, quantity]) => ({ batch, quantity }));
    }
    return filled(d.batch) ? [{ batch: d.batch, quantity: d.quantity }] : [];
  }
  const countText = q => (filled(q) ? `${q} 件` : "—");
  /** 「A01 · 5 件」 */
  const batchText = b => `${filled(b.batch) ? b.batch : "—"} · ${countText(b.quantity)}`;
  /** 单选（choice）字段的选项文字：先取本页可办表单里的 options，再用已知的两项（签样收件、寄给对方 QA） */
  const CHOICES = {
    received: ["签样收件", { yes: "已收到", no: "未收到" }],
    shipped: ["寄给对方 QA", { yes: "已寄出", no: "未寄出" }],
  };
  function choiceText(c, key, value) {
    if (typeof value !== "string") return "";
    for (const a of (c && c.available_actions) || []) {
      const f = (a.fields || []).find(x => x.key === key && x.type === "choice");
      const o = f && (f.options || []).find(x => x.value === value);
      if (o) return String(o.label);
    }
    const known = CHOICES[key];
    return (known && known[1][value]) || "";
  }
  const choiceHead = key => labelOr(key, CHOICES[key] ? CHOICES[key][0] : key);
  /** 勾选确认（check，值为 true）拆成「项目：状态」：「打样设计稿已核对」→ 打样设计稿 / 已核对，「已提交」→ 提交状态 / 已提交 */
  const CHECK_HEADS = { submitted: "提交状态" };
  function checkParts(key) {
    const label = labelOr(key, key === "submitted" ? "已提交" : "已确认");
    const m = /^(.*?)\s*(已[\u3400-\u9fff]+)$/.exec(label);
    return m ? [CHECK_HEADS[key] || m[1] || "状态确认", m[2]] : [label, "已确认"];
  }
  /** DSS 归档核对的三份文件：现行勾「已核对」，服务端记下版本（versions）；旧单登记的是回执（dss_receipt） */
  const DSS_FILES = ["artwork", "checklist", "report"];
  const DSS_SHORT = { artwork: "设计稿", checklist: "Checklist", report: "报告" };
  const DSS_KEYS = new Set([...DSS_FILES, ...DSS_FILES.map(k => k + "_checked"), "versions"]);
  const isDssCheck = d => !!d && (d.versions != null || DSS_FILES.some(k => typeof d[k + "_checked"] === "boolean"));
  function dssVersion(c, d, kind) {
    const v = d.versions && d.versions[kind];
    if (v) return String(v);
    const f = SP.attachment(c, d[kind]);
    return f ? SP.fileVersion(c, f) : "";
  }
  /** 「打样设计稿 V2、Checklist 检查清单 V1、实验室测试报告 V1」；short 时写「设计稿 V2、Checklist V1、报告 V1」 */
  function versionsText(c, d, short) {
    return DSS_FILES.map(k => {
      const v = dssVersion(c, d, k);
      return v ? cat(short ? DSS_SHORT[k] : SP.fileLabel(k), v) : "";
    }).filter(Boolean).join("、");
  }
  const allChecked = d => DSS_FILES.every(k => d[k + "_checked"] === true);

  /** 明细要显示的项 [[名称, 值]]：轮次排第一行，其余按登记顺序；旧单数据和新的字段类型整理成可读的样子 */
  function factList(c, data) {
    const d = data || {};
    const out = [];
    const used = new Set(["signed_round"]);
    if (filled(d.signed_round)) out.push([labelOr("signed_round", "签样轮次"), `第 ${d.signed_round} 轮`]);
    const twoBatches = batchesOf(d).length > 1 || filled(d.batch1);
    const dss = isDssCheck(d);
    for (const [k, v] of Object.entries(d)) {
      if (used.has(k)) continue;
      if (BUYER_KEYS.has(k)) {
        // 信息核对：旧单三段拼成一段，放在第一段原来的位置
        BUYER_KEYS.forEach(x => used.add(x));
        const text = infoCheckText(d);
        if (text) out.push([labelOr("info_check", "信息核对"), h("span", { class: "cs-para" }, text)]);
        continue;
      }
      if (OLD_BATCH_KEYS.includes(k)) {
        OLD_BATCH_KEYS.forEach(x => used.add(x));
        batchesOf(d).forEach((b, i) => out.push([["第一批", "第二批"][i] || `第 ${i + 1} 批`, batchText(b)]));
        continue;
      }
      if (dss && DSS_KEYS.has(k)) {
        // DSS 归档核对：每份文件一行——文件、核对的版本、是否已核对
        DSS_KEYS.forEach(x => used.add(x));
        for (const kind of DSS_FILES) {
          const file = SP.attachment(c, d[kind]);
          const ver = dssVersion(c, d, kind);
          const state = d[kind + "_checked"];
          if (!file && !ver && state == null) continue;
          out.push([labelOr(kind, SP.fileLabel(kind)), h("span", { class: "cs-dssfile" },
            file ? fileLink(c, file) : null,
            ver ? h("span", { class: "cs-ver", title: "核对的版本 " + ver }, ver) : null,
            state === true ? SP.badge("已核对", "green") : SP.badge("未核对", "gray"))]);
        }
        continue;
      }
      if (typeof v === "boolean") {
        // 勾选确认：「已提交」「已核对」
        if (!labels()[k] && !CHECK_HEADS[k]) continue;
        const [head, state] = checkParts(k);
        out.push([head, v ? SP.badge(state, "green") : SP.badge(state.replace(/^已/, "未"), "gray")]);
        continue;
      }
      const choice = choiceText(c, k, v);
      if (choice) {
        // 单选：显示选项文字，例如「签样收件：已收到」
        out.push([choiceHead(k), choice]);
        continue;
      }
      if (!shown(k, v)) continue;
      out.push([twoBatches && k === "quantity" ? "合计" : readLabel(k), factValue(c, k, v)]);
    }
    return out;
  }
  const hasFacts = (c, data) => factList(c, data).length > 0;
  function fileLink(c, f) {
    const ext = SP.fileExt(f.name);
    return h("a", { class: "cs-filelink", href: SP.url.file(c.id, f.id), title: "下载 " + f.name },
      h("span", { class: ["format", ext] }, ext.slice(0, 4)), h("span", { class: "cs-fname" }, f.name));
  }
  /** 领用、归还时间：新记录有精确到分钟的 borrowed_at / returned_at，旧记录只有日期 */
  const loanTime = (at, on) => (at ? SP.fmtDateTime(at) : SP.fmtDate(on));
  const findLoan = (c, id) => ((c && c.loans) || []).find(l => String(l.id) === String(id)) || null;
  function factValue(c, key, value) {
    // 打样通知可以一次登记多份资料（设计稿、Spec、参考图等）：每份一个文件链接
    if (Array.isArray(value)) {
      const files = value.map(id => SP.attachment(c, id)).filter(Boolean);
      if (!files.length) return SP.valueText(c, key, value);
      return h("span", { class: "cs-files" }, files.map(f => fileLink(c, f)));
    }
    const file = typeof value === "string" ? SP.attachment(c, value) : null;
    if (file) return fileLink(c, file);
    if (key === "loan_id") {
      const loan = findLoan(c, value);
      if (loan) return `${loan.borrower} · ${loan.quantity} 件 · ${loan.purpose || "—"} · ${loanTime(loan.borrowed_at, loan.borrowed_on)}`;
    }
    if (key === "signed_round") return `第 ${value} 轮`;
    if (COUNT_KEYS.has(key)) return `${value} 件`;
    if (key === "decision") return SP.badge(SP.decisionLabel(value), value === "return" ? "amber" : "green");
    return SP.valueText(c, key, value);
  }
  function facts(c, data) {
    const list = factList(c, data);
    if (!list.length) return null;
    return h("dl", { class: "cs-dl" }, list.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
  }
  const TEXT_KEYS = ["receipt", "shipment", "handover", "test_record", "signature", "procurement", "result", "purpose", "contact", "issuer", "instructions", "feedback"];
  /** 办理摘要：最多三项（文字 + 附件徽标） */
  function summarize(c, data) {
    const d = data || {};
    const text = [];
    const files = [];
    const push = v => { if (v != null && v !== "" && !text.includes(v)) text.push(v); };
    if (d.signed_round) push(`第 ${d.signed_round} 轮`);
    if (d.decision) push(SP.decisionLabel(d.decision) + (d.decision === "return" && d.feedback ? "：" + clip(d.feedback, 14) : ""));
    const info = infoCheckText(d);
    if (info) push(clip(info, 22));
    if (d.qa_version) push(d.qa_version);
    // 批号 · 件数：QA 样的批次、签样的批号；旧单分两批的签样逐批列出
    const batches = batchesOf(d);
    if (batches.length) push(batches.map(batchText).join("、"));
    else if (d.quantity != null && d.quantity !== "") push(`${d.quantity} 件`);
    // 单选写选项文字（签样收件：已收到），勾选写状态（已提交、三份文件已核对）
    for (const k of Object.keys(CHOICES)) {
      const t = choiceText(c, k, d[k]);
      if (t) push(`${choiceHead(k)}：${t}`);
    }
    if (d.submitted === true) push(checkParts("submitted")[1]);
    if (isDssCheck(d)) {
      if (allChecked(d)) push("三份文件已核对");
      push(versionsText(c, d, true));
    }
    if (d.borrower) push(d.borrower);
    if (d.loan_id && !d.borrower) {
      const loan = (c.loans || []).find(l => String(l.id) === String(d.loan_id));
      if (loan) push(`归还 ${loan.borrower} ${loan.quantity} 件`);
    }
    if (d.lab) push(d.lab);
    if (d.test_date) push("测试日 " + d.test_date);
    if (d.sample || d.test) push([d.sample && "签样到期 " + d.sample, d.test && "测试到期 " + d.test].filter(Boolean).join("、"));
    if (d.stock_location) push(d.stock_location);
    if (d.dss_receipt) push("回执 " + d.dss_receipt);
    if (d.received_on) push("收件 " + d.received_on);
    if (d.tracking_no) push("单号 " + d.tracking_no);
    if (d.return_tracking) push("寄回单号 " + d.return_tracking);
    if (d.due) push("要求 " + d.due + " 完成");
    else if (Object.prototype.hasOwnProperty.call(d, "due")) push("完成日期未设定"); // 要求完成日期是选填
    // 附件按类别计数：打样通知的设计稿资料是 id 数组，可能有多份
    const count = new Map();
    for (const v of Object.values(d)) {
      for (const id of Array.isArray(v) ? v : [v]) {
        const f = typeof id === "string" ? SP.attachment(c, id) : null;
        if (!f) continue;
        if (!files.includes(f.kind)) files.push(f.kind);
        count.set(f.kind, (count.get(f.kind) || 0) + 1);
      }
    }
    if (text.length + files.length < 2) for (const k of TEXT_KEYS) if (d[k]) { push(clip(d[k], 20)); break; }
    const keepText = text.slice(0, 3);
    const keepFiles = files.slice(0, Math.max(0, 3 - keepText.length));
    const fileBadge = k => (count.get(k) > 1 ? `已附 ${count.get(k)} 份${SP.fileLabel(k)}` : cat("已附", SP.fileLabel(k)));
    return h("span", { class: "cs-sum" }, keepText.join(" · "), keepFiles.map(k => SP.badge(fileBadge(k), "")));
  }
  /** QC 在签样库登记的领用 / 归还：领用人、数量、用途，或归还了谁的几件和归还说明 */
  function loanSummary(c, action, data) {
    const d = data || {};
    const loan = findLoan(c, d.loan_id) || {};
    const who = d.borrower || loan.borrower || "";
    const qty = d.quantity != null && d.quantity !== "" ? d.quantity : loan.quantity;
    const back = action === "return";
    // 名字和动词之间按需补空格（QC1 领用、张三领用）：动词写在模板里，SP.says 才能判断交界
    const verb = !who ? (back ? "归还" : "领用") : back ? SP.says`${who}归还` : SP.says`${who}领用`;
    const head = verb + (qty != null && qty !== "" ? ` ${qty} 件` : "");
    const note = back ? d.result || loan.result : d.purpose || loan.purpose;
    return h("span", { class: "cs-sum" }, [head, note ? clip(note, 24) : ""].filter(Boolean).join(" · "));
  }

  /* ---------- 可展开的行：按钮 + 明细行 ---------- */
  let seq = 0;
  function expandable(label, detailNode, colspan) {
    const id = "cs-x" + (++seq);
    const btn = h("button", { type: "button", class: "cs-toggle", "aria-expanded": "false", "aria-controls": id }, SP.icon("chevronRight", "sm"), h("span", {}, label));
    const row = h("tr", { class: "cs-detailrow", id, hidden: true }, h("td", { colspan: String(colspan) }, detailNode));
    btn.addEventListener("click", () => setExpanded(btn, btn.getAttribute("aria-expanded") !== "true"));
    return { btn, row };
  }
  function setExpanded(btn, open) {
    btn.setAttribute("aria-expanded", String(open));
    const target = doc.getElementById(btn.getAttribute("aria-controls"));
    if (!target) return;
    if (target.tagName === "TBODY") target.classList.toggle("cs-collapsed", !open); // 阶段分组：只留阶段行
    else target.hidden = !open;
  }
  /** 「展开全部」切换按钮：作用于同一面板里的展开按钮 */
  function expandAllButton(focusKey) {
    const btn = SP.button("展开全部办理内容", { variant: "ghost", icon: "expand" });
    btn.dataset.csFocus = focusKey;
    btn.setAttribute("aria-pressed", "false");
    // SP.button 把文字放在 span.btxt 里
    const label = btn.querySelector(".btxt");
    btn.addEventListener("click", () => {
      const open = btn.getAttribute("aria-pressed") !== "true";
      const scope = btn.closest(".panel") || doc;
      scope.querySelectorAll(".cs-toggle").forEach(b => setExpanded(b, open));
      btn.setAttribute("aria-pressed", String(open));
      if (label) label.textContent = open ? "收起全部" : "展开全部办理内容";
    });
    return btn;
  }
  /** 窄屏（≤760px）把表格排成上下几行的列表：名称（.cs-c-main）和状态（.cs-c-state）在第一行，
   *  其余单元格按表头写上列名排在下面，状态、数量、经办人不用横向滑动就能看到。
   *  用于 SP.table 的结果（空状态时原样返回）；tableShell 拼的表格在拼的时候直接写好类名和列名。 */
  function cards(node, cls) {
    if (!node || !node.classList || !node.classList.contains("twrap")) return node;
    node.classList.add("cs-cards");
    if (cls) node.classList.add(cls);
    const labels = [...node.querySelectorAll("thead th")].map(th => th.textContent.trim());
    for (const tr of node.querySelectorAll("tbody tr")) {
      [...tr.cells].forEach((td, i) => {
        if (labels[i] && !td.classList.contains("cs-c-main") && !td.classList.contains("cs-c-state")) td.dataset.label = labels[i];
      });
    }
    return node;
  }
  function tableShell(cols, tbodies, { caption, cls } = {}) {
    return h("div", { class: ["twrap", "cs-table", "cs-cards", cls] }, h("table", {},
      caption ? h("caption", { class: "visually-hidden" }, caption) : null,
      h("thead", {}, h("tr", {}, cols.map(t => h("th", { scope: "col" }, t)))),
      tbodies));
  }

  /* ======================= 办理按钮与删除 ======================= */
  const VERB = /^(登记|提供|编制|制作|接收|判定|确定|确认|采购|分两批|核对|签字|寄出|寄送|更新|重新|提出|复核|对接|按|与|领用|归还|上传|归档)/;
  /** 标题不以动词开头的环节，按钮上的说法（「客户判定、寄回并收件」由我方 QA 登记） */
  const BUTTON_TEXT = { client_result: "登记客户判定、寄回并收件" };
  function actionLabel(c, a) {
    const title = SP.actionTitle(c, a);
    const label = a.label || title;
    if (BUTTON_TEXT[a.key] && title === SP.stepTitle(a.key)) return BUTTON_TEXT[a.key];
    // 标题本身以动词开头（四岗单的草图标题都是）就直接用，和「当前环节」、表单标题同一个叫法
    if (a.key.startsWith("revise_") || title !== SP.stepTitle(a.key) || VERB.test(title) || VERB.test(label)) return title;
    return cat("办理", label);
  }
  /** 按流程顺序排列可办动作；更新资料版本这类补充动作排在后面 */
  function sortActions(c, actions) {
    const order = (SP.boot.step_orders || {})[SP.versionOf(c)] || [];
    const rank = a => (a.key.startsWith("revise_") ? 1000 : 0) + (order.indexOf(a.step || SP.stepOfAction(a.key)) + 1 || 500);
    return actions.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map(x => x.a);
  }
  /** 当前地址（去掉 drawer，返回时不会自动弹出抽屉），作为去表单的 from */
  function hereForForm() {
    const u = new URL(location.href);
    u.searchParams.delete("drawer");
    return u.pathname + u.search;
  }
  /** 我能办的动作：第一个主按钮放在最右，其余次按钮 */
  function actionButtons(c, actions) {
    const from = hereForForm();
    const btns = sortActions(c, actions).map((a, i) => {
      const node = SP.button(actionLabel(c, a), { variant: i === 0 ? "primary" : "ghost", href: SP.url.case(c.id, { act: a.key, from }), iconAfter: i === 0 ? "arrowRight" : null });
      node.dataset.csFocus = "act:" + a.key;
      return node;
    });
    return btns.length ? [...btns.slice(1), btns[0]] : [];
  }
  function deleteButton(c, r) {
    const btn = SP.button("删除打样单", { variant: "danger-soft", icon: "trash", class: "spacer" });
    btn.dataset.csFocus = "delete";
    btn.addEventListener("click", () => confirmDelete(c, r, btn));
    return btn;
  }
  function inlineError(anchor, message) {
    const body = anchor.closest(".panelbody");
    if (!body) { SP.toast(message, "err"); return; }
    let box = body.querySelector(".cs-inlineerror");
    if (!box) {
      box = h("div", { class: "formerror cs-inlineerror", role: "alert" });
      const actions = anchor.closest(".actions");
      body.insertBefore(box, actions && actions.parentNode === body ? actions : null);
    }
    box.replaceChildren(SP.icon("alert", "sm"), h("span", {}, message));
  }
  /** 版本冲突（409）后读取最新内容（放进缓存，随后的重绘直接用）；读不到时返回 null，重绘会显示失败和重试 */
  async function latestCase(c) {
    SP.data.invalidate(c.id);
    try { return (await SP.data.case(c.id, { force: true })).case; } catch (_) { return null; }
  }
  /** 软删除：从列表移走，办理历史和附件都保留，可以在案件台账「已删除」里恢复 */
  async function confirmDelete(c, r, btn) {
    const info = h("div", { class: "cs-delinfo" },
      readField("打样案件", c.title),
      readField("款号", c.style || "未填写"));
    const ok = await SP.confirm({
      title: "删除这张打样单？",
      body: "删除后这张单会从列表移走，办理历史和附件都保留，可以在案件台账「已删除」里恢复。",
      okLabel: "删除",
      tone: "danger",
      detail: info,
    });
    if (!ok) { if (btn.isConnected) btn.focus(); return; }
    // 提交中禁用按钮、文字换成「正在删除…」，失败时恢复（核心 SP.busy 改的是 span.btxt）
    const restore = SP.busy(btn, "正在删除…");
    try {
      await SP.api(SP.apiPath(c.id) + "/delete", { revision: c.revision });
      SP.data.invalidate();
      SP.flash(`已删除「${c.title}」，可以在案件台账「已删除」里恢复。`);
      SP.go(entryOf(r.from).href);
    } catch (err) {
      // 409 重读期间按钮保持忙碌，重绘后换成新按钮；其他情况恢复按钮
      if (err.status !== 409) restore();
      if (err.status === 409) {
        // 版本过期，或别人已经删了：读最新内容重绘（已删除时页签顶部会出现提示条）
        const fresh = await latestCase(c);
        const gone = !!fresh && SP.isDeleted(fresh);
        SP.toast(gone ? "这张打样单已被其他人删除。" : "打样单已被他人更新，已刷新为最新内容。如仍要删除，请核对后再操作。", "err");
        // 已被删除时删除按钮不在了：焦点放到提示条上的「恢复打样单」（没有时回到页面主体）
        pendingFocus = !gone ? "delete" : SP.canManage(fresh) ? "restore" : "main";
        SP.render();
      } else if (err.status === 404) {
        SP.data.invalidate();
        SP.flash("找不到这张打样单，可能你已不是本单经办人。", "err");
        SP.go(entryOf(r.from).href);
      } else if (err.status === 0) {
        inlineError(btn, "网络连接中断，删除结果不确定。请刷新页面，核对这张打样单是否还在。");
        btn.focus();
      } else {
        inlineError(btn, err.message || "删除没有完成，请稍后重试。");
        SP.toast(err.message || "删除没有完成。", "err");
        btn.focus();
      }
    }
  }

  /** 已删除的单：每个页签（和到期提醒详情）顶部的提示条；管理者旁边有「恢复打样单」。
   *  focusAfter：恢复后重绘时聚焦的位置（当前页签，或 "main"） */
  function deletedBanner(c, r, focusAfter) {
    const d = c.deleted || {};
    const when = [d.at ? SP.fmtDate(d.at) : "", d.by != null && d.by !== "" ? SP.person(d.by) : ""].filter(Boolean).join(" · ");
    const error = h("p", { class: "cs-bannererr", role: "alert" });
    let btn = null;
    if (SP.canManage(c)) {
      btn = SP.button("恢复打样单", { variant: "ghost", icon: "undo" });
      btn.dataset.csFocus = "restore";
      btn.addEventListener("click", () => restoreCase(c, r, btn, error, focusAfter));
    }
    const node = SP.banner(h("div", { class: "cs-delbody" },
      h("div", { class: "cs-deltext" },
        h("p", {}, `这张打样单已删除${when ? "（" + when + "）" : ""}。办理、上传和更换经办人都已停用，恢复后可以继续。`), error),
      btn), "warn", "trash");
    node.classList.add("cs-deleted");
    return node;
  }
  async function restoreCase(c, r, btn, error, focusAfter) {
    const done = SP.busy(btn, "正在恢复…");
    error.replaceChildren();
    try {
      await SP.api(SP.apiPath(c.id) + "/restore", { revision: c.revision });
      SP.data.invalidate(c.id);
      SP.toast(`已恢复「${c.title}」。`);
      pendingFocus = focusAfter || "main";
      SP.render();
    } catch (err) {
      if (err.status !== 409) done();
      if (err.status === 409) {
        // 版本过期，或别人已经恢复了：读最新内容重绘（重读期间按钮保持忙碌）
        const fresh = await latestCase(c);
        SP.toast(fresh && !SP.isDeleted(fresh) ? "这张打样单已被其他人恢复。"
          : "打样单已被他人更新，已刷新为最新内容。如仍要恢复，请核对后再操作。", "err");
        pendingFocus = fresh && !SP.isDeleted(fresh) ? focusAfter || "main" : "restore";
        SP.render();
      } else if (err.status === 404) {
        SP.data.invalidate();
        SP.flash("找不到这张打样单，可能你已不是本单经办人。", "err");
        SP.go(entryOf(r.from).href);
      } else {
        error.textContent = err.status === 0 ? "网络连接中断，恢复结果不确定。请刷新页面，核对这张打样单是否已恢复。"
          : err.message || "恢复没有完成，请稍后重试。";
        btn.focus();
      }
    }
  }

  /* ======================= 页签：案件概况（10） ======================= */
  const REDO_TEXT = { qa_sample: "修改后重新寄送 QA 样", buy_test: "重新交付测试样", buy_signed: "重新采购签样" };
  function returnNote(c, ret) {
    const title = ret.step === "judge" ? "QA 样被客户退回"
      : ret.step === "test_decision" ? "测试样判定不合格"
      : `第 ${ret.round || 1} 轮签样被客户退回`;
    return h("div", { class: "cs-return" }, SP.icon("undo"),
      h("div", {},
        h("b", {}, title),
        h("p", {}, h("span", { class: "cs-k" }, "退回原因"), ret.feedback || "未填写"),
        ret.step === "judge" && ret.requirements ? h("p", {}, h("span", { class: "cs-k" }, "客户测试要求"), ret.requirements) : null,
        h("p", {}, h("span", { class: "cs-k" }, "接手"),
          `${SP.roleName(ret.redoRole)} · ${SP.holderName(c, ret.redoRole)}，${REDO_TEXT[ret.redo] || SP.stepTitle(ret.redo)}`),
        h("p", { class: "cs-when" }, `${SP.fmtDate(ret.at)} 由 ${SP.person(ret.actor_id)} 登记`)));
  }

  /* ---------- 样品图片：缩略图在新标签页打开大图 ---------- */
  const viewLink = (c, f, kids, extra = {}) => h("a", { href: SP.url.view(c.id, f.id), target: "_blank", rel: "noopener", ...extra }, kids);
  /** 缩略图（懒加载，alt 是文件名）；读不出图时换成图片图标，链接仍可打开原图。
   *  loading 写在 src 前面：先标记懒加载再给地址，图片不会在挂到页面前就开始下载。 */
  function thumbImage(c, f) {
    const img = h("img", { loading: "lazy", decoding: "async", alt: f.name, src: SP.url.view(c.id, f.id) });
    img.addEventListener("error", () => {
      const box = img.parentNode;
      if (!box) return;
      box.classList.add("cs-noimg");
      img.replaceWith(SP.icon("image"));
    }, { once: true });
    return img;
  }
  function thumb(c, f) {
    const ver = SP.fileVersion(c, f);
    return h("figure", { class: "cs-thumb" },
      viewLink(c, f, thumbImage(c, f), { class: "cs-thumbimg", title: "在新标签页查看大图：" + f.name }),
      h("figcaption", { title: f.name }, h("span", { class: "cs-thumbname" }, f.name), ver && ver !== "V1" ? h("span", { class: "cs-ver" }, ver) : null));
  }
  /** 案件概况里的「样品图片」：同名图片只放最新版本，多于 12 张时到「附件」看全部 */
  function sampleImages(c, r) {
    const latest = new Map();
    for (const f of SP.filesOf(c, IMAGE_KIND)) if (SP.isImage(f.name)) latest.set(String(f.name).toLowerCase(), f);
    const list = [...latest.values()];
    if (!list.length) return null;
    const show = list.slice(0, 12);
    return h("section", { class: "cs-images", "aria-labelledby": "cs-images-title" },
      h("div", { class: "cs-imghead" },
        h("h3", { id: "cs-images-title" }, "样品图片"),
        h("span", { class: "cs-imgcount" }, `${list.length} 张 · 点图片在新标签页看大图`)),
      h("ul", { class: "cs-thumbs" }, show.map(f => h("li", {}, thumb(c, f)))),
      list.length > show.length ? h("p", { class: "cs-links" }, inPageLink(`在「附件」里查看全部 ${list.length} 张`, { tab: "files" }, r, { iconAfter: "arrowRight" })) : null);
  }
  function reminderBanner(c, rem, r) {
    const k = KINDS[rem.kind] || KINDS.sample;
    const left = daysLeft(rem.expires_on);
    const link = inPageLink("查看到期提醒", { view: "expiry", kind: rem.kind, origin: "overview" }, r);
    return SP.banner(h("span", {},
      `${k.label}有效期 ${SP.fmtDate(rem.expires_on)} 到期（${leftText(left)}），已于 ${SP.fmtDate(rem.issued_on)} 提醒本案我方 QA。`, " ", link),
    left < 0 ? "err" : "warn", "bell");
  }
  function overviewTab({ c, detail, r }) {
    // 买手确认样的「信息核对」：现行登记一段；旧单的款式、颜色、规格及辅料三段按顺序拼成一段显示
    const buyer = c.tasks && c.tasks.buyer;
    const info = buyer ? infoCheckText(buyer.data) : "";
    const kids = [h("div", { class: "fields cs-facts" },
      readField("客户", c.customer || "未填写"),
      readField("款号", c.style || "未填写"),
      readField("流程版本", versionText(c)),
      info ? readField("买手确认样 · 信息核对", h("span", { class: "cs-para" }, info), { wide: true }) : null), sampleImages(c, r)];
    const notes = [];
    if (c.status === "archived") notes.push(SP.banner(`本单已归档：本轮签样已入库，${legacyCase(c) ? "DSS 归档" : "DSS 归档核对"}已完成；之后 QC 仍可在签样库登记领用和归还。`, "ok"));
    for (const ret of SP.openReturns(c).filter(x => x.pending)) notes.push(returnNote(c, ret));
    for (const rem of detail.reminders || []) notes.push(reminderBanner(c, rem, r));
    if (notes.length) kids.push(h("div", { class: "cs-notes" }, notes));
    const redo = redoSet(c);
    kids.push(SP.table({
      caption: "当前环节",
      rows: SP.openTasks(c),
      columns: [
        { label: "当前环节", render: t => stepName(c, t) },
        { label: "岗位", render: t => SP.roleName(t.role) },
        { label: "经办人", render: t => holderNode(c, t.role) },
        { label: "状态", render: t => { const s = taskState(t, redo); return SP.badge(s.text, s.tone); } },
      ],
      empty: SP.empty({ icon: "check", title: "当前没有进行中的环节" }),
    }));
    kids.push(h("p", { class: "relatedline" }, nextLine(c)));
    const foot = [];
    const deleted = SP.isDeleted(c);
    if (SP.canManage(c) && !deleted) foot.push(deleteButton(c, r));
    const acts = deleted ? [] : c.available_actions || [];
    if (acts.length) foot.push(...actionButtons(c, acts));
    else foot.push(h("span", { class: "cs-footnote" }, deleted ? "这张打样单已删除，恢复后才能继续办理。"
      : SP.isMember(c) ? "你在本单暂时没有需要办理的环节。" : "你以管理员身份查看本单，办理由各岗位经办人提交。"));
    return page(SP.panel({ title: "相关记录", badge: myBadge(c), children: kids, foot, cls: "cs-panel" }));
  }

  /* ======================= 页签：经办人（47） ======================= */
  /** 案件指定的岗位：按业务部门、我方 QA、采购跟单员排，旧单保留的岗位排在后面；共用的 QC 不是案件岗位 */
  function orderedRoles(c) {
    const roles = Object.keys(c.roles || {}).filter(x => !SP.isSharedRole(x));
    const order = SP.roleOrder();
    return [...order.filter(x => roles.includes(x)), ...roles.filter(x => !order.includes(x))];
  }
  /** 能换上的同事：本部门名单去掉原经办人和本单其他岗位的人（同一个人不能占两个岗位，服务端同样校验） */
  function swapCandidates(c, role) {
    const holders = new Set(Object.values(c.roles || {}).map(String));
    return SP.candidates(role).filter(u => !holders.has(String(u.id)));
  }
  /** 「更换」按钮和它在该行下面展开的选择区：{btn, row, open(focus), close(focus)} */
  function swapEditor(c, role, editors) {
    const name = SP.roleName(role);
    const key = "cs-swap-" + role;
    const keep = swap && swap.caseId === c.id && swap.role === role ? swap : null;
    const options = swapCandidates(c, role);
    const btn = SP.button("更换", { variant: "ghost", icon: "swap", small: true, class: "cs-swapbtn", ariaLabel: "更换" + name });
    btn.dataset.csFocus = "swap:" + role;
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-controls", key);
    const error = h("p", { class: "ferror", id: key + "-err", role: "alert" }, keep && keep.error ? keep.error : "");
    const cancel = SP.button("取消", { variant: "ghost" });
    const ui = { btn, error, cancel, select: null, ok: null };
    const parts = [];
    if (options.length) {
      ui.select = h("select", { id: key + "-sel", "data-cs-focus": "swap-sel:" + role, "aria-describedby": key + "-hint " + key + "-err" },
        h("option", { value: "" }, "请选择"),
        options.map(u => h("option", { value: String(u.id) }, u.display_name || u.username)));
      // 上次选过的人仍可选就保留；只有一位可选时直接选上（与新建页同一规则）
      const kept = keep && options.some(u => String(u.id) === String(keep.value)) ? String(keep.value) : "";
      ui.select.value = kept || (options.length === 1 ? String(options[0].id) : "");
      ui.ok = SP.button("确认更换", { variant: "primary" });
      parts.push(
        h("label", { class: "flabel", for: key + "-sel" }, "新经办人", h("span", { class: "opt" }, `（${name}）`)),
        h("div", { class: "cs-swapline" }, ui.select, ui.ok, cancel),
        h("p", { class: "fhint", id: key + "-hint" }, "只列本部门的同事；本单其他岗位的经办人不在名单里。"));
    } else {
      parts.push(h("p", { class: "cs-swapnone", id: key + "-hint" }, "本部门没有其他可选的同事。"), h("div", { class: "cs-swapline" }, cancel));
    }
    // 把自己换掉（又不是管理员）后就打不开这张单了，先说清楚
    if (isMe(c.roles[role]) && !SP.isAdmin) {
      parts.push(h("p", { class: "cs-swapwarn" }, SP.icon("alert", "sm"), h("span", {}, "换成别人后，你就不再是本单经办人，这张单会从你的台账里移走。")));
    }
    parts.push(error);
    const row = h("tr", { class: "cs-swaprow", id: key, hidden: true },
      h("td", { colspan: "5" }, h("div", { class: "field cs-swap", role: "group", "aria-label": "更换" + name }, parts)));
    const busy = () => !!(ui.ok && ui.ok.disabled);
    const ed = {
      btn, row,
      open(focus) {
        for (const other of editors) if (other !== ed) other.close(false);
        btn.setAttribute("aria-expanded", "true");
        row.hidden = false;
        swap = { caseId: c.id, role, value: ui.select ? ui.select.value : "", error: error.textContent };
        if (focus) (ui.select || cancel).focus();
      },
      close(focus) {
        if (row.hidden) return;
        btn.setAttribute("aria-expanded", "false");
        row.hidden = true;
        error.textContent = "";
        if (ui.select) ui.select.removeAttribute("aria-invalid");
        if (swap && swap.caseId === c.id && swap.role === role) swap = null;
        if (focus) btn.focus();
      },
    };
    btn.addEventListener("click", () => (row.hidden ? ed.open(true) : ed.close(true)));
    cancel.addEventListener("click", () => { if (!busy()) ed.close(true); });
    row.addEventListener("keydown", ev => {
      if (ev.key === "Escape" && !busy()) { ev.preventDefault(); ed.close(true); }
    });
    if (ui.select) {
      ui.select.addEventListener("change", () => {
        if (swap && swap.role === role) { swap.value = ui.select.value; swap.error = ""; }
        error.textContent = "";
        ui.select.removeAttribute("aria-invalid");
      });
      ui.ok.addEventListener("click", () => submitSwap(c, role, ui));
    }
    if (keep) ed.open(false);
    return ed;
  }
  async function submitSwap(c, role, ui) {
    const value = ui.select.value;
    if (!value) {
      ui.error.textContent = "请选择新经办人。";
      ui.select.setAttribute("aria-invalid", "true");
      ui.select.focus();
      return;
    }
    const from = (c.roles || {})[role];
    const unbusy = SP.busy(ui.ok, "正在更换…");
    ui.select.disabled = true;
    ui.cancel.disabled = true;
    ui.error.textContent = "";
    const unlock = () => { unbusy(); ui.select.disabled = false; ui.cancel.disabled = false; };
    try {
      const res = await SP.api(SP.apiPath(c.id) + "/roles", { revision: c.revision, role, user_id: Number(value) });
      const fresh = res.case || {};
      const to = (fresh.roles || {})[role] != null ? fresh.roles[role] : Number(value);
      const message = SP.says`已把${SP.roleName(role)}从${SP.person(from)}换成${SP.person(to)}。`;
      swap = null;
      SP.data.invalidate(c.id);
      if (!SP.isAdmin && !Object.values(fresh.roles || {}).some(isMe)) {
        // 把自己换掉了：这张单不再对我开放（再打开是 404），提示后回到案件台账
        SP.flash(message + "你已不再是本单经办人，这张单已从你的台账移走。");
        SP.go(SP.url.home());
        return;
      }
      SP.toast(message);
      pendingFocus = "swap:" + role;
      SP.render();
    } catch (err) {
      if (err.status !== 409) unlock();
      if (err.status === 409) {
        // 别人刚改过这张单（或已删除）：读最新内容重绘，选择区保持展开并说明原因（重读期间按钮保持忙碌）
        swap = { caseId: c.id, role, value, error: "打样单已被其他人更新，已读取最新内容。请核对经办人后再确认更换。" };
        const fresh = await latestCase(c);
        if (fresh && SP.isDeleted(fresh)) {
          // 已被删除：页签顶部会出现提示条，更换停用
          swap = null;
          SP.toast("这张打样单已被删除，更换经办人已停用。", "err");
        }
        pendingFocus = swap ? "swap-sel:" + role : "tab:team";
        SP.render();
      } else if (err.status === 404) {
        swap = null;
        SP.data.invalidate();
        SP.flash("找不到这张打样单，可能你已不是本单经办人。", "err");
        SP.go(SP.url.home());
      } else {
        // 400（人选不符合部门、与其他岗位重复、与原经办人相同）、403、网络中断：在选择区里写明原因
        ui.error.textContent = err.message || "更换没有完成，请稍后重试。";
        if (swap && swap.caseId === c.id && swap.role === role) swap.error = ui.error.textContent;
        ui.select.focus();
      }
    }
  }
  function teamTab({ c, r }) {
    const tasks = SP.tasks(c);
    const open = SP.openTasks(c);
    const redo = redoSet(c);
    // 「更换」只给管理者（本单业务部门经办人或管理员），已删除的单停用；只换案件指定的三个岗位
    const canSwap = SP.canManage(c) && !SP.isDeleted(c);
    const assignable = new Set(SP.roleOrder());
    const duty = list => {
      const names = list.map(t => baseStepName(c, t));
      return names.slice(0, 3).join("、") + (names.length > 3 ? ` 等 ${names.length} 项` : "");
    };
    const editors = [];
    const rows = orderedRoles(c).map(role => {
      const mine = tasks.filter(t => t.role === role);
      const todo = open.filter(t => t.role === role);
      const ed = canSwap && assignable.has(role) ? swapEditor(c, role, editors) : null;
      if (ed) editors.push(ed);
      const tr = h("tr", {},
        h("th", { scope: "row", class: "cs-c-main" }, SP.roleName(role)),
        h("td", { class: "cs-c-who", "data-label": "经办人" }, personNode(c.roles[role])),
        h("td", { "data-label": "负责环节" }, h("div", { class: "cs-duty" }, h("b", {}, `${mine.length} 个环节`), mine.length ? h("span", {}, duty(mine)) : null)),
        h("td", { "data-label": "当前待办" }, todo.length
          ? h("div", { class: "cs-badges" }, todo.map(t => SP.badge(stepName(c, t), redo.has(t.key) ? "amber" : "")))
          : h("span", { class: "muted" }, "暂无")),
        canSwap ? h("td", { class: "cs-c-state cs-c-act" }, ed ? ed.btn : null) : null);
      return ed ? [tr, ed.row] : [tr];
    });
    const cols = ["岗位", "经办人", "负责环节", "当前待办"].concat(canSwap ? ["操作"] : []);
    const table = rows.length
      ? tableShell(cols, [h("tbody", {}, rows)], { caption: "案件经办人", cls: "cs-teamtable" })
      : SP.empty({ icon: "users", title: "这张单还没有指定经办人" });
    const legacy = Object.prototype.hasOwnProperty.call(c.roles || {}, "customer_qa");
    const line = legacy ? "这是旧单，保留了当时的对方 QA 岗位；新建的四岗单由我方 QA 根据客户反馈登记。"
      : SP.versionOf(c) >= 2 ? "QA 样和签样的客户判定、签字寄回，由我方 QA 根据客户反馈登记；签样收件入库由业务部门办理。"
      : "旧版流程按本单当时的岗位办理。";
    const lines = [line, "QC 不用指定：签样入库后，QC 在「签样库」里登记领用和归还。",
      "更换后，这个岗位还没办的环节和当前待办都转给新经办人；已办完的记录仍显示原经办人。每次更换都记进办理历史。"];
    return page(SP.panel({
      title: "案件经办人", badge: myBadge(c), cls: "cs-panel",
      children: [table, h("div", { class: "relatedline cs-lines" }, lines.map(t => h("p", {}, t)))],
      foot: [inPageLink("返回案件概况", { tab: "overview" }, r, { cls: "primary", iconAfter: "arrowRight" })],
    }));
  }

  /* ======================= 页签：流程（48） ======================= */
  /** 退回会重置这些步骤（含接手重办的步骤）：它们在最近一次退回之前的办理记录属于上一轮。
   *  签样退回现行在「客户判定、寄回并收件」（client_result）里登记，迁移来的旧单在 sign_decision */
  const SIGN_RETURN = ["client_result", "sign_decision"];
  const RESET_BY = {
    qa_sample: ["judge"], receive: ["judge"], judge: ["judge"],
    buy_test: ["test_decision"], lab: ["test_decision"], test_decision: ["test_decision"],
    buy_signed: SIGN_RETURN, sign_receive: SIGN_RETURN, archive: SIGN_RETURN, client_result: SIGN_RETURN,
    client_sign_receive: SIGN_RETURN, sign_decision: SIGN_RETURN,
  };
  /** 这一步最近的办理记录是不是上一轮的（退回后重置、还没重新办理）。等待前序的步骤有记录也一定是上一轮的。 */
  function fromPrevRound(c, t, events) {
    if (!events.length) return false;
    if (t.status === "waiting") return true;
    const judges = RESET_BY[t.key];
    if (!judges) return false;
    const history = c.history || [];
    let lastReturn = -1;
    history.forEach((e, i) => { if (judges.includes(e.step) && e.data && e.data.decision === "return") lastReturn = i; });
    return lastReturn >= 0 && history.lastIndexOf(events[events.length - 1]) <= lastReturn;
  }
  function stepDetail(c, t, events, r) {
    const kids = [];
    if (t.key === "qc") {
      const s = SP.stock(c);
      kids.push(h("p", {}, s.done ? `入库 ${s.stocked} 件，借出未还 ${s.out} 件，在库可领 ${s.available} 件。` : "签样入库后开始验货借还。", " ",
        inPageLink("查看签样台账", { tab: "ledger" }, r)));
    } else if (hasFacts(c, t.data)) {
      if (fromPrevRound(c, t, events)) kids.push(h("p", { class: "cs-sub" }, "上一轮办理记录"));
      else if (t.status === "ready") kids.push(h("p", { class: "cs-sub" }, "上次登记的内容"));
      kids.push(facts(c, t.data));
    } else {
      const who = `${SP.roleName(t.role)} · ${SP.holderName(c, t.role)}`;
      kids.push(h("p", { class: "muted" }, t.status === "waiting" ? "前序步骤完成后开始办理。"
        : t.status === "ready" ? SP.says`等待${who}办理，还没有登记内容。` : "这一步还没有登记内容。"));
    }
    if (events.length > 1) kids.push(h("p", { class: "cs-sub" }, `这一步共办理 ${events.length} 次，历次内容见`, inPageLink("办理历史", { tab: "history" }, r), "。"));
    // 入口只来自接口返回的可办动作
    const acts = sortActions(c, (c.available_actions || []).filter(a => (a.step || SP.stepOfAction(a.key)) === t.key));
    if (acts.length) {
      kids.push(h("p", { class: "cs-go" }, acts.map(a => SP.button(actionLabel(c, a), {
        variant: "link", iconAfter: "arrowRight", href: SP.url.case(c.id, { act: a.key, from: hereForForm() }) }))));
    }
    return h("div", { class: "cs-detail" }, kids);
  }
  function flowTab({ c, r }) {
    const cur = c.status === "archived" ? 7 : SP.currentPhase(c);
    const redo = redoSet(c);
    const history = c.history || [];
    // 最近办理：退回后重置的步骤显示的是上一轮的记录，标出「上一轮」并用灰色（与流程抽屉的「上一轮办理」一致）
    const lastText = (events, prev) => {
      const e = events[events.length - 1];
      if (!e) return h("span", { class: "muted" }, "—");
      const text = `${SP.fmtDate(e.at)} · ${SP.person(e.actor_id)}`;
      return prev ? h("span", { class: "cs-prev", title: "退回前的办理记录，这一步还要重新办理" }, "上一轮 · " + text) : text;
    };
    const lastCell = (events, prev) => h("td", { class: ["cs-nowrap", "cs-c-last", events.length ? "" : "cs-c-none"], "data-label": "最近办理" }, lastText(events, prev));
    const desc = legacyCase(c) ? PHASE_DESC_V1 : PHASE_DESC;
    const tbodies = [];
    for (const ph of SP.phases(c)) {
      if (!ph.steps.length) continue;
      const st = phaseState(c, ph);
      const keys = new Set(ph.steps.map(t => t.key));
      const phaseEvents = history.filter(e => keys.has(e.step));
      const open = ph.no === cur || (ph.returned && ph.status === "current");
      const bodyId = "cs-ph" + ph.no;
      const toggle = h("button", { type: "button", class: "cs-toggle cs-phasetoggle", "aria-expanded": String(open), "aria-controls": bodyId, "data-cs-focus": "phase:" + ph.no },
        SP.icon("chevronRight", "sm"),
        h("span", { class: "cs-phaseno" }, String(ph.no).padStart(2, "0")),
        h("span", { class: "cs-phasename" }, ph.label));
      toggle.addEventListener("click", () => setExpanded(toggle, toggle.getAttribute("aria-expanded") !== "true"));
      const done = ph.steps.filter(t => t.status === "done").length;
      const rows = [h("tr", { class: ["cs-phaserow", ph.no === cur ? "cs-cur" : ""] },
        h("th", { scope: "rowgroup", id: "cs-phase-" + ph.no, class: "cs-c-main" }, toggle),
        h("td", { colspan: "2", class: "cs-phasedesc cs-c-desc" }, desc[ph.no] || "", h("small", {}, ` · ${done}/${ph.steps.length} 步已完成`)),
        h("td", { class: "cs-c-state" }, SP.badge(st.text, st.tone)),
        lastCell(phaseEvents, false))];
      for (const t of ph.steps) {
        const s2 = taskState(t, redo);
        const events = history.filter(e => e.step === t.key);
        const x = expandable(stepName(c, t), stepDetail(c, t, events, r), 5);
        rows.push(h("tr", { class: ["cs-step", t.status === "ready" || t.status === "active" ? "cs-open" : ""] },
          h("td", { class: "cs-c-main" }, x.btn),
          h("td", { class: "cs-c-role" }, SP.roleName(t.role)),
          h("td", { class: "cs-c-who" }, holderNode(c, t.role)),
          h("td", { class: "cs-c-state" }, SP.badge(s2.text, s2.tone)),
          lastCell(events, fromPrevRound(c, t, events))), x.row);
      }
      tbodies.push(h("tbody", { id: bodyId, class: open ? null : "cs-collapsed" }, rows));
    }
    const goCurrent = SP.button("查看当前环节", { iconAfter: "arrowRight" });
    goCurrent.dataset.csFocus = "go-current";
    goCurrent.addEventListener("click", () => {
      const body = doc.getElementById("cs-ph" + cur);
      if (!body) return;
      const toggle = body.querySelector(".cs-phasetoggle");
      setExpanded(toggle, true);
      body.querySelectorAll("tr.cs-open .cs-toggle").forEach(b => setExpanded(b, true));
      body.scrollIntoView({ block: "start", behavior: "smooth" });
      toggle.focus({ preventScroll: true });
    });
    return page(SP.panel({
      title: "流程进度", badge: myBadge(c), cls: "cs-panel",
      children: [
        tableShell(["阶段 / 步骤", "岗位", "经办人", "状态", "最近办理"], tbodies, { caption: "按 7 个阶段分组的流程步骤", cls: "cs-flowtable" }),
        h("p", { class: "relatedline" }, "展开阶段查看各步骤，再展开步骤查看登记的内容和附件；退回后重新办理的步骤保留上一轮记录。"),
      ],
      foot: [expandAllButton("expand-flow"), goCurrent],
    }));
  }

  /* ======================= 页签：附件（49、50） ======================= */
  const maxMB = () => Number(SP.boot.upload_max_mb) || 20;
  const IMAGE_HINT = () => `可一次选多张，支持 JPG、PNG、WEBP，单张不超过 ${maxMB()} MB。`;
  /** 附件行的「资料」格：样品图片带缩略图（点开新标签页看大图）；文件名下载；版本号按 SP.fileVersion */
  function fileCell(c, f) {
    const ver = SP.fileVersion(c, f);
    const img = f.kind === IMAGE_KIND && SP.isImage(f.name)
      // 缩略图只给鼠标用：键盘和读屏用同一行的「预览」，不重复停留
      ? viewLink(c, f, thumbImage(c, f), { class: "cs-minithumb", tabindex: "-1", "aria-hidden": "true", title: "在新标签页查看大图：" + f.name })
      : null;
    return h("div", { class: "cs-filecell" }, img,
      h("div", { class: "cs-filemain" }, fileLink(c, f), ver ? h("span", { class: "cs-ver", title: "版本 " + ver }, ver) : null));
  }
  /** 「预览」（图片和 PDF 在新标签页打开）和「下载」 */
  function fileOps(c, f) {
    return h("span", { class: "cs-fileops" },
      SP.canPreview(f.name) ? viewLink(c, f, "预览", { class: "linkbtn", "aria-label": `预览 ${f.name}（在新标签页打开）` }) : null,
      h("a", { class: "linkbtn", href: SP.url.file(c.id, f.id), "aria-label": "下载 " + f.name }, "下载"));
  }
  function filesTab(ctx) {
    const { c } = ctx;
    const kinds = Object.entries(c.upload_kinds || {});
    const files = [...(c.attachments || [])].reverse();
    const table = cards(SP.table({
      caption: "案件附件",
      rows: files,
      columns: [
        { label: "资料", render: f => fileCell(c, f), cls: "cs-c-main" },
        { label: "类别", render: f => SP.fileLabel(f.kind) },
        { label: "上传人", render: f => SP.badge(SP.person(f.uploader_id), "") },
        { label: "上传时间", render: f => SP.fmtDateTime(f.created), cls: "cs-nowrap" },
        { label: "大小", render: f => SP.fileSize(f.size) || "—", cls: "cs-nowrap" },
        { label: "操作", render: f => fileOps(c, f), cls: "cs-nowrap" },
      ],
      empty: SP.empty({ icon: "paperclip", title: "还没有附件", text: kinds.length ? "可以在下方上传本环节需要的资料。" : "办理各环节时上传的资料会出现在这里。" }),
    }), "cs-filestable");
    const list = SP.panel({
      title: "案件附件", badge: myBadge(c), cls: "cs-panel",
      children: [table, h("p", { class: "relatedline" }, "附件保留所属案件、上传人和时间；同名文件重新上传算新版本。点文件名下载，图片和 PDF 可以先预览，下载和预览都会核对本单权限。")],
    });
    // 不能再上传时（例如上传途中单子被删除）不留下一次性的上传结果
    if (!kinds.length) uploadNote = null;
    return page(list, kinds.length ? uploadPanel(ctx, kinds) : null);
  }

  function uploadPanel({ c }, kinds) {
    const note = uploadNote && uploadNote.caseId === c.id ? uploadNote : null;
    uploadNote = null;
    const select = h("select", { id: "cs-up-kind", "data-cs-focus": "up-kind" },
      kinds.map(([k, label]) => h("option", { value: k, selected: !!(note && note.kind === k) }, label)));
    const input = h("input", { type: "file", id: "cs-up-file", class: "visually-hidden",
      "data-cs-focus": "up-file", "aria-labelledby": "cs-up-file-label", "aria-describedby": "cs-up-hint" });
    const pickName = h("span", { class: "cs-pickname" });
    const pick = h("label", { class: "cs-pick" }, input, SP.icon("upload", "sm"), pickName, h("span", { class: "cs-pickbtn", "aria-hidden": "true" }, "浏览…"));
    const status = h("div", { class: "cs-upstatus", "aria-live": "polite" });
    const hint = h("p", { class: "fhint", id: "cs-up-hint" });
    const go = SP.button("选择文件并上传", { iconAfter: "arrowRight" });
    const goText = go.querySelector(".btxt");
    go.dataset.csFocus = "up-go";
    go.addEventListener("click", () => { if (!uploading) input.click(); });
    // 样品图片可以一次多选（只收 JPG、PNG、WEBP）；其他资料一次一份
    const images = () => select.value === IMAGE_KIND;
    const pickText = again => (images() ? `点这里${again ? "重新" : ""}选择图片，可一次选多张，选好后自动上传`
      : `点这里${again ? "重新" : ""}选择文件，选好后自动上传`);
    const hintText = () => (images() ? IMAGE_HINT() : SP.uploadHint() + "资料类别按你当前可以办理的环节提供。");
    function applyKind() {
      input.multiple = images();
      const accept = images() ? SP.imageAccept() : SP.uploadAccept();
      if (accept) input.setAttribute("accept", accept); else input.removeAttribute("accept");
      pickName.textContent = pickText(false);
      hint.textContent = hintText();
      if (goText) goText.textContent = images() ? "选择图片并上传" : "选择文件并上传";
    }
    select.addEventListener("change", applyKind);
    applyKind();
    if (note) status.replaceChildren(SP.banner(note.text, note.tone || "ok"));
    if (uploading) {
      // 换页签后回来时上一份文件还在上传：先禁用，完成后页面会自动刷新
      select.disabled = true; go.disabled = true; input.disabled = true;
      status.replaceChildren(SP.loading("上一份文件还在上传，完成后会自动刷新附件列表…"));
    }

    const ui = {
      /** 开始传第 index / total 份 */
      busy(file, index = 1, total = 1) {
        select.disabled = true; go.disabled = true; input.disabled = true;
        pick.classList.add("busy");
        const seqText = total > 1 ? `${index}/${total}：` : "";
        pickName.textContent = seqText + file.name;
        const bar = h("i");
        const pct = h("span", {}, "0%");
        status.replaceChildren(h("div", { class: "cs-uploading" },
          h("div", { class: "cs-uptext" }, h("span", { class: "spinner", "aria-hidden": "true" }),
            h("span", {}, total > 1 ? `正在上传 ${seqText}` : "正在上传 ", h("b", {}, file.name), "…"), pct),
          h("div", { class: "cs-progress", role: "progressbar", "aria-label": "上传进度", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0" }, bar)));
        ui.bar = bar; ui.pct = pct;
      },
      progress(n) {
        if (!ui.bar) return;
        ui.bar.style.width = n + "%";
        ui.pct.textContent = n + "%";
        ui.bar.parentNode.setAttribute("aria-valuenow", String(n));
      },
      note(message) { status.append(h("p", { class: "cs-upnote" }, message)); },
      connected: () => status.isConnected,
      idle() {
        select.disabled = false; go.disabled = false; input.disabled = false;
        pick.classList.remove("busy");
        input.value = "";
      },
      /** message 可以是文字或节点（多份没传上时逐份列出） */
      fail(message) {
        ui.idle();
        pickName.textContent = pickText(true);
        status.replaceChildren(h("div", { class: "formerror", role: "alert" }, SP.icon("alert", "sm"),
          h("div", {}, h("b", {}, "上传没有完成："), message, h("br"), h("span", { class: "cs-hint" }, hintText()))));
      },
    };
    input.addEventListener("change", () => {
      const picked = [...(input.files || [])];
      if (picked.length) startUpload(c, select.value, picked, ui);
    });

    return SP.panel({
      title: "上传附件", badge: myBadge(c), cls: "cs-panel cs-upload", id: "cs-upload",
      children: [
        h("div", { class: "fields" },
          h("div", { class: "field" }, h("label", { class: "flabel", for: "cs-up-kind" }, "资料类别"), select),
          h("div", { class: "field wide" }, h("span", { class: "flabel", id: "cs-up-file-label" }, "选择文件"), pick, hint)),
        status,
      ],
      foot: [go],
    });
  }
  function precheck(file, kind) {
    const exts = SP.boot.upload_extensions || [];
    const ext = "." + SP.fileExt(file.name);
    if (kind === IMAGE_KIND && !SP.isImage(file.name)) return "样品图片只支持 JPG、PNG、WEBP 格式。";
    if (exts.length && !exts.includes(ext)) return `不支持这种文件格式（${ext === ".file" ? "无扩展名" : ext.toUpperCase().slice(1)}）。`;
    if (file.size > maxMB() * 1048576) return `文件大小 ${SP.fileSize(file.size)}，超过上传限制。`;
    if (!file.size) return "不能上传空文件。";
    if (String(file.name).length > 200) return "文件名太长（最多 200 字），请改短后再上传。";
    return "";
  }
  /** 没传上的文件逐份说明：「a.gif：样品图片只支持 JPG、PNG、WEBP 格式。」 */
  const problemList = items => h("ul", { class: "cs-uplist" }, items.map(x => h("li", {}, h("b", {}, x.file.name), "：", x.problem)));
  /** 带进度的上传（XHR）；出错时 err.status / err.message 与 SP.api 一致 */
  function sendFile(caseId, revision, kind, file, onProgress) {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.set("revision", String(revision));
      form.set("kind", kind);
      form.set("file", file);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", SP.base + SP.apiPath(caseId) + "/files");
      xhr.setRequestHeader("Accept", "application/json");
      xhr.setRequestHeader("X-CSRF-Token", SP.boot.csrf);
      xhr.upload.addEventListener("progress", ev => { if (ev.lengthComputable) onProgress(Math.min(99, Math.round(ev.loaded / ev.total * 100))); });
      xhr.addEventListener("load", () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) { data = null; }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.case) { onProgress(100); resolve(data); return; }
        const fallback = xhr.status === 403 ? "当前账号或环节不能上传这类资料。"
          : xhr.status === 404 ? "找不到这张打样单，可能已被删除或你不是本单参与人。"
          : xhr.status === 409 ? "打样单已被其他人更新。"
          : xhr.status === 413 ? "文件超过大小限制。" : "暂时无法上传，请稍后重试。";
        const err = new Error((data && data.error) || fallback);
        err.status = xhr.status;
        err.data = data;
        reject(err);
      });
      xhr.addEventListener("error", () => {
        const err = new Error("网络连接中断，上传结果不确定。请刷新附件列表核对后再决定是否重传。");
        err.status = 0;
        reject(err);
      });
      xhr.send(form);
    });
  }
  /** 是否还停在这张单的「附件」页签（没有打开表单、流程图或到期提醒） */
  function onFilesTab(c) {
    const now = SP.route();
    return String(now.caseId) === String(c.id) && !now.act && !now.view && now.tab === "files";
  }
  /** 上传选中的文件：样品图片可以多张，按顺序一张张传，每次用上一张返回的版本号接着传（revision 接力）。
   *  格式、大小不对的先拦下并说明，其余照传；中途失败就停下，已传上的保留，没传上的列出原因。 */
  async function startUpload(c, kind, picked, ui) {
    if (uploading) return;
    const many = kind === IMAGE_KIND;
    const files = many ? picked : picked.slice(0, 1);
    if (files.length > MAX_IMAGES) { ui.fail(`一次最多选 ${MAX_IMAGES} 张图片，这次选了 ${files.length} 张，请分批上传。`); return; }
    const skipped = [];
    const queue = [];
    for (const file of files) {
      const problem = precheck(file, kind);
      if (problem) skipped.push({ file, problem }); else queue.push(file);
    }
    if (!queue.length) { ui.fail(files.length > 1 ? problemList(skipped) : skipped[0].problem); return; }
    uploading = true;
    let revision = c.revision;
    const done = [];
    let current = null;
    try {
      for (const [i, file] of queue.entries()) {
        current = file;
        ui.busy(file, i + 1, queue.length);
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await sendFile(c.id, revision, kind, file, n => ui.progress(n));
            revision = res.case.revision;
            break;
          } catch (err) {
            if (err.status !== 409 || attempt > 0) throw err;
            // 单据刚被他人更新：重读最新版本，这类资料仍可上传就自动重试一次
            const fresh = (await SP.data.case(c.id, { force: true })).case;
            if (!fresh.upload_kinds || !fresh.upload_kinds[kind]) {
              const e = new Error(SP.isDeleted(fresh) ? "这张打样单已删除，不能再上传。" : "单据已被他人更新，你现在不能再上传这类资料。");
              e.status = 409;
              throw e;
            }
            revision = fresh.revision;
            ui.note("单据已被他人更新，已读取最新版本并重新上传…");
            ui.progress(0);
          }
        }
        done.push(file);
      }
      // 上传完成：只有还停在本案「附件」页签时才重绘附件列表。上传期间已经从抽屉「去办理」进了表单
      // （或换到别的页签）时只让缓存失效并提示，不重绘当前页面，免得清掉表单里已填的内容。
      uploading = false;
      SP.data.invalidate(c.id);
      const label = SP.fileLabel(kind);
      const text = done.length > 1 ? `已上传 ${done.length} 张${label}：${done.map(f => f.name).join("、")}` : `已上传：${done[0].name}（${label}）`;
      SP.toast(done.length > 1 ? `已上传 ${done.length} 张${label}。` : `已上传：${done[0].name}`);
      const note = skipped.length
        ? { tone: "warn", text: [text + `。另有 ${skipped.length} 个文件没有上传：`, problemList(skipped)] }
        : { tone: "ok", text };
      await redrawFiles(c, kind, note);
    } catch (err) {
      uploading = false;
      const message = err.message || "暂时无法上传，请稍后重试。";
      const left = queue.length - done.length - 1; // 出错这张后面还没传的
      if (done.length) {
        // 已经传上了几张：刷新附件列表，在上传区说明停在哪一张、为什么
        SP.data.invalidate(c.id);
        SP.toast(`已上传 ${done.length} 张；「${current.name}」没有上传。`, "err");
        await redrawFiles(c, kind, { tone: "warn", text: [
          `已上传 ${done.length} 张，「${current.name}」没有上传：${message}` + (/[。！？.!?]$/.test(message) ? "" : "。"),
          left > 0 ? `后面的 ${left} 张也还没有上传。` : "",
          skipped.length ? h("span", {}, `另有 ${skipped.length} 个文件没有上传：`, problemList(skipped)) : "",
          "请重新选择没传上的图片。"] });
        return;
      }
      const why = queue.length > 1 ? `「${current.name}」没有上传：${message}` : message;
      if (ui.connected()) ui.fail(skipped.length ? [why, problemList(skipped)] : why);
      else {
        // 上传期间页面已重绘：还在本案「附件」页签时刷新，解除新上传区的禁用；在表单或别的页签时只提示
        SP.toast("上传没有完成：" + why, "err");
        if (onFilesTab(c)) SP.render();
      }
    }
  }
  /** 上传结束后：还停在本案「附件」页签时重读并重绘，上传区显示一次结果（note） */
  async function redrawFiles(c, kind, note) {
    if (!onFilesTab(c)) return;
    try { await SP.data.case(c.id, { force: true }); } catch (_) { /* 重绘时会显示失败和重试 */ }
    if (!onFilesTab(c)) return;
    uploadNote = { caseId: c.id, kind, ...note };
    pendingFocus = "up-file";
    SP.render();
  }

  /* ======================= 页签：签样台账（52、53） ======================= */
  const LEDGER_ACTIONS = new Set(["buy_signed", "stock", "validity", "borrow", "return"]); // 会改变台账内容的动作
  function currentRound(rounds) {
    const sorted = [...rounds.keys()].sort((a, b) => Number(b) - Number(a));
    for (const n of sorted) {
      const events = rounds.get(n);
      if (SP.roundStatus(events).returned) continue;
      const bought = events.find(e => e.action === "buy_signed");
      if (bought) return { round: n, bought, events };
    }
    return null;
  }
  const lastOf = (events, action) => [...events].reverse().find(e => e.action === action);
  function expiryValue(iso) {
    if (!iso) return "未登记";
    const left = daysLeft(iso);
    return h("span", { class: "cs-exp" }, SP.fmtDate(iso), SP.badge(leftText(left), left < 0 ? "red" : left <= REMIND_DAYS ? "amber" : "gray"));
  }
  /** 现行签样：「第 1 轮 · A01 · 5 件」；旧单分两批时先写合计，再逐批列出「批号 · 件数」 */
  function signedValue(cur) {
    const batches = batchesOf(cur.bought.data);
    const total = cur.bought.data.quantity;
    if (batches.length <= 1) return `第 ${cur.round} 轮 · ` + (batches.length ? batchText(batches[0]) : countText(total));
    return h("span", { class: "cs-batches" }, h("span", {}, `第 ${cur.round} 轮 · 共 ${countText(total)}`), batches.map(b => h("span", {}, batchText(b))));
  }
  /** 本轮 DSS 归档：现行写「已核对」和三份文件的版本；旧单写当时登记的回执 */
  function dssValue(c, e) {
    if (!e) return "未核对";
    const d = e.data || {};
    if (!isDssCheck(d)) return filled(d.dss_receipt) ? "回执 " + d.dss_receipt : "已登记";
    const vers = versionsText(c, d, false);
    return h("span", { class: "cs-dss" }, allChecked(d) ? SP.badge("已核对", "green") : SP.badge("未全部核对", "amber"), vers ? h("span", {}, vers) : null);
  }
  function ledgerTab(ctx) {
    const { c, r } = ctx;
    const v2 = SP.versionOf(c) >= 2;
    const rounds = v2 ? SP.signedRounds(c) : new Map();
    const cur = currentRound(rounds);
    const stock = SP.stock(c);
    const exp = c.expiries || {};
    const latest = rounds.size ? Math.max(...[...rounds.keys()].map(Number)) : 0;
    const legacyBuy = !v2 && c.tasks && c.tasks.buy_signed && c.tasks.buy_signed.status === "done" ? c.tasks.buy_signed.data : null;
    const dssEvent = cur ? lastOf(cur.events, "archive") : null;
    const legacyDss = !v2 && c.tasks && c.tasks.archive && c.tasks.archive.data ? c.tasks.archive.data.dss_receipt : "";
    const signed = cur ? signedValue(cur)
      : v2 ? (rounds.size ? `第 ${latest} 轮已退回，等待重新采购签样` : "尚未采购签样")
      : legacyBuy ? `共 ${legacyBuy.quantity} 件` : "尚未采购签样";

    const fields = h("div", { class: "fields cs-facts" },
      readField("现行签样", signed),
      readField("在库可领", stock.done ? `${stock.available} 件` : "未入库"),
      readField("库位", stock.location || "未入库"),
      readField("签样到期日", expiryValue(exp.sample)),
      readField("测试到期日", expiryValue(exp.test)),
      v2 ? readField("本轮 DSS 归档", dssValue(c, dssEvent)) : readField("DSS 回执", legacyDss || "未登记"));

    const rows = [];
    if (cur) {
      // 每轮按「批号 · 件数」：现行一次采购一行；旧单分两批的逐批一行，不合并
      const when = SP.fmtDate(cur.bought.at);
      const batches = batchesOf(cur.bought.data);
      const many = batches.length > 1;
      if (!batches.length) rows.push({ what: "签样采购", ref: "", qty: cur.bought.data.quantity, date: when, badge: ["现行", "green"] });
      batches.forEach((b, i) => rows.push({ what: many ? ["第一批采购", "第二批采购"][i] || "签样采购" : "签样采购", ref: b.batch, qty: b.quantity, date: when, badge: ["现行", "green"] }));
    } else if (legacyBuy) {
      rows.push({ what: "签样采购", ref: legacyBuy.procurement, qty: legacyBuy.quantity, date: "", badge: ["已采购", "green"] });
    }
    if (stock.done) {
      const sd = c.tasks.stock.data || {};
      rows.push({ what: "签样入库", ref: sd.stock_location, qty: sd.quantity, date: SP.fmtDate(sd.stock_date), badge: ["已入库", "green"] });
    }
    // 借还记录：QC 在签样库登记，新记录带领用、归还的具体时间（borrowed_at / returned_at），旧记录只有日期
    for (const loan of [...(c.loans || [])].reverse()) {
      rows.push({
        what: "QC 领用 · " + loan.borrower,
        ref: loan.purpose,
        sub: loan.returned_on ? `归还 ${loanTime(loan.returned_at, loan.returned_on)}${loan.result ? "：" + loan.result : ""}` : "",
        qty: loan.quantity,
        date: "领用 " + loanTime(loan.borrowed_at, loan.borrowed_on),
        badge: loan.returned_on ? ["已归还", "green"] : ["未归还", "amber"],
      });
    }
    const table = cards(SP.table({
      caption: "签样与验货记录",
      rows,
      columns: [
        { label: "记录", render: x => x.what, cls: "cs-c-main" },
        { label: "批号 / 用途", render: x => h("div", { class: "cs-ref" }, x.ref || "—", x.sub ? h("small", {}, x.sub) : null) },
        { label: "数量", render: x => countText(x.qty), cls: "cs-nowrap" },
        { label: "日期", render: x => x.date || "—", cls: "cs-nowrap" },
        { label: "状态", render: x => SP.badge(x.badge[0], x.badge[1]), cls: "cs-c-state" },
      ],
      empty: rounds.size && !cur
        ? SP.empty({ icon: "box", title: "暂无现行签样", text: `第 ${latest} 轮签样已退回，采购重新采购签样后在这里列出；退回轮次的记录见下方「签样轮次记录」。` })
        : SP.empty({ icon: "box", title: "还没有签样记录", text: "采购签样、入库和 QC 借还后，会在这里列出。" }),
    }));

    const lines = [];
    // 领用和归还由 QC 在全站共用的签样库里登记（QC 不挂在单上），登记后同步到这里和办理历史
    lines.push(stock.done ? `本轮入库 ${stock.stocked} 件，其中 ${stock.out} 件尚未归还，在库可领 ${stock.available} 件。领用和归还由 QC 在签样库里登记，记录会同步到这里。`
      : "签样入库后，QC 在签样库里登记领用和归还，记录会同步到这里。");
    if (!v2) lines.push("旧版流程的签样不分轮次，办理内容见「办理历史」。");
    const links = Object.keys(KINDS).filter(k => exp[k]).map(k => inPageLink(`查看${KINDS[k].label}到期提醒`, { view: "expiry", kind: k, origin: "ledger" }, r));
    // 签样库所有人都能看（领用和归还由 QC、管理员登记）
    if (SP.hasLedger && stock.done) links.push(h("a", { class: "linkbtn", href: SP.url.home({ view: "stock" }) }, "打开签样库", SP.icon("arrowRight", "sm")));
    const acts = SP.isDeleted(c) ? [] : (c.available_actions || []).filter(a => LEDGER_ACTIONS.has(a.key));

    const main = SP.panel({
      title: "签样与验货台账", badge: myBadge(c), cls: "cs-panel",
      children: [fields, table, h("p", { class: "relatedline" }, lines.join("")), links.length ? h("p", { class: "cs-links" }, links) : null],
      foot: acts.length ? actionButtons(c, acts) : null,
    });
    return page(main, v2 ? roundsPanel(c, rounds, cur) : null);
  }

  const ROUND_EVENT = {
    buy_signed: "采购签样", sign_receive: "接收采购签样", sign_ship: "寄出签样", archive: "DSS 归档核对",
    client_result: "客户判定、寄回并收件",
    client_sign_receive: "客户收到签样", sign_decision: "客户判定", sign_return: "客户签字寄回",
    sign_back: "接收回签样", validity: "登记有效期", stock: "签样收件入库",
  };
  /** 轮次记录里的环节名：第二轮走查前的旧记录（两批采购、填回执的 DSS 归档）照当时的做法写 */
  function roundEventName(e) {
    const d = e.data || {};
    if (e.action === "buy_signed" && batchesOf(d).length > 1) return "采购签样（两批）";
    if (e.action === "archive" && !isDssCheck(d)) return "DSS 归档记录";
    return ROUND_EVENT[e.action] || e.label || "办理记录";
  }
  const choiceLine = (c, d, key) => {
    const t = choiceText(c, key, d[key]);
    return t ? `${choiceHead(key)}：${t}` : "";
  };
  function roundRecord(c, e) {
    const d = e.data || {};
    switch (e.action) {
      case "buy_signed": {
        // 批号 · 件数；旧单分两批的逐批一行
        const batches = batchesOf(d);
        if (batches.length > 1) return h("span", { class: "cs-batches" }, batches.map(b => h("span", {}, batchText(b))));
        return batches.length ? batchText(batches[0]) : countText(d.quantity);
      }
      case "sign_receive":
        if (d.received != null || d.shipped != null) {
          return [choiceLine(c, d, "received"), choiceLine(c, d, "shipped") + (d.tracking_no ? `（单号 ${d.tracking_no}）` : ""), d.receipt].filter(Boolean).join("；");
        }
        return [d.receipt, d.shipment && "已同时寄出：" + d.shipment].filter(Boolean).join("；");
      case "sign_ship":
        if (d.shipped != null) return [choiceLine(c, d, "shipped"), d.tracking_no && "单号 " + d.tracking_no].filter(Boolean).join(" · ");
        return d.shipment;
      case "archive":
        if (!isDssCheck(d)) return filled(d.dss_receipt) ? "回执 " + d.dss_receipt : "";
        return (allChecked(d) ? "三份文件已核对" : "未全部核对") + (versionsText(c, d, false) ? "：" + versionsText(c, d, false) : "");
      case "client_result":
        if (d.decision === "return") return "退回：" + (d.feedback || "未填写意见");
        return ["客户判定通过", d.received_on && "回签样 " + d.received_on + " 收到", d.return_tracking && "寄回单号 " + d.return_tracking].filter(Boolean).join(" · ");
      case "client_sign_receive": return d.receipt;
      case "sign_decision": return d.decision === "return" ? (d.feedback || "退回") : "客户判定通过";
      case "sign_return": return [d.signature, d.shipment].filter(Boolean).join("；");
      case "sign_back": return [d.receipt, d.received_on && "收件 " + d.received_on].filter(Boolean).join("；");
      case "validity": return [d.sample && "签样到期 " + d.sample, d.test && "测试到期 " + d.test].filter(Boolean).join(" · ");
      case "stock": return `${d.stock_location || "—"} · ${countText(d.quantity)}`;
      default: return summarize(c, d);
    }
  }
  function roundResult(e, isCur, returned) {
    const d = e.data || {};
    switch (e.action) {
      case "buy_signed": return isCur ? ["现行", "green"] : returned ? ["已退回", "amber"] : ["已采购", ""];
      case "sign_receive": return ["已收件", "green"];
      case "sign_ship": return ["已寄出", "green"];
      // 现行写「已核对」；旧单写回执。退回轮次的核对和回执只作历史记录，新一轮须重新核对
      case "archive": return isCur ? (isDssCheck(d) ? ["已核对", "green"] : ["本轮回执", "green"]) : ["历史记录", ""];
      case "client_result": return d.decision === "return" ? ["已退回", "amber"] : ["通过", "green"];
      case "client_sign_receive": return ["客户已收", "green"];
      case "sign_decision": return d.decision === "return" ? ["已退回", "amber"] : ["通过", "green"];
      case "sign_return": return ["已签回", "green"];
      case "sign_back": return ["已收回", "green"];
      case "validity": return ["已登记", "green"];
      case "stock": return ["已入库", "green"];
      default: return ["已办理", ""];
    }
  }
  function roundsPanel(c, rounds, cur) {
    if (!rounds.size) {
      return SP.panel({ title: "签样轮次记录", cls: "cs-panel", children: [SP.empty({ icon: "history", title: "还没有签样轮次",
        text: "采购签样后，可在这里核对每一轮的批号、件数、客户判定和 DSS 归档核对。" })] });
    }
    let old = false;
    const sorted = [...rounds.entries()].sort((a, b) => Number(b[0]) - Number(a[0]));
    const tbodies = sorted.map(([n, events]) => {
      // 轮次结果：现行取「客户判定、寄回并收件」，迁移来的旧单取当时的客户签样判定（SP.roundStatus 两者都认）
      const st = SP.roundStatus(events);
      const isCur = !!cur && String(cur.round) === String(n);
      const bought = events.find(e => e.action === "buy_signed");
      const dss = lastOf(events, "archive");
      const batches = bought ? batchesOf(bought.data) : [];
      if (batches.length > 1 || (dss && !isDssCheck(dss.data))) old = true;
      const tag = isCur ? ["现行", "green"] : st.returned ? ["已退回", "amber"] : ["进行中", ""];
      const facts1 = [
        bought ? (batches.length === 1 ? batchText(batches[0]) : `共 ${countText(bought.data.quantity)}`) : "",
        !dss ? "本轮 DSS 未核对" : isDssCheck(dss.data) ? (allChecked(dss.data) ? "DSS 已核对" : "DSS 未全部核对") : "DSS 回执 " + (filled(dss.data.dss_receipt) ? dss.data.dss_receipt : "—"),
        st.decision === "pass" ? "客户判定通过" : !st.decision && isCur ? "待客户判定" : "",
      ].filter(Boolean).join(" · ");
      const rows = [h("tr", { class: ["cs-phaserow", isCur ? "cs-cur" : ""] },
        h("th", { scope: "rowgroup", colspan: "4" },
          h("div", { class: "cs-phasehead" },
            h("span", { class: "cs-phasename" }, `第 ${n} 轮签样`),
            SP.badge(tag[0], tag[1]),
            h("span", { class: "cs-phasedesc" }, facts1),
            st.returned && st.feedback ? h("span", { class: "cs-returnwhy" }, "退回原因：" + st.feedback) : null)))];
      for (const e of events) {
        const res = roundResult(e, isCur, st.returned);
        const detail = h("div", { class: "cs-detail" },
          h("p", { class: "cs-sub" }, `${SP.fmtDateTime(e.at)} · ${SP.person(e.actor_id)}`),
          facts(c, e.data) || h("p", { class: "muted" }, "没有登记内容。"));
        const x = expandable(roundEventName(e), detail, 4);
        rows.push(h("tr", {},
          h("td", { class: "cs-nowrap cs-c-round" }, `第 ${n} 轮`),
          h("td", { class: "cs-c-main" }, x.btn),
          h("td", { class: "cs-c-rec" }, roundRecord(c, e) || "—"),
          h("td", { class: "cs-c-state" }, SP.badge(res[0], res[1]))), x.row);
      }
      return h("tbody", {}, rows);
    });
    const notes = ["每轮保留批号和件数、客户判定和该轮的 DSS 归档核对；签样退回后，新一轮须重新核对三份文件，退回轮次的记录只作历史。"];
    if (old) notes.push("旧单当时两批采购的签样按批号逐条列出，当时登记的 DSS 回执照常保留。");
    return SP.panel({
      title: "签样轮次记录", badge: myBadge(c), cls: "cs-panel", id: "cs-rounds",
      children: [
        tableShell(["轮次", "环节", "批号 / 记录", "结果"], tbodies, { caption: "签样轮次记录", cls: "cs-roundstable" }),
        h("p", { class: "relatedline" }, notes.join("")),
      ],
      foot: [expandAllButton("expand-rounds")],
    });
  }

  /* ======================= 页签：办理历史（51） ======================= */
  function historyTab({ c, detail }) {
    const events = detail.history || [];
    const entries = SP.historyEntries(c, events);
    if (!entries.length) {
      return page(SP.panel({ title: "办理历史", badge: myBadge(c), cls: "cs-panel",
        children: [SP.empty({ icon: "history", title: "还没有办理记录" })] }));
    }
    // 办理记录的名称：SP.historyEntries 按顺序把 c.history（时间正序）倒着配给每条办理事件，这里按同样的顺序取名称
    const titles = historyTitles(c);
    let nth = 0;
    const rows = entries.map((entry, i) => {
      const ev = events[i] || {};
      let detailNode = null;
      let summary;
      let label = entry.label || "办理记录";
      if (entry.kind === "action") {
        const idx = titles.length - 1 - nth++;
        if (idx >= 0 && entry.action) label = titles[idx];
      }
      label = String(label).replace(/^上传(?=[A-Za-z0-9])/, "上传 ");
      if (entry.kind === "create") {
        const p = ev.payload || {};
        const roles = p.roles && typeof p.roles === "object" ? p.roles : c.roles || {};
        summary = [p.customer || c.customer, p.style || c.style].filter(Boolean).join(" · ") || "建立打样单";
        detailNode = h("dl", { class: "cs-dl" },
          h("dt", {}, "打样名称"), h("dd", {}, p.title || c.title),
          h("dt", {}, "客户"), h("dd", {}, p.customer || "—"),
          h("dt", {}, "款号"), h("dd", {}, p.style || "—"),
          Object.entries(roles).map(([role, uid]) => [h("dt", {}, SP.roleName(role)), h("dd", {}, SP.person(uid))]));
      } else if (entry.kind === "upload") {
        const f = entry.file || {};
        const file = SP.attachment(c, f.id) || f;
        summary = h("span", { class: "cs-sum" }, f.id ? fileLink(c, file) : f.name || "—", f.size ? h("small", { class: "muted" }, SP.fileSize(f.size)) : null);
      } else if (entry.kind === "delete") {
        summary = "从列表移走，可在已删除里恢复";
      } else if (entry.kind === "restore") {
        summary = "回到列表，可以继续办理";
      } else if (entry.kind === "reassign") {
        // 「更换采购跟单员」：采购1 → 采购2
        summary = h("span", { class: "cs-sum" }, `${SP.person(entry.from)} → ${SP.person(entry.to)}`);
      } else if (entry.action === "borrow" || entry.action === "return") {
        // QC 在签样库登记的领用 / 归还（step 为 qc）
        summary = loanSummary(c, entry.action, entry.data);
        detailNode = facts(c, entry.data);
      } else {
        summary = summarize(c, entry.data);
        detailNode = facts(c, entry.data);
      }
      const x = detailNode ? expandable(label, h("div", { class: "cs-detail" }, detailNode), 4) : null;
      const tr = h("tr", {},
        h("td", { class: "cs-nowrap cs-c-time" }, SP.fmtDateTime(entry.at)),
        h("td", { class: "cs-c-main" }, x ? x.btn : h("span", { class: "cs-plain" }, label)),
        h("td", { class: "cs-c-who" }, personNode(entry.actor_id)),
        h("td", { class: "cs-c-sum" }, summary));
      return x ? [tr, x.row] : [tr];
    });
    return page(SP.panel({
      title: "办理历史", badge: myBadge(c), cls: "cs-panel",
      children: [
        tableShell(["时间", "事项", "经办人", "办理摘要"], [h("tbody", {}, rows)], { caption: "办理历史，最新在先", cls: "cs-historytable" }),
        h("p", { class: "relatedline" }, "展开对应记录，可核对本次办理的字段及关联资料。"),
      ],
      foot: [expandAllButton("expand-history")],
    }));
  }

  /* ======================= 视图：案件详情 ======================= */
  const SUBTITLE = {
    overview: ({ c }) => (SP.isDeleted(c) ? "这张打样单已删除，下面是删除时的办理进度。" : statusLine(c)),
    team: ({ c }) => (SP.canManage(c) && !SP.isDeleted(c) ? "随时核对这张单每个岗位由谁办理，需要时可以更换经办人。" : "随时核对这张单每个岗位由谁办理。"),
    flow: ({ c }) => (c.status === "archived" ? "本单已归档，可展开各步骤查看经办人和登记内容。"
      : `正处于「${SP.PHASES[SP.currentPhase(c) - 1].label}」阶段，可展开各步骤查看经办人和登记内容。`),
    files: ({ c }) => (Object.keys(c.upload_kinds || {}).length ? "按资料类别查找已上传的文件，也可以补充你当前环节需要的资料。" : "按资料类别查找已上传的文件。"),
    ledger: ({ c }) => (SP.stock(c).done ? "查看现行签样、库位和可领数量，以及每一轮签样的记录。" : "查看签样轮次、有效期和入库情况。"),
    history: () => "按最新在先查看每一次提交和上传。",
  };
  const RENDER = { overview: overviewTab, team: teamTab, flow: flowTab, files: filesTab, ledger: ledgerTab, history: historyTab };

  SP.views.case = async ({ route: r, isCurrent }) => {
    const focusKey = activeFocusKey();
    const entry = entryOf(r.from);
    SP.setNav(entry.view); // 与面包屑用同一个（逐层校验过的）来源入口
    SP.crumb(entry, "案件详情");
    SP.setTitle("案件详情");
    const detail = await loadCase(r, isCurrent);
    if (!detail) return;
    const c = detail.case;
    const tab = RENDER[r.tab] ? r.tab : "overview";
    const info = TABS.find(t => t.key === tab);
    SP.crumb(entry, c.title);
    SP.setTitle(tab === "overview" ? c.title : info.label + " · " + c.title);
    const ctx = { c, detail, r, tab };
    const flowBtn = flowButton(c, r);
    const head = SP.pageHead({ eyebrow: "案件查阅", title: c.title, subtitle: SUBTITLE[tab](ctx), actions: [flowBtn] });
    const tabs = SP.tabs(TABS, tab, key => SP.url.case(c.id, { tab: key === "overview" ? "" : key, from: r.from }));
    tabs.classList.add("cs-tabs");
    if (tab !== "files") uploadNote = null;
    if (tab !== "team" || (swap && swap.caseId !== c.id)) swap = null;
    // 已删除：每个页签顶部都说明，管理者可以在这里恢复
    const banner = SP.isDeleted(c) ? deletedBanner(c, r, "tab:" + tab) : null;
    SP.mount(head, tabs, banner, RENDER[tab](ctx));
    restoreFocus(focusKey);
  };

  /* ======================= 视图：到期提醒详情（46） ======================= */
  SP.views.expiry = async ({ route: r, isCurrent }) => {
    const focusKey = activeFocusKey();
    const kind = KINDS[r.kind] ? r.kind : "sample";
    const K = KINDS[kind];
    // 原入口：到期提醒列表、案件台账或我的待办（from 里带着筛选和页码）。
    // 从案件页签进来时地址带 tab（出发的页签），「返回」回到那个页签。
    const entry = entryOf(r.from);
    const origin = TABS.find(t => t.key === r.params.get("tab")) || null;
    // 左侧导航按原入口高亮：核心对 expiry 一律高亮「到期提醒」，而业务、采购等账号的导航里没有这一项
    SP.setNav(entry.view);
    SP.crumb(entry, "到期提醒详情");
    SP.setTitle("到期提醒");
    const detail = await loadCase(r, isCurrent);
    if (!detail) return;
    const c = detail.case;
    const validity = (c.tasks && c.tasks.validity && c.tasks.validity.data) || {};
    const expires = (c.expiries || {})[kind] || validity[kind] || "";
    const start = validity[kind + "_start"] || "";
    const qa = SP.holder(c, "qa");
    SP.crumb(entry, c.title);
    SP.setTitle(`${K.label}到期提醒 · ${c.title}`);
    const flowBtn = flowButton(c, r);
    const ledgerBtn = inPageLink("查看签样台账", { tab: "ledger" }, r, { cls: "primary", iconAfter: "arrowRight" });
    ledgerBtn.dataset.csFocus = "to-ledger";
    // 从「签样台账」进来时，「返回签样台账」就是去台账，不再另放一个「查看签样台账」
    const backToLedger = !!origin && origin.key === "ledger";
    const backBtn = origin
      ? inPageLink("返回" + origin.label, { tab: origin.key }, r, { cls: backToLedger ? "primary" : "ghost", icon: "arrowLeft" })
      : SP.button("返回" + entry.label, { variant: "ghost", icon: "arrowLeft", href: entry.href });
    backBtn.dataset.csFocus = "back";
    const foot = backToLedger ? [backBtn] : [backBtn, ledgerBtn];
    // 已删除的单：到期提醒暂不发出，提示条与案件页签一致
    const banner = SP.isDeleted(c) ? deletedBanner(c, r, "main") : null;

    if (!expires) {
      SP.mount(
        SP.pageHead({ eyebrow: "阶段 07 / 验货与提醒", title: `查看${K.label}到期提醒`, subtitle: `${c.title}还没有登记${K.label}有效期。`, actions: [flowBtn] }),
        SP.stages(c, { current: 7 }),
        banner,
        SP.panel({ title: "提醒详情", badge: myBadge(c), cls: "cs-panel",
          children: [SP.empty({ icon: "calendar", title: `这张单还没有登记${K.label}到期日`, text: "我方 QA 登记签样及测试有效期后，可以在这里查看到期日和提醒日。" })],
          foot }));
      restoreFocus(focusKey);
      return;
    }
    const issued = (detail.reminders || []).find(x => x.kind === kind && x.expires_on === expires);
    const remindOn = (issued && issued.due_on) || addDays(expires, -REMIND_DAYS);
    const left = daysLeft(expires);
    const today = SP.today();
    const state = left < 0 ? `${K.label}有效期已于 ${SP.fmtDate(expires)} 到期，请尽快安排复核。`
      : today >= remindOn ? `已进入提醒期，${K.label}有效期${leftText(left)}到期，请安排复核。`
      : `${K.label}有效期将于 ${SP.fmtDate(expires)} 到期，到期前 ${REMIND_DAYS} 天提醒本案我方 QA。`;
    const sent = today >= remindOn
      ? (issued ? `已于 ${SP.fmtDate(issued.issued_on)} 发出站内提醒` : `已于 ${SP.fmtDate(remindOn)} 起提醒本案我方 QA`)
      : `将于 ${SP.fmtDate(remindOn)} 发出站内提醒`;
    const leftBadge = SP.badge(leftText(left), left < 0 ? "red" : left <= REMIND_DAYS ? "amber" : "gray");

    const panel = SP.panel({
      title: "提醒详情", badge: myBadge(c), cls: "cs-panel cs-expiry",
      children: [
        h("div", { class: "fields" },
          readField("提醒类型", `${K.label}有效期`),
          readField("接收人", `我方 QA · ${SP.person(qa)}`),
          readField(`${K.label}生效日`, start ? SP.fmtDate(start) : "—"),
          readField(`${K.label}到期日`, SP.fmtDate(expires)),
          readField("提前提醒日", SP.fmtDate(remindOn)),
          readField("剩余天数", leftBadge)),
        h("p", { class: "relatedline" }, sent + "。"),
      ],
      foot,
    });
    const other = Object.keys(KINDS).find(k => k !== kind && (c.expiries || {})[k]);
    const windowPanel = h("section", { class: "cs-window", "aria-labelledby": "cs-window-title" },
      h("h3", { id: "cs-window-title" }, `${K.label}提醒窗口`),
      h("div", { class: "cs-rows" },
        start ? h("div", {}, h("span", {}, "生效日"), h("b", {}, SP.fmtDate(start))) : null,
        h("div", {}, h("span", {}, "提前提醒"), h("b", {}, SP.fmtDate(remindOn))),
        h("div", {}, h("span", {}, `${K.label}到期`), h("b", {}, SP.fmtDate(expires)))),
      h("div", { class: "cs-windowfoot" }, `提前 ${REMIND_DAYS} 天 · 接收人 ${SP.person(qa)}`),
      other ? h("div", { class: "cs-windowlink" }, inPageLink(`查看${KINDS[other].label}到期提醒`, { view: "expiry", kind: other, origin: origin ? origin.key : "" }, r, { iconAfter: "arrowRight" })) : null);
    SP.mount(
      SP.pageHead({ eyebrow: "阶段 07 / 验货与提醒", title: `查看${K.label}到期提醒`, subtitle: state, actions: [flowBtn] }),
      SP.stages(c, { current: 7 }),
      banner,
      h("div", { class: "cols cs-expirycols" },
        panel,
        h("aside", { class: "stack", "aria-label": "案件与提醒" },
          SP.caseCard(c, { team: false }),
          windowPanel,
          SP.note({ text: `签样和测试分别计算到期日（签样 ${KINDS.sample.years} 年、测试 ${KINDS.test.years} 年，可登记自定义到期日），到期前 ${REMIND_DAYS} 天向该单的我方 QA 发出站内提醒。` }))));
    restoreFocus(focusKey);
  };
})();
