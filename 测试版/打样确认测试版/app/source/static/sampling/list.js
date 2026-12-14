"use strict";
/*
 * 打样确认 · 列表模块（草图 02–09、54）。
 *   views.cases      案件台账：查找、状态筛选（含「已删除」）、分页；能管理的单可以勾选后批量删除、恢复；
 *                    管理员台账看全部并多一列状态（07）；没有案件的账号显示空状态（08）
 *   views.todo       我的待办：同一案件的多项可办集中一行，每个动作直接打开办理表单
 *   views.reminders  到期提醒：签样 / 测试到期日、剩余天数，进入提醒详情
 *   views.create     新建打样案件：样品资料、样品图片（选填）+ 三个岗位的经办人（只列本部门的同事），request_id 防重复建单
 *   views.stock      签样库（所有人都能看）：全部案件里已入库的签样——轮次、批号、在库数、有效期、借出状态和借还记录，
 *                    另有「全部借还流水」；QC 和管理员在这里登记领用和归还（只取条目的 actions）
 * 只用 SP.h / textContent 生成内容；办理入口只取接口返回的 available_actions（签样库取条目的 actions）。
 * 环节叫法与待办、办理表单一致（SP.actionTitle，按 V3 叫法）；剩余天数的说法与提醒详情、签样库一致（还有 N 天）。
 */
(() => {
  const SP = window.SamplingUI;
  if (!SP) return;
  const h = SP.h;

  const PAGE_SIZE = 20;
  // 全部 / 办理中 / 已归档都不含已删除的单；「已删除」只列已删除的单
  const STATUSES = [["", "全部"], ["open", "办理中"], ["archived", "已归档"], ["deleted", "已删除"]];
  const SHORT_ROLE = { business: "业务", qa: "QA", purchase: "采购", qc: "QC" };
  const KIND_LABEL = { sample: "签样", test: "测试" };
  const REMIND_DAYS = 45; // 到期前 45 天提醒本案我方 QA
  const CN_NUM = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  // 叫法会随退回变化的环节（动作键与环节键相同：重新寄送 QA 样、重新交付测试样、重新采购签样），以及要显示库存的 QC 动作：
  // 列表接口不带办理记录，待办和台账当前页上的这些行再读一次案件详情补全叫法。
  const VARIANT_ACTIONS = new Set(["qa_sample", "buy_test", "buy_signed"]);
  const QC_ACTIONS = new Set(["borrow", "return"]);

  /* ---------------- 通用小工具 ---------------- */
  const actor = SP.boot.actor || {};
  const myName = () => actor.display_name || actor.username || SP.person(SP.userId);
  const isArchived = c => c.status === "archived";
  const normStatus = s => (s === "open" || s === "archived" || s === "deleted" ? s : "");
  /** 状态筛选：全部 / 办理中 / 已归档都不含已删除的单；「已删除」只列已删除的单 */
  const inStatus = (c, status) => (status === "deleted" ? SP.isDeleted(c)
    : !SP.isDeleted(c) && (status === "archived" ? isArchived(c) : status === "open" ? !isArchived(c) : true));
  const cnCount = n => CN_NUM[n] || String(n);
  const caseName = c => (c && c.title) || "未命名打样单";
  /** 拼接中文和英文词时在交界处补空格：「请选择 QC 的经办人」 */
  const joinText = (...parts) => parts.map(String).reduce((acc, p) => {
    const a = acc.slice(-1), b = p.slice(0, 1);
    const latin = /[A-Za-z0-9]/, han = /[\u3400-\u9fff]/;
    return acc + ((latin.test(a) && han.test(b)) || (han.test(a) && latin.test(b)) ? " " : "") + p;
  }, "");
  const shortRole = role => SHORT_ROLE[role] || SP.roleName(role);
  function orderRoles(keys) {
    const set = new Set(keys);
    const order = SP.roleOrder();
    return [...order.filter(r => set.has(r)), ...[...set].filter(r => !order.includes(r))];
  }
  const heldRoles = cases => orderRoles(cases.flatMap(c => SP.rolesOf(c)));
  /** 面板右上角的身份：「业务部门 · 名字」；管理员「管理员 · 名字」；QC「QC · 名字」；未担任岗位「内部员工 · 名字」 */
  function identity(cases) {
    if (SP.isAdmin) return "管理员 · " + myName();
    const roles = heldRoles(cases).map(SP.roleName);
    if (SP.isQC) roles.push("QC");
    return (roles.length ? roles.join("、") : "内部员工") + " · " + myName();
  }
  /** 列表页地址（只带本模块认识的参数），作为 from 带到案件页，返回时恢复入口、筛选和页码 */
  const listHref = ({ view = "", q = "", status = "", page = 1 } = {}) =>
    SP.url.home({ view, q: String(q || "").trim() ? q : "", status, page: page > 1 ? page : "" });
  const retry = () => { ledger = null; SP.data.invalidate(); SP.render(); };
  /** 数据要等一会儿才显示加载提示，缓存命中时不闪 */
  function loadingAfter(isCurrent, text) {
    const timer = setTimeout(() => { if (isCurrent()) SP.showLoading(text); }, 150);
    return () => clearTimeout(timer);
  }
  /** 翻页后把焦点放到结果区，键盘和读屏用户不会停在已经消失的页码上 */
  let focusResults = false;
  function restoreFocus(node) {
    if (!focusResults || !node) return;
    focusResults = false;
    node.focus({ preventScroll: true });
    const top = node.getBoundingClientRect().top;
    if (top < 90) window.scrollTo({ top: Math.max(0, window.scrollY + top - 90) }); // 翻到新一页时从表头看起
  }

  function paginate(rows, page) {
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const cur = Math.min(Math.max(1, page || 1), pages);
    const start = (cur - 1) * PAGE_SIZE;
    return { pages, page: cur, total: rows.length, first: start + 1, last: Math.min(start + PAGE_SIZE, rows.length), rows: rows.slice(start, start + PAGE_SIZE) };
  }
  /** 分页条：「第 21–40 张，共 43 张」+ 上一页 / 页码 / 下一页（都是真链接，可新窗口打开） */
  function pager(p, hrefFor, onGo, unit = "张") {
    if (p.pages <= 1) return null;
    const go = n => ev => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
      ev.preventDefault();
      onGo(n);
    };
    const link = (n, label, extra = {}) => h("a", { class: "ls-pg", href: hrefFor(n), onclick: go(n), ...extra }, label);
    const step = (n, text, ic, after) => {
      const kids = after ? [text, SP.icon(ic, "sm")] : [SP.icon(ic, "sm"), text];
      return n < 1 || n > p.pages
        ? h("span", { class: "ls-pg ls-pgstep", "aria-disabled": "true" }, kids)
        : link(n, kids, { class: "ls-pg ls-pgstep" });
    };
    let nums;
    if (p.pages <= 7) nums = Array.from({ length: p.pages }, (_, i) => i + 1);
    else {
      const set = new Set([1, p.pages, p.page - 1, p.page, p.page + 1].filter(n => n >= 1 && n <= p.pages));
      if (p.page <= 3) [2, 3, 4].forEach(n => set.add(n));
      if (p.page >= p.pages - 2) [p.pages - 3, p.pages - 2, p.pages - 1].forEach(n => set.add(n));
      nums = [...set].sort((a, b) => a - b);
    }
    const list = [];
    nums.forEach((n, i) => {
      if (i && n - nums[i - 1] > 1) list.push(h("span", { class: "ls-pgdots", "aria-hidden": "true" }, "…"));
      list.push(n === p.page
        ? h("span", { class: "ls-pg", "aria-current": "page", "aria-label": "第 " + n + " 页，当前页" }, String(n))
        : link(n, String(n), { "aria-label": "第 " + n + " 页" }));
    });
    return h("nav", { class: "ls-pager", "aria-label": "分页" },
      h("span", { class: "ls-pginfo" }, `第 ${p.first}–${p.last} ${unit}，共 ${p.total} ${unit}`),
      h("div", { class: "ls-pglist" }, step(p.page - 1, "上一页", "arrowLeft"), list, step(p.page + 1, "下一页", "arrowRight", true)));
  }
  const tableWrap = (cls, table) => h("div", { class: ["ls-table", cls] }, table);
  /** 窄屏把行排成卡片（待办、到期提醒的办理链接在右侧列，卡片里不用横向滚动就能点到）：给单元格写上列名 */
  function cardRows(wrap, skip = []) {
    wrap.classList.add("ls-cards");
    const table = wrap.querySelector("table");
    if (!table) return wrap;
    const labels = [...table.querySelectorAll("thead th")].map(th => th.textContent.trim());
    for (const tr of table.querySelectorAll("tbody tr")) {
      [...tr.cells].forEach((td, i) => { if (i > 0 && labels[i] && !skip.includes(labels[i])) td.dataset.label = labels[i]; });
    }
    return wrap;
  }
  const notes = lines => (lines.length ? h("div", { class: "relatedline ls-notes" }, lines.map(t => h("p", {}, t))) : null);
  const failPanel = err => SP.fail(err, retry);
  const dash = () => h("span", { class: "muted" }, "—");
  /** 逐张读案件详情（同时最多 3 个请求，读过的走缓存）；读不到的跳过，保留基本叫法。alive() 为假时停下 */
  async function eachDetail(list, alive, onDetail) {
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const c = list[next++];
        let detail;
        try { detail = await SP.data.case(c.id); } catch (_) { continue; }
        if (!alive()) return;
        if (detail && detail.case) onDetail(c, detail.case);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, list.length) }, worker));
  }
  /** 大图：模态覆盖层（Esc、点遮罩或「关闭」都能关），关后焦点回到打开它的缩略图 */
  function lightbox(src, name, opener) {
    const close = SP.button("关闭", { variant: "ghost", small: true, icon: "x" });
    const dlg = h("dialog", { class: "ls-lightbox", "aria-label": "查看大图：" + name },
      h("div", { class: "ls-lbbody" },
        h("div", { class: "ls-lbhead" }, h("b", {}, name), close),
        h("img", { src, alt: name })));
    close.addEventListener("click", () => dlg.close());
    // 点在图片和标题以外的遮罩上关闭（内容区铺满对话框，点到对话框本身就是点在遮罩上）
    dlg.addEventListener("click", ev => { if (ev.target === dlg) dlg.close(); });
    dlg.addEventListener("close", () => {
      dlg.remove();
      if (opener && opener.isConnected) opener.focus();
    });
    document.body.append(dlg);
    dlg.showModal();
    close.focus();
  }

  /* ---------------- 案件台账（02、07、08） ---------------- */
  let ledger = null; // 正在显示的台账；同页改筛选、翻页时原地更新，搜索框不丢焦点、不打断输入法
  const LEDGER_TITLE = SP.isAdmin ? "管理员案件台账" : "案件台账";
  const NO_MANAGE = "只有本单业务部门经办人或管理员可以操作";

  /** 环节叫法与待办、办理表单同一套（SP.actionTitle）；签样已收到、还没寄出时写「寄出签样」（待办里是同一个动作）。
   *  detail 是读到的案件详情：退回后重办这类叫法要看办理记录；没有时按列表数据给基本叫法。 */
  function stepName(c, t, detail) {
    const src = detail || c;
    if (t.key === "sign_receive" && t.status === "active" && SP.versionOf(c) >= 2) return SP.actionTitle(src, "sign_ship");
    return SP.actionTitle(src, { key: t.key, label: t.label });
  }
  /** 要读详情才能定叫法的单：新版流程、正处在可能是退回后重办的环节 */
  const needsDetail = c => !isArchived(c) && !SP.isDeleted(c) && SP.versionOf(c) >= 2 && SP.openTasks(c).some(t => t.status === "ready" && VARIANT_ACTIONS.has(t.key));
  /** 当前环节：进行中的环节名。非管理员台账里已归档的单写绿色「已归档」；管理员台账另有状态列，这里照常列出借还等环节 */
  function stepCell(c, detail) {
    if (isArchived(c) && !SP.isAdmin) return SP.badge("已归档", "green");
    const names = SP.openTasks(c).map(t => stepName(c, t, detail));
    return names.length ? names.join("、") : h("span", { class: "muted" }, "—");
  }
  const stateCell = c => (SP.isDeleted(c) ? SP.badge("已删除", "gray") : isArchived(c) ? SP.badge("已归档", "green") : SP.badge("办理中"));
  /** 已删除的单在名称下写「2026-12-11 由业务1 删除」；管理员台账的状态列已写「已删除」，这里不再重复徽标 */
  function deletedNote(c) {
    const d = c.deleted || {};
    const when = d.at ? SP.fmtDate(d.at) : "";
    const who = d.by != null && d.by !== "" ? SP.person(d.by) : "";
    const text = when && who ? SP.says`${when}由${who}删除` : who ? SP.says`由${who}删除` : when ? when + " 删除" : "";
    return h("div", { class: "ls-sub ls-delnote" }, SP.isAdmin ? null : SP.badge("已删除", "gray"), text ? h("span", {}, text) : null);
  }
  function holderBadges(c) {
    const seen = new Map();
    for (const t of SP.openTasks(c)) {
      // 共用岗位（QC 验货借还）不挂在某个人身上：单独一枚「QC 共用」，不写「待指定」
      const shared = SP.isSharedRole(t.role);
      const id = shared ? null : SP.holder(c, t.role);
      const key = shared ? "shared:" + t.role : id == null ? "" : String(id);
      if (!seen.has(key)) seen.set(key, { id, shared, name: shared ? SP.holderName(c, t.role) : SP.person(id), roles: [] });
      if (!seen.get(key).roles.includes(t.role)) seen.get(key).roles.push(t.role);
    }
    if (!seen.size) return h("span", { class: "muted" }, "—");
    return h("span", { class: "ls-people" }, [...seen.entries()].map(([key, p]) => {
      const title = p.shared ? p.roles.map(SP.roleName).join("、") + "：签样库里共用办理，不指定个人" : p.roles.map(SP.roleName).join("、") + "：" + p.name;
      return h("span", { class: ["tbadge", !p.shared && key && key === SP.userId ? "ls-me" : "", p.shared ? "ls-shared" : ""], title }, p.name);
    }));
  }
  const searchTerms = q => String(q || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  function matches(c, terms) {
    if (!terms.length) return true;
    const hay = [c.title, c.customer, c.style].map(x => String(x || "").toLowerCase());
    return terms.every(t => hay.some(x => x.includes(t)));
  }
  function filterCases(cases, state) {
    const terms = searchTerms(state.q);
    return cases.filter(c => inStatus(c, state.status) && matches(c, terms));
  }
  /** pick：勾选列（{head, cell}，没有可管理的单时为空）；restore：「已删除」里每行的恢复按钮 */
  function ledgerTable(rows, { from, terms, stepFor, pick, restore }) {
    // 表格列与草图一致：管理员台账在款号后多一列状态（07）；按客户查到的案件，在名称下补一行客户名，说明为什么命中
    const customerHit = c => c.customer && terms.some(t => String(c.customer).toLowerCase().includes(t));
    const cls = ["ls-ledger", SP.isAdmin && "ls-admin", pick && "ls-pickable", restore && "ls-restoring"].filter(Boolean).join(" ");
    const wrap = tableWrap(cls, SP.table({
      caption: "案件列表",
      rows,
      rowHref: c => SP.url.case(c.id, { from }),
      columns: [
        pick ? { label: pick.head, cls: "ls-c-pick", render: pick.cell } : null,
        { label: "打样案件", cls: "ls-c-title", render: c => [h("a", { class: "rowlink", href: SP.url.case(c.id, { from }) }, caseName(c)),
          customerHit(c) ? h("div", { class: "ls-sub" }, "客户：" + c.customer) : null,
          SP.isDeleted(c) ? deletedNote(c) : null] },
        { label: "款号", cls: "ls-c-style", render: c => c.style || h("span", { class: "muted" }, "—") },
        SP.isAdmin ? { label: "状态", cls: "ls-c-state", render: stateCell } : null,
        { label: "当前环节", cls: "ls-c-step", render: stepFor },
        { label: "经办人", cls: "ls-c-who", render: holderBadges },
        restore ? { label: "操作", cls: "ls-c-op", render: restore } : null,
      ].filter(Boolean),
    }));
    // 已删除的单整行变灰（仍可点进案件页查看）
    const trs = wrap.querySelectorAll("tbody tr");
    rows.forEach((c, i) => { if (trs[i] && SP.isDeleted(c)) trs[i].classList.add("ls-deleted"); });
    return wrap;
  }
  const countBox = (label, value) => h("div", { class: "field" }, h("span", { class: "flabel" }, label), h("div", { class: "box read" }, value));

  /* ---------- 批量操作（勾选后出现在表格上方） ---------- */
  const tidy = text => String(text || "").replace(/[。.]\s*$/, "");
  /** 逐张结果里的原因：「已被其他人更新，请核对后再试」「只有本单业务部门经办人或管理员可以删除打样单」… */
  function reasonOf(r) {
    const msg = tidy(r.error);
    if (r.status === 409 && /已更新/.test(msg)) return "已被其他人更新，请核对后再试";
    return msg || (r.status === 404 ? "找不到这张单" : r.status === 403 ? "没有权限" : "没有完成");
  }
  /** 确认框里列出要操作的单（最多 5 张，其余写「等 N 张」） */
  function nameList(cases) {
    const shown = cases.slice(0, 5);
    return h("ul", { class: "ls-namelist" }, shown.map(c => h("li", {}, caseName(c))),
      cases.length > shown.length ? h("li", { class: "ls-namemore" }, `等 ${cases.length} 张`) : null);
  }
  /** 调用 POST /api/cases/batch（一次最多 200 张，超过就分批），逐张汇报结果；之后刷新列表并原地重绘 */
  async function batchRun(ctx, op, words) {
    const undo = SP.busy(ctx.button, words.busy);
    ctx.lock(true);
    const results = [];
    let failure = null;
    const items = ctx.cases.map(c => ({ id: String(c.id), revision: c.revision }));
    try {
      for (let i = 0; i < items.length; i += 200) {
        const res = await SP.api("/api/cases/batch", { op, items: items.slice(i, i + 200) });
        results.push(...(Array.isArray(res && res.results) ? res.results : []));
      }
    } catch (err) { failure = err; }
    undo();
    ctx.unpick(results.filter(r => r.ok).map(r => r.id));
    const fresh = await ctx.refresh();
    const byId = new Map(ctx.cases.map(c => [String(c.id), c]));
    const done = results.filter(r => r.ok).length;
    const bad = results.filter(r => !r.ok);
    const list = bad.slice(0, 3).map(r => "「" + caseName(byId.get(String(r.id))) + "」（" + reasonOf(r) + "）").join("、")
      + (bad.length > 3 ? `等 ${bad.length} 张` : "");
    let message, tone;
    if (failure && !results.length) {
      message = failure.status === 0 ? `网络连接中断，${words.verb}结果不确定。已重新读取列表，请核对后再操作。` : failure.message;
      tone = "err";
    } else if (!bad.length && !failure) {
      message = `${words.done} ${done} 张打样单。`;
    } else {
      const rest = failure ? `其余 ${items.length - results.length} 张没有提交成功（${tidy(failure.message)}）。` : "";
      message = (done ? `${words.done} ${done} 张；` : "") + (bad.length ? `${bad.length} 张${words.not}：${list}。` : "") + rest;
      tone = done ? "warn" : "err";
    }
    if (!fresh) message += "列表没有刷新，请稍后重新打开案件台账核对。";
    ctx.lock(false);
    SP.toast(message, tone);
  }
  /** 台账勾选后的批量操作。when(state) 按当前筛选决定是否出现；run(ctx) 执行，
   *  ctx = {cases: 勾选的单, button, state, refresh(), lock(on), unpick(ids)}。以后加批量操作只在这里加一项。 */
  const BATCH_ACTIONS = [
    { key: "delete", label: "删除", icon: "trash", variant: "danger-soft", when: s => s.status !== "deleted",
      run: async ctx => {
        const n = ctx.cases.length;
        const ok = await SP.confirm({ title: `删除 ${n} 张打样单？`, body: "删除后会从列表移走，办理历史和附件都保留，可以在「案件状态 · 已删除」里恢复。",
          okLabel: "删除", detail: nameList(ctx.cases) });
        if (ok) await batchRun(ctx, "delete", { done: "已删除", not: "没有删除", busy: "正在删除…", verb: "删除" });
      } },
    { key: "restore", label: "恢复", icon: "undo", variant: "ghost", when: s => s.status === "deleted",
      run: ctx => batchRun(ctx, "restore", { done: "已恢复", not: "没有恢复", busy: "正在恢复…", verb: "恢复" }) },
  ];

  SP.views.cases = async ({ route, isCurrent }) => {
    SP.crumb("案件台账");
    SP.setTitle(LEDGER_TITLE);
    // 同页改筛选、翻页、前进后退都会再进来：台账还在页面上时不显示加载提示，取到数据后原地更新
    const live = ledger && ledger.root.isConnected ? ledger : null;
    if (!live) ledger = null;
    const stopLoading = live ? () => {} : loadingAfter(isCurrent, "正在读取案件台账…");
    let ov;
    try { ov = await SP.data.overview(); } catch (err) {
      stopLoading();
      if (isCurrent()) {
        ledger = null;
        SP.mount(SP.pageHead({ eyebrow: "工作台", title: LEDGER_TITLE }), failPanel(err));
      }
      return;
    }
    stopLoading();
    if (!isCurrent()) return;
    const cases = ov.cases || [];
    const reminders = ov.reminders || [];
    if (live && live === ledger && live.root.isConnected && (live.data === ov || cases.length)) {
      // 缓存被清过、数据重读了（例如浏览器从往返缓存恢复页面时，核心会清缓存再渲染）：原地换上新数据，筛选和输入都保留
      if (live.data !== ov) live.reload(ov);
      live.sync(route);
      return;
    }
    ledger = null;

    // 08：还没有任何案件（未参与的同事、全新的工作站；QC 不担任案件岗位，签样在签样库里登记）
    if (!cases.length) {
      const title = SP.isAdmin ? LEDGER_TITLE : "尚未参与的案件台账";
      SP.setTitle(title);
      const tip = SP.isAdmin ? "管理员建单时可以只指定经办人，不必担任岗位。" : SP.canCreate ? "创建自己的案件时，需为自己指定其中一个岗位。" : "";
      const foot = SP.canCreate ? [SP.button("新建打样", { iconAfter: "arrowRight", href: SP.url.home({ view: "create", from: listHref() }) })]
        : SP.hasLedger ? [SP.button("查看签样库", { iconAfter: "arrowRight", href: SP.url.home({ view: "stock" }) })] : null;
      SP.mount(
        SP.pageHead({ eyebrow: "工作台", title, subtitle: SP.isAdmin ? "工作站里还没有打样案件。" : SP.says`${myName()}尚未参与任何打样单，台账为空。` }),
        SP.panel({
          title: "案件列表", badge: identity(cases), cls: "ls-panel",
          children: [
            h("div", { class: "fields ls-counts" },
              countBox(SP.isAdmin ? "全部案件" : "我参与的案件", "0 张"),
              countBox("我的待办", "0 张"),
              countBox("到期提醒", reminders.length + " 条")),
            SP.empty({ icon: "folder", title: SP.isAdmin ? "还没有打样案件" : "暂无参与的打样案件",
              text: SP.isAdmin ? "新建第一张打样单后，案件会出现在这里。"
                : SP.isQC ? "QC 不担任案件岗位。签样入库后，可以在「签样库」里登记领用和归还。"
                : "你还没有参与任何打样单。被指定为经办人后，案件会出现在这里。" }),
            tip ? h("div", { class: "relatedline" }, tip) : null,
          ],
          foot,
        }));
      return;
    }

    // 02 / 07：查找、状态、表格、分页
    let all = cases; // 数据重读后原地换掉
    const state = { q: route.q, status: normStatus(route.status), page: route.page };
    const stateHref = changes => listHref({ ...state, ...changes });
    const input = h("input", { type: "search", id: "ls-q", class: "ls-search", placeholder: "案件、客户或款号", value: state.q,
      autocomplete: "off", spellcheck: "false", enterkeyhint: "search", "aria-controls": "ls-results" });
    const radios = STATUSES.map(([value]) => h("input", { type: "radio", name: "ls-status", value, checked: state.status === value }));
    const count = h("span", { class: "ls-count", role: "status", "aria-live": "polite" });
    const results = h("div", { class: "ls-results", id: "ls-results", tabindex: "-1" });
    const createBtn = SP.canCreate ? SP.button("新建打样", { iconAfter: "arrowRight", href: SP.url.home({ view: "create", from: stateHref({}) }) }) : null;

    // 当前环节的叫法：当前页上处在退回后重办环节的单再读一次详情（与待办同一叫法），读到后只改这一格
    const details = new Map(); // 案件 id → 案件详情，只用来定叫法
    const asked = new Set();   // 已经去读的案件；读不到也不重复请求，保留基本叫法
    let stepCells = new Map(); // 当前页：案件 id → {cell, c}
    let gen = 0;               // 数据重读后，作废还没回来的详情
    let self = null;
    const alive = () => self !== null && ledger === self && self.root.isConnected;
    function stepFor(c) {
      const id = String(c.id);
      const cell = h("span", { class: "ls-step" }, stepCell(c, details.get(id)));
      stepCells.set(id, { cell, c });
      return cell;
    }
    function enrichSteps(rows) {
      const need = rows.filter(c => needsDetail(c) && !asked.has(String(c.id)));
      if (!need.length) return;
      need.forEach(c => asked.add(String(c.id)));
      const g = gen;
      eachDetail(need, () => alive() && g === gen, (c, full) => {
        const id = String(c.id);
        details.set(id, full);
        const at = stepCells.get(id);
        if (at && at.cell.isConnected) at.cell.replaceChildren(stepCell(at.c, full));
      });
    }

    // 勾选与批量操作：至少能管理（删除、恢复）一张单时才有勾选列和批量操作栏；不能管理的行勾选框禁用
    const picked = new Set();  // 勾选的案件 id：翻页、查找时保留，换状态筛选时清空
    let manageAny = all.some(SP.canManage);
    let pickAll = null;        // 当前页表头的全选框
    let pageBoxes = [];        // 当前页可勾选的行勾选框
    let working = false;       // 批量操作或单张恢复进行中
    const barCount = h("b", { class: "ls-batchcount", role: "status", "aria-live": "polite" });
    const barActs = BATCH_ACTIONS.map(a => {
      const btn = SP.button(a.label, { variant: a.variant, small: true, icon: a.icon });
      btn.dataset.batch = a.key;
      btn.addEventListener("click", () => runAction(a, btn));
      return { a, btn };
    });
    const clearBtn = SP.button("取消选择", { variant: "link", small: true, class: "ls-batchclear", onClick: () => {
      picked.clear();
      syncPicked();
      (pickAll && !pickAll.disabled ? pickAll : results).focus({ preventScroll: true });
    } });
    const bar = h("div", { class: "ls-batchbar", role: "group", "aria-label": "批量操作", hidden: true },
      barCount, h("div", { class: "ls-batchacts" }, barActs.map(x => x.btn)), clearBtn);
    function pickColumn() {
      pickAll = h("input", { type: "checkbox", class: "ls-pickall", "aria-label": "全选本页" });
      pickAll.addEventListener("change", () => {
        for (const box of pageBoxes) { if (pickAll.checked) picked.add(box.value); else picked.delete(box.value); }
        syncPicked();
      });
      return {
        head: h("label", { class: "ls-pickcell" }, pickAll),
        cell: c => {
          const id = String(c.id);
          const can = SP.canManage(c);
          const box = h("input", { type: "checkbox", class: "ls-pickbox", value: id, checked: can && picked.has(id), disabled: !can,
            "aria-label": "选择「" + caseName(c) + "」", title: can ? null : NO_MANAGE });
          if (can) {
            pageBoxes.push(box);
            box.addEventListener("change", () => { if (box.checked) picked.add(id); else picked.delete(id); syncPicked(); });
          }
          return h("label", { class: ["ls-pickcell", can ? "" : "off"], title: can ? null : NO_MANAGE }, box);
        },
      };
    }
    /** 批量操作栏、全选框和行高亮跟着勾选走 */
    function syncPicked() {
      const n = picked.size;
      bar.hidden = !n || !manageAny;
      barCount.textContent = `已选 ${n} 张`;
      for (const { a, btn } of barActs) {
        btn.hidden = !a.when(state);
        if (!btn.classList.contains("busy")) btn.disabled = working;
      }
      clearBtn.disabled = working;
      for (const btn of results.querySelectorAll("td.ls-c-op button")) if (!btn.classList.contains("busy")) btn.disabled = working;
      for (const box of pageBoxes) {
        box.checked = picked.has(box.value);
        box.disabled = working;
        const tr = box.closest("tr");
        if (tr) tr.classList.toggle("ls-picked", box.checked);
      }
      if (pickAll) {
        const on = pageBoxes.filter(b => b.checked).length;
        pickAll.disabled = working || !pageBoxes.length;
        pickAll.checked = !!pageBoxes.length && on === pageBoxes.length;
        pickAll.indeterminate = on > 0 && on < pageBoxes.length;
      }
    }
    /** 操作后按钮或整行可能已经消失：焦点放回结果区，不丢到页面开头 */
    function keepFocus() {
      const a = document.activeElement;
      if (!a || a === document.body || !a.isConnected || a.closest("[hidden]")) results.focus({ preventScroll: true });
    }
    /** 重新读取列表并原地重绘（保留查找、筛选和页码）；读不到时返回 false */
    async function refresh() {
      SP.data.invalidate();
      let next;
      try { next = await SP.data.overview({ force: true }); } catch (_) { return false; }
      if (alive()) self.reload(next);
      SP.refreshShell();
      return true;
    }
    /** 请求进行中锁住勾选和批量按钮（确认框打开时不锁，取消后焦点能回到原按钮） */
    function lock(on) {
      working = on;
      if (alive()) syncPicked();
    }
    async function runAction(action, btn) {
      if (working) return;
      const chosen = all.filter(c => picked.has(String(c.id)) && SP.canManage(c) && inStatus(c, state.status));
      if (!chosen.length) { picked.clear(); syncPicked(); return; }
      try {
        await action.run({ cases: chosen, button: btn, state: { ...state }, refresh, lock, unpick: ids => ids.forEach(id => picked.delete(String(id))) });
      } finally {
        if (working) lock(false);
        if (alive()) keepFocus();
      }
    }
    /** 「已删除」里单张恢复 */
    async function restoreOne(c, btn) {
      if (working) return;
      working = true;
      syncPicked();
      const undo = SP.busy(btn, "正在恢复…");
      let message, tone;
      try {
        await SP.api(SP.apiPath(c.id) + "/restore", { revision: c.revision });
        picked.delete(String(c.id));
        message = `已恢复「${caseName(c)}」。`;
      } catch (err) {
        tone = "err";
        message = err.status === 0 ? "网络连接中断，恢复结果不确定。已重新读取列表，请核对后再操作。"
          : `没有恢复「${caseName(c)}」：${reasonOf({ status: err.status, error: err.message })}。`;
      }
      undo();
      const fresh = await refresh();
      working = false;
      if (alive()) { syncPicked(); keepFocus(); }
      SP.toast(message + (fresh ? "" : "列表没有刷新，请稍后重新打开案件台账核对。"), tone);
    }
    const restoreCell = c => (SP.canManage(c)
      ? SP.button("恢复", { variant: "ghost", small: true, icon: "undo", ariaLabel: "恢复「" + caseName(c) + "」", onClick: ev => restoreOne(c, ev.currentTarget) })
      : dash());

    function emptyResults() {
      if (state.status === "deleted" && !String(state.q).trim()) {
        return SP.empty({ icon: "trash", title: "没有已删除的打样单",
          text: manageAny ? "删除的打样单会列在这里，办理历史和附件都保留，可以恢复。" : "删除的打样单会列在这里，办理历史和附件都保留。" });
      }
      return SP.empty({ icon: "search", title: "没有符合条件的案件",
        text: "换个关键词，或把案件状态改为「全部」再试。",
        action: SP.button("清除查找条件", { variant: "ghost", small: true, onClick: () => {
          if (state.status) picked.clear();
          Object.assign(state, { q: "", status: "", page: 1 });
          syncControls();
          update({});
          input.focus();
        } }) });
    }
    function renderResults() {
      const list = filterCases(all, state);
      const p = paginate(list, state.page);
      state.page = p.page;
      // 「共 N 张」不含已删除的单；选「已删除」时数已删除的
      const scope = all.filter(c => inStatus(c, state.status === "deleted" ? "deleted" : ""));
      const searching = !!String(state.q).trim();
      count.textContent = state.status === "deleted"
        ? (searching ? `找到 ${list.length} 张 · 已删除 ${scope.length} 张` : `已删除 ${scope.length} 张`)
        : (searching || state.status ? `找到 ${list.length} 张 · 共 ${scope.length} 张` : `共 ${scope.length} 张`);
      const from = stateHref({});
      if (createBtn) createBtn.setAttribute("href", SP.url.home({ view: "create", from }));
      stepCells = new Map();
      pickAll = null;
      pageBoxes = [];
      const restore = state.status === "deleted" && list.some(SP.canManage) ? restoreCell : null;
      results.replaceChildren(...[
        list.length ? ledgerTable(p.rows, { from, terms: searchTerms(state.q), stepFor, pick: manageAny ? pickColumn() : null, restore }) : emptyResults(),
        pager(p, n => stateHref({ page: n }), n => { focusResults = true; update({ page: n }); }),
      ].filter(Boolean));
      syncPicked();
      restoreFocus(results);
      enrichSteps(p.rows);
    }
    function syncControls() {
      if (input.value.trim() !== String(state.q).trim()) input.value = state.q;
      radios.forEach(x => { x.checked = x.value === state.status; });
    }
    let urlTimer = 0;
    function syncUrl() {
      clearTimeout(urlTimer);
      urlTimer = 0;
      SP.setParams({ q: String(state.q).trim() ? state.q : "", status: state.status, page: state.page > 1 ? state.page : "" }, { replace: true });
    }
    function update(changes, { later = false } = {}) {
      // 换状态筛选时清空勾选：可做的批量操作跟着变（删除 ↔ 恢复），也不会对看不到的单动手
      if (changes.status != null && changes.status !== state.status) picked.clear();
      Object.assign(state, changes);
      renderResults();
      if (later) { clearTimeout(urlTimer); urlTimer = setTimeout(syncUrl, 200); } else syncUrl();
    }
    let composing = false;
    input.addEventListener("compositionstart", () => { composing = true; });
    input.addEventListener("compositionend", () => { composing = false; update({ q: input.value, page: 1 }, { later: true }); });
    input.addEventListener("input", ev => { if (composing || ev.isComposing) return; update({ q: input.value, page: 1 }, { later: true }); });
    radios.forEach(r => r.addEventListener("change", () => { if (r.checked) update({ status: r.value, page: 1 }); }));
    // 输入后立刻点进案件时，先把地址补上，浏览器返回也能回到筛选结果
    results.addEventListener("click", () => { if (urlTimer) syncUrl(); }, true);

    const panel = SP.panel({
      title: "案件列表", badge: identity(all), cls: "ls-panel",
      children: [
        h("div", { class: "fields ls-filters" },
          h("div", { class: "field" }, h("label", { class: "flabel", for: "ls-q" }, "查找案件"), input),
          h("fieldset", { class: "field wide ls-status" },
            h("legend", { class: "flabel" }, "案件状态"),
            h("div", { class: "ls-statusrow" },
              h("div", { class: "choice" }, STATUSES.map(([, label], i) => h("label", { class: "radio" }, radios[i], label))),
              count))),
        bar,
        results,
        h("div", { class: "relatedline" }, SP.isAdmin ? "选中一张案件，可查看进度、附件和办理历史；具体办理动作按案件指定的经办人提供。" : "选中一张案件，可查看进度、附件和办理历史。"),
      ],
      foot: createBtn ? [createBtn] : null,
    });
    const ownerBadge = panel.querySelector(".paneltitle .ownerlabel");
    renderResults();
    SP.mount(SP.pageHead({ eyebrow: "工作台", title: LEDGER_TITLE,
      subtitle: SP.isAdmin ? "查看全部打样案件，可按案件、客户或款号查找，也可按办理中、已归档和已删除筛选。" : "按案件、客户或款号找到一张打样单。",
      actions: SP.flow && SP.flow.mapButton ? [SP.flow.mapButton()] : [] }), panel);
    self = {
      root: panel,
      data: ov,
      /** 数据重读后原地换上：身份徽标、计数和表格跟着更新，筛选、页码和输入框不动；勾选里去掉已不在本筛选里的单 */
      reload(next) {
        self.data = next;
        all = next.cases || [];
        manageAny = all.some(SP.canManage);
        const byId = new Map(all.map(c => [String(c.id), c]));
        for (const id of [...picked]) {
          const c = byId.get(id);
          if (!c || !SP.canManage(c) || !inStatus(c, state.status)) picked.delete(id);
        }
        gen += 1;
        details.clear();
        asked.clear();
        if (ownerBadge) ownerBadge.textContent = identity(all);
        const page = state.page;
        renderResults();
        if (state.page !== page) syncUrl(); // 删掉最后一页的单后，地址改成实际页码
      },
      /** 地址变化（返回 / 前进，或自己同步地址后的重绘）时对齐筛选；内容没变就不动 */
      sync(r) {
        const next = { q: r.q, status: normStatus(r.status), page: r.page };
        const sameQ = String(next.q).trim() === String(state.q).trim();
        if (sameQ && next.status === state.status && next.page === state.page) return;
        if (!sameQ) state.q = next.q;
        if (next.status !== state.status) picked.clear();
        state.status = next.status;
        state.page = next.page;
        syncControls();
        renderResults();
        if (state.page !== next.page) syncUrl(); // 页码超出范围时地址改成实际页码
      },
    };
    ledger = self;
    // 地址里的页码超出范围（例如删单后）时改成实际页码
    if (state.page !== route.page) syncUrl();
  };

  /* ---------------- 我的待办（03–06） ---------------- */
  /** 一行里的可办动作按流程顺序排；「更新 Spec / Checklist 版本」这类寄样前的补充动作排在后面 */
  function sortActions(c, acts) {
    const order = (SP.boot.step_orders || {})[SP.versionOf(c)] || SP.boot.step_order || [];
    const at = key => { const i = order.indexOf(SP.stepOfAction(key)); return i < 0 ? order.length : i; };
    const side = key => (/^revise_/.test(key) ? 1 : 0);
    return acts.map((a, i) => ({ a, i }))
      .sort((x, y) => side(x.a.key) - side(y.a.key) || at(x.a.key) - at(y.a.key) || x.i - y.i)
      .map(x => x.a);
  }
  function roleNotes(rows) {
    const out = [];
    // 新版流程（V3）里签样收件入库改由业务部门办理；旧单（V1）仍由采购跟单员入库
    const bizStock = rows.some(c => SP.versionOf(c) >= 3 && SP.rolesOf(c).includes("business"));
    for (const role of heldRoles(rows)) {
      if (role === "business") out.push("同一张单由不同岗位接力办理，轮到你的步骤会出现在这里。" + (bizStock ? "签样登记有效期后，由业务部门签样收件入库。" : ""));
      else if (role === "qa") out.push(SP.says`QA 样判定，以及签样的客户判定、寄回和收件，由${myName()}根据客户反馈登记。`);
      else if (role === "purchase") out.push("已提供 Spec 的案件，在 QA 寄样前仍可更新 Spec 版本；寄样时会记录随样的具体版本。");
      else if (role === "qc") out.push("已入库的签样在「签样库」里登记领用和归还。");
    }
    return out;
  }
  /** 详情补全：按本单办理记录改成退回后的叫法（重新寄送 QA 样、重新交付测试样、重新采购签样），QC 行写出库存 */
  function enrichTodo(rows, refs, isCurrent) {
    const need = rows.filter(c => (c.available_actions || []).some(a => VARIANT_ACTIONS.has(a.key) || QC_ACTIONS.has(a.key)));
    return eachDetail(need, isCurrent, (c, full) => {
      const ref = refs.get(String(c.id));
      if (!ref || !ref.cell.isConnected) return;
      for (const [key, link] of ref.links) {
        const action = (full.available_actions || []).find(a => a.key === key) || (c.available_actions || []).find(a => a.key === key);
        if (action) link.textContent = SP.actionTitle(full, action);
      }
      if (ref.stock) {
        const s = SP.stock(full);
        if (s.done) {
          ref.stock.replaceChildren("在库可领 " + s.available + " 件" + (s.out ? "，借出未还 " + s.out + " 件" : ""),
            ...(s.location ? [" · ", h("span", { class: "ls-nowrap" }, s.location)] : []));
          ref.stock.hidden = false;
        }
      }
    });
  }

  SP.views.todo = async ({ route, isCurrent }) => {
    ledger = null;
    SP.crumb("我的待办");
    SP.setTitle("我的待办");
    const stopLoading = loadingAfter(isCurrent, "正在读取我的待办…");
    let ov;
    try { ov = await SP.data.overview(); } catch (err) {
      stopLoading();
      if (isCurrent()) SP.mount(SP.pageHead({ eyebrow: "工作台", title: "我的待办" }), failPanel(err));
      return;
    }
    stopLoading();
    if (!isCurrent()) return;
    const cases = ov.cases || [];
    // 已删除的单不再出现在待办里（接口也不给它办理动作）
    const current = cases.filter(c => !SP.isDeleted(c));
    const rows = current.filter(c => (c.available_actions || []).length);
    const roles = heldRoles(rows.length ? rows : current);
    const title = "我的待办" + (roles.length ? " · " + roles.map(shortRole).join("、") : "");
    SP.setTitle(title);
    const p = paginate(rows, route.page);
    const from = listHref({ view: "todo", page: p.page });
    const refs = new Map();

    const actionsCell = c => {
      const acts = sortActions(c, c.available_actions || []);
      const links = new Map();
      const items = acts.map((a, i) => {
        const link = h("a", { href: SP.url.case(c.id, { act: a.key, from }), "data-act": a.key }, SP.actionTitle(c, a));
        links.set(a.key, link);
        return h("span", { class: "ls-actitem" }, link, i < acts.length - 1 ? h("span", { class: "ls-sep", "aria-hidden": "true" }, "、") : null);
      });
      const stock = acts.some(a => QC_ACTIONS.has(a.key)) ? h("div", { class: "ls-sub ls-stock", hidden: true }) : null;
      const cell = h("div", { class: "ls-acts" }, h("div", {}, items), stock);
      refs.set(String(c.id), { cell, links, stock });
      return cell;
    };
    const rolesCell = c => {
      const mine = SP.rolesOf(c);
      return h("span", { class: "ls-roles" },
        mine.length ? orderRoles(mine).map(r => SP.badge(SP.roleName(r))) : h("span", { class: "muted" }, "—"),
        isArchived(c) ? SP.badge("已归档", "green") : null);
    };
    const body = rows.length
      ? [cardRows(tableWrap("ls-todo", SP.table({
          caption: "待办案件",
          rows: p.rows,
          rowHref: c => SP.url.case(c.id, { from }),
          columns: [
            { label: "打样案件", cls: "ls-c-title", render: c => h("a", { class: "rowlink", href: SP.url.case(c.id, { from }) }, c.title || "未命名打样单") },
            { label: "款号", cls: "ls-c-style", render: c => c.style || h("span", { class: "muted" }, "—") },
            { label: "我可以办理", cls: "ls-c-acts", render: actionsCell },
            { label: "岗位", cls: "ls-c-role", render: rolesCell },
          ],
        }))),
        pager(p, n => listHref({ view: "todo", page: n }), n => { focusResults = true; SP.setParams({ page: n > 1 ? n : "" }, { replace: true }); }),
        notes(roleNotes(rows))]
      : [SP.empty({ icon: "clipboard", title: "目前没有需要你办理的事项。", text: "轮到你的岗位办理时，案件会出现在这里，左侧「我的待办」也会显示数量。" })];
    const results = h("div", { class: "ls-results", id: "ls-results", tabindex: "-1" }, body);
    SP.mount(
      SP.pageHead({ eyebrow: "工作台", title, subtitle: "同一案件有多项可办时，集中到一行。" }),
      SP.panel({ title: "待办案件", badge: identity(cases), cls: "ls-panel", children: results,
        foot: [SP.button("查看案件台账", { iconAfter: "arrowRight", href: SP.url.home() })] }));
    restoreFocus(results);
    if (rows.length && p.page !== route.page) SP.setParams({ page: p.page > 1 ? p.page : "" }, { replace: true });
    else enrichTodo(p.rows, refs, isCurrent);
  };

  /* ---------------- 到期提醒（54） ---------------- */
  /** 剩余天数：与提醒详情、签样库同一说法（已过期 N 天 / 今天到期 / 还有 N 天）；过期和当天到期标红，提醒期内标琥珀色 */
  const daysText = days => (days < 0 ? "已过期 " + -days + " 天" : days === 0 ? "今天到期" : "还有 " + days + " 天");
  const daysTone = days => (!Number.isFinite(days) ? "" : days <= 0 ? "red" : days <= REMIND_DAYS ? "amber" : "");
  function daysCell(days) {
    if (!Number.isFinite(days)) return h("span", { class: "muted" }, "—");
    return SP.badge(daysText(days), daysTone(days) || "gray");
  }

  SP.views.reminders = async ({ route, isCurrent }) => {
    ledger = null;
    SP.crumb("到期提醒");
    SP.setTitle("到期提醒");
    const head = SP.pageHead({ eyebrow: "工作台", title: "到期提醒", subtitle: "签样有效 1 年、测试有效 2 年（登记有效期时可另定到期日），到期前 45 天提醒本案我方 QA。" });
    const stopLoading = loadingAfter(isCurrent, "正在读取到期提醒…");
    let ov;
    try { ov = await SP.data.overview(); } catch (err) {
      stopLoading();
      if (isCurrent()) SP.mount(head, failPanel(err));
      return;
    }
    stopLoading();
    if (!isCurrent()) return;
    const cases = ov.cases || [];
    const byId = new Map(cases.map(c => [String(c.id), c]));
    // 已删除的单的提醒不显示（服务端也不给），恢复后回来
    const list = (ov.reminders || []).filter(r => !SP.isDeleted(byId.get(String(r.case_id))));
    const today = SP.today();
    const p = paginate(list, route.page);
    const from = listHref({ view: "reminders", page: p.page });
    const kindText = k => KIND_LABEL[k] || "资料";
    const expiryHref = r => SP.url.case(r.case_id, { view: "expiry", kind: r.kind, from });
    const body = list.length
      ? [cardRows(tableWrap("ls-remind", SP.table({
          caption: "到期中的案件",
          rows: p.rows,
          rowHref: expiryHref,
          columns: [
            { label: "打样案件", cls: "ls-c-title", render: r => {
              const c = byId.get(String(r.case_id));
              return [h("a", { class: "rowlink", href: SP.url.case(r.case_id, { from }) }, r.title || (c && c.title) || "打样案件"),
                c && c.style ? h("div", { class: "ls-sub" }, c.style) : null];
            } },
            { label: "类别", cls: "ls-c-kind", render: r => kindText(r.kind) },
            { label: "到期日", cls: "ls-c-date", render: r => SP.fmtDate(r.expires_on) },
            { label: "剩余天数", cls: "ls-c-days", render: r => daysCell(SP.daysBetween(today, SP.fmtDate(r.expires_on))) },
            { label: "操作", cls: "ls-c-op", render: r => h("a", { class: "linkbtn ls-op", href: expiryHref(r),
              "aria-label": "查看提醒：" + (r.title || "打样案件") + " · " + kindText(r.kind) + "到期" }, "查看提醒", SP.icon("arrowRight", "sm")) },
          ],
        })), ["操作"]),
        pager(p, n => listHref({ view: "reminders", page: n }), n => { focusResults = true; SP.setParams({ page: n > 1 ? n : "" }, { replace: true }); }, "条"),
        h("div", { class: "relatedline" }, "点「查看提醒」可核对生效日、到期日和提醒日。")]
      : [SP.empty({ icon: "bell", title: "暂无到期提醒", text: "签样或测试进入到期前 45 天时，会在这里提醒本案我方 QA。" })];
    const results = h("div", { class: "ls-results", id: "ls-results", tabindex: "-1" }, body);
    SP.mount(head, SP.panel({ title: "到期中的案件", badge: identity(cases), cls: "ls-panel", children: results,
      foot: [SP.button("查看案件台账", { iconAfter: "arrowRight", href: SP.url.home() })] }));
    restoreFocus(results);
    if (list.length && p.page !== route.page) SP.setParams({ page: p.page > 1 ? p.page : "" }, { replace: true });
  };

  /* ---------------- 新建打样案件（09） ---------------- */
  // 打开页面时生成一次建单请求编号；提交失败后重交复用同一个，服务端据此避免重复建单。
  // 在本页停留期间，填写的内容和选好的样品图片都留在 createState 里（换页签、浏览器往返后还在）。
  let createState = null;
  const MAX_IMAGES = 20;
  const IMAGE_KIND = "sample_image";
  const maxMb = () => Number(SP.boot.upload_max_mb) || 20;
  function newRequestId() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (_) { /* 非安全上下文 */ }
    try { return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join(""); } catch (_) { /* 极旧浏览器 */ }
    return "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }
  const userLabel = u => {
    const name = u.display_name || u.username || "员工 #" + u.id;
    return u.username && u.username !== name ? name + " · " + u.username : name;
  };
  /** 同一张图（名称 + 大小 + 修改时间相同）不重复加入 */
  const imageKey = f => [f.name, f.size, f.lastModified].join("|");
  /** 选图时就拦下：不是图片、空文件、超过大小、文件名太长（与服务端的校验一致） */
  function imageProblem(file) {
    if (!SP.isImage(file.name)) return "不是 JPG、PNG 或 WEBP 图片";
    if (!file.size) return "是空文件";
    if (file.size > maxMb() * 1048576) return `有 ${SP.fileSize(file.size)}，超过 ${maxMb()} MB`;
    if (file.name.length > 200) return "文件名太长（最多 200 字）";
    return "";
  }
  /** 释放缩略图占用的内存；文件仍留在 createState 里，回到新建页时重新生成 */
  function releasePreviews(images) {
    for (const img of images || []) if (img.url) { URL.revokeObjectURL(img.url); img.url = ""; }
  }
  document.addEventListener("sp:mounted", ev => {
    const r = ev.detail && ev.detail.route;
    if (createState && !(r && !r.caseId && r.view === "create")) releasePreviews(createState.images);
  });
  /** 建单成功后按顺序上传样品图片，用每次返回的版本号接着传；返回没有传上去的张数。onStep(第几张, 共几张) */
  async function uploadImages(created, images, onStep) {
    let revision = created.revision;
    let failed = 0;
    const send = (file, rev) => {
      const body = new FormData();
      body.set("revision", String(rev));
      body.set("kind", IMAGE_KIND);
      body.set("file", file);
      return SP.api(SP.apiPath(created.id) + "/files", body);
    };
    for (let i = 0; i < images.length; i++) {
      onStep(i + 1, images.length);
      try {
        let res;
        try { res = await send(images[i].file, revision); } catch (err) {
          if (err.status !== 409) throw err;
          // 单据刚被更新（例如上一张网络中断、其实已传上去）：读最新版本号再传一次
          const fresh = await SP.api(SP.apiPath(created.id));
          revision = fresh.case.revision;
          res = await send(images[i].file, revision);
        }
        revision = res.case.revision;
      } catch (err) {
        failed += 1;
        // 没有权限或单据已不在（403 / 404）时后面的也传不上，不再尝试
        if (err.status === 403 || err.status === 404) { failed += images.length - i - 1; break; }
      }
    }
    return failed;
  }
  /** 上传图片途中离开页面会中断上传：先让浏览器确认一次 */
  const holdPage = ev => { ev.preventDefault(); ev.returnValue = ""; };

  SP.views.create = async ({ route, isCurrent }) => {
    ledger = null;
    const back = route.from || (SP.isQC ? SP.url.home({ view: "stock" }) : SP.url.home());
    SP.crumb(SP.isQC ? { label: "签样库", href: back } : { label: "案件台账", href: back }, "新建打样案件");
    SP.setTitle("新建打样案件");
    // QC 和没有对应部门的同事不能建单：直接打开新建地址时说明原因，给返回入口
    if (!SP.canCreate) {
      SP.mount(
        SP.pageHead({ eyebrow: "工作台", title: "新建打样案件" }),
        SP.panel({ cls: "ls-panel", children: SP.empty({ icon: "folder", title: "你不能新建打样单",
          text: SP.isQC ? "QC 不担任案件岗位：签样入库后，在「签样库」里登记领用和归还。"
            : "新建打样单时要担任业务部门、我方 QA 或采购跟单员其中一个岗位。如需建单，请管理员在用户管理里为你设置部门。",
          action: SP.button(SP.isQC ? "返回签样库" : "返回案件台账", { variant: "ghost", icon: "arrowLeft", href: back }) }) }));
      return;
    }
    const stopLoading = loadingAfter(isCurrent, "正在准备表单…");
    let cases = [];
    try { cases = (await SP.data.overview()).cases || []; } catch (_) { /* 只影响右上角身份，表单照常可用 */ }
    stopLoading();
    if (!isCurrent()) return;
    if (!createState) createState = { requestId: newRequestId(), values: {}, images: [] };
    const saved = createState.values;
    const images = createState.images;
    const roleKeys = SP.roleOrder();
    let submitting = false;

    const errorBox = h("div", { class: "formerror", role: "alert", tabindex: "-1", hidden: true });
    const controls = new Map(); // key → {wrap, control, err, hint}
    const roleErr = h("div", { class: "ferror", id: "ls-roles-err", hidden: true });
    const remember = (key, control) => control.addEventListener(control.tagName === "SELECT" ? "change" : "input", () => {
      saved[key] = control.value;
      if (key.startsWith("role_")) recheckRoles();
      else {
        const f = controls.get(key);
        if (f && f.wrap.classList.contains("invalid") && control.value.trim()) clearError(key);
      }
      if (key.startsWith("role_") && !roleErr.hidden && selfAssigned()) hideRoleError();
      // 前端校验标红的内容都改好后，顶部汇总也收起（服务端的提示保留，例如重复建单的说明）
      if (!errorBox.hidden && errorBox.dataset.kind === "check" && roleErr.hidden && ![...controls.values()].some(x => x.wrap.classList.contains("invalid"))) {
        errorBox.hidden = true;
        errorBox.replaceChildren();
      }
    });
    function field(key, label, control, { optional = false, cls, hint } = {}) {
      const id = "ls-" + key;
      control.id = id;
      const err = h("div", { class: "ferror", id: id + "-err", hidden: true });
      const tip = hint ? h("p", { class: "fhint", id: id + "-hint" }, hint) : null;
      const wrap = h("div", { class: ["field", cls] },
        h("label", { class: "flabel", for: id }, label, optional ? h("span", { class: "opt" }, "（选填）") : null), control, tip, err);
      controls.set(key, { wrap, control, err, hint: tip });
      if (saved[key] != null) control.value = saved[key];
      remember(key, control);
      describe(key);
      return wrap;
    }
    /** aria-describedby：字段提示；岗位出错时加岗位总提示和原因；字段出错时加错误 */
    function describe(key) {
      const f = controls.get(key);
      const ids = [];
      if (f.hint) ids.push(f.hint.id);
      if (key.startsWith("role_") && !roleErr.hidden) ids.push("ls-roles-hint", "ls-roles-err");
      if (!f.err.hidden) ids.push(f.err.id);
      if (ids.length) f.control.setAttribute("aria-describedby", ids.join(" "));
      else f.control.removeAttribute("aria-describedby");
    }
    const text = (key, max, required) => h("input", { type: "text", name: key, maxlength: max, autocomplete: "off", required });
    const fTitle = field("title", "打样名称", text("title", 160, true), { cls: "wide" });
    const fCustomer = field("customer", "客户", text("customer", 160), { optional: true });
    const fStyle = field("style", "款号", text("style", 160), { optional: true });

    /* ----- 样品图片（选填）：先在本地挑好，建单成功后再按顺序上传 ----- */
    const imgInput = h("input", { type: "file", multiple: true, accept: SP.imageAccept(), class: "visually-hidden", tabindex: "-1", "aria-hidden": "true" });
    const imgBtn = SP.button("选择图片", { variant: "ghost", icon: "image" });
    imgBtn.id = "ls-images";
    imgBtn.setAttribute("aria-describedby", "ls-images-hint ls-images-note");
    const imgCount = h("span", { class: "ls-imgcount" });
    const imgNote = h("div", { class: "ls-imgnote", id: "ls-images-note", role: "status", "aria-live": "polite" });
    const thumbs = h("ul", { class: "ls-thumbs", "aria-label": "已选的样品图片" });
    const fImages = h("div", { class: "field wide ls-images", role: "group", "aria-labelledby": "ls-images-label" },
      h("span", { class: "flabel", id: "ls-images-label" }, "样品图片", h("span", { class: "opt" }, "（选填）")),
      h("div", { class: "ls-imgbar" }, imgBtn, imgCount, imgInput),
      h("p", { class: "fhint", id: "ls-images-hint" }, `可一次选多张，支持 JPG、PNG、WEBP，单张不超过 ${maxMb()} MB。不传也能创建。`),
      imgNote,
      thumbs);
    imgBtn.addEventListener("click", () => { if (!submitting) imgInput.click(); });
    imgInput.addEventListener("change", () => {
      addImages([...(imgInput.files || [])]);
      imgInput.value = ""; // 同一张移除后还能再选
    });
    /** 选图时没加入的文件和原因；count 是没加入的文件数（超出上限的几张合成一行说明） */
    function setNote(lines, count = lines.length) {
      if (!lines.length) { imgNote.replaceChildren(); return; }
      imgNote.replaceChildren(SP.icon("alert", "sm"), h("div", {},
        h("b", {}, count === 1 ? "这个文件没有加入：" : `有 ${count} 个文件没有加入：`),
        h("ul", {}, lines.map(t => h("li", {}, t)))));
    }
    function addImages(files) {
      if (!files.length) return;
      const skipped = [];
      const over = [];
      for (const file of files) {
        const problem = imageProblem(file);
        if (problem) { skipped.push(`「${file.name}」${problem}。`); continue; }
        const key = imageKey(file);
        if (images.some(x => x.key === key)) { skipped.push(`「${file.name}」已经选过了。`); continue; }
        if (images.length >= MAX_IMAGES) { over.push(file.name); continue; }
        images.push({ key, file, url: "" });
      }
      const count = skipped.length + over.length;
      if (over.length) skipped.push(`最多 ${MAX_IMAGES} 张，「${over[0]}」` + (over.length > 1 ? `等 ${over.length} 张` : "") + "超出了。");
      setNote(skipped, count);
      renderThumbs();
    }
    function removeImage(img) {
      if (submitting) return;
      const i = images.indexOf(img);
      if (i < 0) return;
      if (img.url) URL.revokeObjectURL(img.url);
      images.splice(i, 1);
      setNote([]);
      renderThumbs();
      // 焦点移到下一张（没有就上一张）的「移除」；一张都不剩时回到「选择图片」
      const dels = thumbs.querySelectorAll(".ls-thumbdel");
      (dels[Math.min(i, dels.length - 1)] || imgBtn).focus();
    }
    function thumb(img) {
      if (!img.url) img.url = URL.createObjectURL(img.file);
      const name = img.file.name;
      const pic = h("img", { src: img.url, alt: "", decoding: "async" });
      const view = h("button", { type: "button", class: "ls-thumbimg", "aria-label": "查看大图：" + name, title: "查看大图" }, pic);
      pic.addEventListener("error", () => view.classList.add("broken"), { once: true });
      view.addEventListener("click", () => lightbox(img.url, name, view));
      const del = h("button", { type: "button", class: "linkbtn ls-thumbdel", "aria-label": "移除 " + name, disabled: submitting }, SP.icon("x", "sm"), "移除");
      del.addEventListener("click", () => removeImage(img));
      return h("li", { class: "ls-thumb" }, view,
        h("div", { class: "ls-thumbmeta" }, h("span", { class: "ls-thumbname", title: name }, name), h("span", { class: "ls-thumbsize" }, SP.fileSize(img.file.size))),
        del);
    }
    function renderThumbs() {
      thumbs.replaceChildren(...images.map(thumb));
      thumbs.hidden = !images.length;
      imgCount.textContent = images.length ? `已选 ${images.length} 张` + (images.length >= MAX_IMAGES ? `，已到上限 ${MAX_IMAGES} 张` : "") : "";
      imgBtn.disabled = submitting || images.length >= MAX_IMAGES;
    }
    function lockImages(on) {
      imgBtn.disabled = on || images.length >= MAX_IMAGES;
      for (const b of thumbs.querySelectorAll(".ls-thumbdel")) b.disabled = on;
    }
    renderThumbs();

    /* ----- 三个岗位：每个下拉只列本部门的同事 ----- */
    const roleFields = roleKeys.map(role => {
      const key = "role_" + role;
      const pool = SP.candidates(role);
      const select = h("select", { name: key, required: true, disabled: !pool.length },
        h("option", { value: "" }, pool.length ? "请选择经办人" : "该部门还没有可选的同事"),
        pool.map(u => h("option", { value: String(u.id) }, userLabel(u))));
      // 没有保存过的选择时：业务部门默认选自己（在本部门名单里时）；某岗位只有一位候选人时自动选上
      if (saved[key] == null) {
        if (role === "business" && pool.some(u => String(u.id) === SP.userId)) select.value = SP.userId;
        else if (pool.length === 1) select.value = String(pool[0].id);
      }
      return field(key, SP.roleName(role), select, { hint: pool.length ? null : "请管理员在用户管理里为同事设置部门。" });
    });
    const roleHint = SP.isAdmin ? "管理员可以为同事建单，不必担任岗位。每个岗位只列本部门的同事。" : "请为自己指定其中一个岗位。每个岗位只列本部门的同事。";
    const roleHead = h("div", { class: "wide ls-rolehead" },
      h("div", { class: "smallh" }, "岗位经办人"), h("p", { class: "fhint", id: "ls-roles-hint" }, roleHint), roleErr);
    const qcNote = h("p", { class: "wide ls-qcnote" }, SP.icon("info", "sm"), h("span", {}, "QC 不用指定：签样入库后，QC 在「签样库」里登记领用和归还。"));
    const submit = SP.button("创建案件", { iconAfter: "arrowRight", type: "submit" });
    const progress = h("p", { class: "ls-upprogress", role: "status", "aria-live": "polite" });
    const form = h("form", { class: "ls-create", novalidate: true, "aria-labelledby": "sp-title" },
      errorBox,
      h("div", { class: "fields" }, fTitle, fCustomer, fStyle, fImages, roleHead, roleFields, qcNote),
      h("div", { class: "relatedline" }, "案件建好后，业务经办人先登记采购发来的打样通知。"),
      progress,
      h("div", { class: "actions" },
        SP.button("返回案件台账", { variant: "ghost", icon: "arrowLeft", href: back, class: "spacer" }),
        submit));

    const val = key => String(controls.get(key).control.value || "");
    function roleValues() {
      const out = {};
      for (const role of roleKeys) out[role] = val("role_" + role) ? Number(val("role_" + role)) : null;
      return out;
    }
    function selfAssigned() { return Object.values(roleValues()).some(v => v != null && String(v) === SP.userId); }
    const DUP = "同一个人不能同时担任两个岗位。";
    /** 选了同一个人的岗位（部门名单本来不重叠，仍要拦下；服务端也校验） */
    function duplicateRoles() {
      const seen = new Map();
      for (const role of roleKeys) { const v = val("role_" + role); if (v) seen.set(v, (seen.get(v) || 0) + 1); }
      return roleKeys.filter(role => (seen.get(val("role_" + role)) || 0) > 1);
    }
    /** 改了某个岗位后重新核对已标红的岗位：选好了、不再重复的收起，仍重复的保留 */
    function recheckRoles() {
      const dup = new Set(duplicateRoles());
      for (const role of roleKeys) {
        const key = "role_" + role;
        if (!controls.get(key).wrap.classList.contains("invalid")) continue;
        if (dup.has(role)) setError(key, DUP);
        else if (val(key)) clearError(key);
      }
    }
    function setError(key, message) {
      const f = controls.get(key);
      f.err.replaceChildren(SP.icon("alert", "sm"), message);
      f.err.hidden = false;
      f.wrap.classList.add("invalid");
      f.control.setAttribute("aria-invalid", "true");
      describe(key);
    }
    function clearError(key) {
      const f = controls.get(key);
      f.err.hidden = true;
      f.err.replaceChildren();
      f.wrap.classList.remove("invalid");
      f.control.removeAttribute("aria-invalid");
      describe(key);
    }
    function showRoleError(message) {
      roleErr.replaceChildren(SP.icon("alert", "sm"), message);
      roleErr.hidden = false;
      for (const role of roleKeys) describe("role_" + role);
    }
    function hideRoleError() {
      roleErr.hidden = true;
      roleErr.replaceChildren();
      for (const role of roleKeys) describe("role_" + role);
    }
    function showTop(message, kind = "server") {
      errorBox.replaceChildren(SP.icon("alert", "sm"), h("div", {}, message));
      errorBox.dataset.kind = kind;
      errorBox.hidden = false;
    }
    function clearAll() {
      for (const key of controls.keys()) clearError(key);
      hideRoleError();
      errorBox.hidden = true;
      errorBox.replaceChildren();
    }
    function focusFirstInvalid() {
      // 没有候选人的岗位下拉是禁用的，拿不到焦点：跳过它；都拿不到时焦点给顶部汇总
      const marked = [...controls.values()].filter(f => f.wrap.classList.contains("invalid"));
      const first = marked.find(f => !f.control.disabled);
      const roleSelect = roleKeys.map(role => controls.get("role_" + role).control).find(s => !s.disabled);
      if (first) first.control.focus();
      else if (!marked.length && !roleErr.hidden && roleSelect) roleSelect.focus();
      else errorBox.focus();
    }
    function validate() {
      const problems = [];
      if (!val("title").trim()) { setError("title", "请填写打样名称。"); problems.push("打样名称"); }
      for (const role of roleKeys) {
        const key = "role_" + role;
        if (!SP.candidates(role).length) {
          setError(key, joinText(SP.roleName(role), "还没有可选的同事，暂时不能新建。"));
          problems.push(SP.roleName(role));
        } else if (!val(key)) { setError(key, joinText("请选择", SP.roleName(role), "的经办人。")); problems.push(SP.roleName(role)); }
      }
      const dup = duplicateRoles();
      if (dup.length) {
        for (const role of dup) setError("role_" + role, DUP);
        problems.push("同一个人担任了两个岗位");
      }
      if (!SP.isAdmin && !problems.some(p => p !== "打样名称") && !selfAssigned()) {
        showRoleError("创建人须担任本单的一个岗位，请把其中一个岗位选为自己（" + myName() + "）。");
        problems.push("为自己指定一个岗位");
      }
      if (problems.length) showTop("还有 " + problems.length + " 处需要" + (dup.length ? "补充或修改" : "补充") + "：" + problems.join("、") + "。", "check");
      return !problems.length;
    }
    function setBusy(on, label = "正在创建…") {
      submit.disabled = on;
      submit.classList.toggle("busy", on);
      if (on) submit.replaceChildren(label);
      else submit.replaceChildren("创建案件", SP.icon("arrowRight", "sm"));
      form.setAttribute("aria-busy", on ? "true" : "false");
    }
    function showServerError(err) {
      const msg = (err && err.message) || "暂时无法创建，请稍后重试。";
      if (err && err.status === 0) {
        showTop("网络连接中断，建单结果不确定。可以直接再点「创建案件」：同一张表单重交不会重复建单；也可以先到案件台账核对。");
      } else if (err && err.status === 409) {
        showTop(msg.replace(/[。.]?\s*$/, "。") + "之前的提交已经建成一张打样单，请先到案件台账核对，避免重复建单；如确需再建一张，请刷新本页后重新填写。");
      } else if (err && err.status === 403) {
        showTop(msg);
        showRoleError(msg);
      } else {
        showTop(msg);
        // 「采购跟单员只能从采购部门的同事里选…」这类提示标到对应的岗位下拉上
        const roleHit = roleKeys.find(role => msg.startsWith(SP.roleName(role)));
        if (/名称/.test(msg)) setError("title", msg);
        else if (/客户/.test(msg)) setError("customer", msg);
        else if (/款号/.test(msg)) setError("style", msg);
        else if (roleHit) setError("role_" + roleHit, msg);
        else if (/岗位|经办人|员工|同事|部门/.test(msg)) showRoleError(msg);
      }
      focusFirstInvalid();
    }
    form.addEventListener("submit", async ev => {
      ev.preventDefault();
      if (submitting) return;
      clearAll();
      if (!validate()) { focusFirstInvalid(); return; }
      const payload = { title: val("title").trim(), customer: val("customer").trim(), style: val("style").trim(), roles: roleValues() };
      submitting = true;
      setBusy(true);
      lockImages(true);
      let created;
      try {
        const res = await SP.api("/api/cases", { ...payload, request_id: createState.requestId });
        created = res && res.case;
        if (!created || !created.id) throw Object.assign(new Error("没有收到新案件编号，请到案件台账核对是否已建成。"), { status: -1 });
      } catch (err) {
        submitting = false;
        setBusy(false);
        lockImages(false);
        showServerError(err);
        return;
      }
      SP.data.invalidate();
      // 图片只在建单成功后上传；有图片没传上去也照样进入案件页，提示到「附件」里补传
      const chosen = images.slice();
      let failed = 0;
      if (chosen.length) {
        window.addEventListener("beforeunload", holdPage);
        failed = await uploadImages(created, chosen, (i, n) => {
          setBusy(true, `正在上传图片 ${i}/${n}…`);
          progress.textContent = `打样单已建好，正在上传图片 ${i}/${n}，请不要关闭页面。`;
        });
        window.removeEventListener("beforeunload", holdPage);
      }
      releasePreviews(chosen);
      createState = null;
      if (!chosen.length) SP.flash("已新建打样单「" + payload.title + "」，下一步由业务经办人登记打样通知。");
      else if (!failed) SP.flash(`已新建打样单「${payload.title}」，并上传了 ${chosen.length} 张样品图片。下一步由业务经办人登记打样通知。`);
      else SP.flash(`打样单已建好，但有 ${failed} 张图片没有上传成功，可以在「附件」里补传。`, "warn");
      SP.go(SP.url.case(created.id, { from: back }));
    });

    SP.mount(
      SP.pageHead({ eyebrow: "工作台", title: "新建打样案件", subtitle: "先填写样品资料，再指定" + cnCount(roleKeys.length) + "个岗位的经办人。" }),
      SP.panel({ title: "样品与岗位", badge: identity(cases), cls: "ls-panel", children: form }));
  };

  /* ---------------- 签样库（所有人都能看；QC 和管理员登记领用、归还） ---------------- */
  const STOCK_MODES = [["", "签样"], ["loans", "全部借还流水"]];
  const STOCK_STATES = [["", "全部"], ["in", "在库"], ["out", "已借出"]];
  const normStockState = s => (s === "in" || s === "out" ? s : "");
  const FLOW_KINDS = [["", "全部"], ["borrow", "领用"], ["return", "归还"]];
  const normFlowKind = s => (s === "borrow" || s === "return" ? s : "");
  const STOCK_ACTS = { borrow: { label: "登记领用", icon: "box" }, return: { label: "登记归还", icon: "undo" } };
  const LOAN_COLS = ["领取人", "数量", "用途 / 备注", "领取时间", "归还时间", "归还说明"];
  const EXPIRY_KINDS = [["sample", "签样"], ["test", "测试"]];
  const stockOpen = new Set(); // 展开了借还记录的签样（案件 id）：换筛选、翻页后仍展开
  const qtyText = n => (n != null && n !== "" ? n + " 件" : "");
  /** 借出未还的件数：接口给 lent；没有时按借还记录算 */
  function lentOf(item) {
    const n = Number(item.lent);
    if (item.lent != null && item.lent !== "" && Number.isFinite(n)) return n;
    return (item.loans || []).filter(l => !l.returned_on).reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  }
  /** 本轮签样的批号 [{batch, quantity}]：新单一组；第二轮走查前分两批采购的旧单两组，逐条列出、不合并 */
  const batchesOf = item => (item.batches || []).filter(b => b && (b.batch || (b.quantity != null && b.quantity !== "")));
  const batchLine = b => [b.batch || "未填批号", qtyText(b.quantity)].filter(Boolean).join(" · ");
  /** 有效期 {date, days, tone}：tone 为 red（已过期或今天到期）、amber（45 天内到期）或 ""；没登记时 date 为空 */
  function expiryOf(item, kind, today) {
    const raw = (item.expiries || {})[kind];
    const date = raw ? SP.fmtDate(raw) : "";
    const days = /^\d{4}-\d{2}-\d{2}$/.test(date) ? SP.daysBetween(today, date) : NaN;
    return { date, days, tone: daysTone(days) };
  }
  /** 即将到期：签样或测试有效期 45 天内到期，或已过期 */
  const soonOf = (item, today) => EXPIRY_KINDS.some(([kind]) => expiryOf(item, kind, today).tone);
  const loanTime = (at, on) => (at ? SP.fmtDateTime(at) : on ? SP.fmtDate(on) : "—");
  /** 排序用的时间：有具体时间用时间；旧记录只有日期，按当天零点算（同一天里排在有具体时间的记录后面） */
  function loanStamp(at, on) {
    const t = at ? Date.parse(at) : NaN;
    if (Number.isFinite(t)) return t;
    const d = on ? Date.parse(SP.fmtDate(on) + "T00:00:00+08:00") : NaN;
    return Number.isFinite(d) ? d : 0;
  }
  /** 全部借还流水：每笔领用、每次归还各一条，新的在前；同一笔先列归还、再列领用 */
  function loanEvents(items) {
    const out = [];
    items.forEach((item, order) => {
      for (const loan of item.loans || []) {
        out.push({ item, loan, order, kind: "borrow", at: loan.borrowed_at, on: loan.borrowed_on, stamp: loanStamp(loan.borrowed_at, loan.borrowed_on) });
        if (loan.returned_on || loan.returned_at) {
          out.push({ item, loan, order, kind: "return", at: loan.returned_at, on: loan.returned_on, stamp: loanStamp(loan.returned_at, loan.returned_on) });
        }
      }
    });
    const seq = loan => Number(loan.id) || 0;
    return out.sort((a, b) => b.stamp - a.stamp || a.order - b.order || seq(b.loan) - seq(a.loan)
      || (a.kind === b.kind ? 0 : a.kind === "return" ? -1 : 1));
  }
  /** 查找：每个关键词都要在某一项里出现（案件名、款号、客户、批号；借还流水另加领取人） */
  function hit(values, terms) {
    if (!terms.length) return true;
    const hay = values.map(x => String(x || "").toLowerCase());
    return terms.every(t => hay.some(x => x.includes(t)));
  }
  const itemWords = item => [item.title, item.style, item.customer, ...batchesOf(item).map(b => b.batch)];
  /** 借还记录（新的在前）：领取人、数量、用途 / 备注、领取时间、归还时间（未还写琥珀色「未归还」）、归还说明 */
  function loanTable(item) {
    const loans = [...(item.loans || [])].reverse();
    return h("div", { class: "ls-loanwrap" }, h("table", { class: "ls-loans" },
      h("caption", { class: "visually-hidden" }, "借还记录：" + caseName(item)),
      h("thead", {}, h("tr", {}, LOAN_COLS.map(label => h("th", { scope: "col" }, label)))),
      h("tbody", {}, loans.map(l => h("tr", {},
        h("td", { "data-label": "领取人" }, l.borrower || "—"),
        h("td", { "data-label": "数量", class: "ls-nowrap" }, qtyText(l.quantity) || "—"),
        h("td", { "data-label": "用途 / 备注" }, l.purpose || "—"),
        h("td", { "data-label": "领取时间", class: "ls-nowrap" }, loanTime(l.borrowed_at, l.borrowed_on)),
        h("td", { "data-label": "归还时间", class: "ls-nowrap" }, l.returned_on || l.returned_at ? loanTime(l.returned_at, l.returned_on) : SP.badge("未归还", "amber")),
        h("td", { "data-label": "归还说明" }, l.result || "—"))))));
  }

  SP.views.stock = async ({ route, isCurrent }) => {
    ledger = null;
    SP.crumb("签样库");
    SP.setTitle("签样库");
    const subtitle = SP.isQC ? "全部案件里已入库的签样。在这里登记领用和归还，记录会写进对应案件的办理历史。"
      : SP.canRegisterLoans ? "全部案件里已入库的签样、有效期和借还记录。管理员也可以在这里登记领用和归还，记录会写进对应案件的办理历史。"
      : "全部案件里已入库的签样、有效期和借还记录。领用和归还由 QC 或管理员登记。";
    const head = () => SP.pageHead({ eyebrow: "工作台", title: "签样库", subtitle });
    const noAccess = () => SP.panel({ cls: "ls-panel", children: SP.empty({ icon: "box", title: "暂时不能查看签样库",
      text: "需要查看某张单的签样和领用记录时，可以打开案件，看「签样台账」页签。",
      action: SP.button("返回案件台账", { variant: "ghost", icon: "arrowLeft", href: SP.url.home() }) }) });
    if (!SP.hasLedger) { SP.mount(head(), noAccess()); return; }
    const stopLoading = loadingAfter(isCurrent, "正在读取签样库…");
    let data, ov;
    try {
      // 右上角的身份要用案件列表（导航计数读的是同一份，走缓存）；读不到也不影响签样库
      [data, ov] = await Promise.all([SP.data.ledger(), SP.data.overview().catch(() => null)]);
    } catch (err) {
      stopLoading();
      if (isCurrent()) SP.mount(head(), err.status === 403 ? noAccess() : failPanel(err));
      return;
    }
    stopLoading();
    if (!isCurrent()) return;
    const items = (data && data.items) || [];
    const badge = ov ? identity(ov.cases || []) : (SP.isAdmin ? "管理员" : SP.isQC ? "QC" : "内部员工") + " · " + myName();

    if (!items.length) {
      SP.mount(head(), SP.panel({ title: "已入库签样", badge, cls: "ls-panel",
        children: SP.empty({ icon: "box", title: "还没有已入库的签样", text: "签样收件入库后会出现在这里。" }) }));
      return;
    }

    const today = SP.today();
    const events = loanEvents(items);
    // 登记按钮只给接口给了表单的人（QC 和管理员）；其他人没有「操作」列
    const canAct = SP.canRegisterLoans || items.some(it => (it.actions || []).some(a => STOCK_ACTS[a.key]));
    const params = route.params;
    const state = { show: params.get("show") === "loans" ? "loans" : "", q: route.q, filter: normStockState(route.status),
      soon: params.get("soon") === "1", kind: normFlowKind(params.get("kind")), page: route.page };
    const isFlow = () => state.show === "loans";
    /** 列表地址：只带当前视图用得到的参数（也是登记表单和案件页的返回地址） */
    function stateHref(changes = {}) {
      const s = { ...state, ...changes };
      const flow = s.show === "loans";
      return SP.url.home({ view: "stock", show: flow ? "loans" : "", q: String(s.q || "").trim() ? s.q : "",
        status: flow ? "" : s.filter, soon: !flow && s.soon ? "1" : "", kind: flow ? s.kind : "", page: s.page > 1 ? s.page : "" });
    }

    /* ----- 视图切换（签样 / 全部借还流水）、查找和筛选 ----- */
    const modeLinks = STOCK_MODES.map(([value, label]) => {
      const n = value === "loans" ? events.length : items.length;
      const link = h("a", { href: stateHref({ show: value, page: 1 }), dataset: { show: value } },
        label, h("span", { class: "ls-tabn", "aria-hidden": "true" }, String(n)), h("span", { class: "visually-hidden" }, `（${n} ${value ? "条" : "份"}）`));
      link.addEventListener("click", ev => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
        ev.preventDefault();
        if (state.show !== value) update({ show: value, page: 1 });
      });
      return link;
    });
    const modeNav = h("nav", { class: "detailnav ls-stocknav", "aria-label": "签样库内容" }, modeLinks);
    const input = h("input", { type: "search", id: "ls-sq", class: "ls-search", value: state.q,
      autocomplete: "off", spellcheck: "false", enterkeyhint: "search", "aria-controls": "ls-sresults" });
    const count = h("span", { class: "ls-count", role: "status", "aria-live": "polite" });
    const results = h("div", { class: "ls-results", id: "ls-sresults", tabindex: "-1" });
    const tip = h("div", { class: "relatedline" });
    const stateRadios = STOCK_STATES.map(([value]) => h("input", { type: "radio", name: "ls-sstate", value, checked: state.filter === value }));
    const soonBox = h("input", { type: "checkbox", name: "ls-ssoon", checked: state.soon });
    const kindRadios = FLOW_KINDS.map(([value]) => h("input", { type: "radio", name: "ls-skind", value, checked: state.kind === value }));
    const itemRow = h("div", { class: "ls-statusrow" },
      h("div", { class: "ls-filterset" },
        h("div", { class: "choice", role: "radiogroup", "aria-label": "状态" }, STOCK_STATES.map(([, label], i) => h("label", { class: "radio" }, stateRadios[i], label))),
        h("span", { class: "ls-choicesep", "aria-hidden": "true" }),
        h("label", { class: "radio warn ls-soonpick", title: "签样或测试有效期 45 天内到期，或已过期" }, soonBox, "即将到期",
          h("span", { class: "visually-hidden" }, "（签样或测试有效期 45 天内到期，或已过期）"))));
    const flowRow = h("div", { class: "ls-statusrow" },
      h("div", { class: "choice", role: "radiogroup", "aria-label": "类型" }, FLOW_KINDS.map(([, label], i) => h("label", { class: "radio" }, kindRadios[i], label))));
    const itemFilters = h("fieldset", { class: "field wide ls-status" }, h("legend", { class: "flabel" }, "筛选"), itemRow);
    const flowFilters = h("fieldset", { class: "field wide ls-status" }, h("legend", { class: "flabel" }, "类型"), flowRow);

    /* ----- 签样表格 ----- */
    const cols = [["打样案件", "ls-c-title"], ["款号", "ls-c-style"], ["客户", "ls-c-cust"], ["轮次", "ls-c-round"], ["批号", "ls-c-batch"],
      ["在库 / 总数", "ls-c-qty"], ["有效期", "ls-c-exp"], ["状态", "ls-c-state"], ...(canAct ? [["操作", "ls-c-op"]] : [])];
    /** 案件名称：本人能打开这张案件时链接到案件页（带上返回地址），否则只是文字 */
    const nameNode = (item, from) => (item.can_open
      ? h("a", { class: "rowlink", href: SP.url.case(item.id, { from }) }, caseName(item))
      : h("span", { class: "ls-stockname" }, caseName(item)));
    /** 有效期：签样、测试各一行；45 天内到期标琥珀色、已过期（含今天到期）标红，下面写剩余天数；没登记写「—」 */
    function expiryCell(item) {
      const list = EXPIRY_KINDS.map(([kind, label]) => ({ label, ...expiryOf(item, kind, today) }));
      if (!list.some(e => e.date)) return dash();
      return h("div", { class: "ls-exps" }, list.map(e => h("div", { class: ["ls-exp", e.tone && "is-" + e.tone] },
        h("span", { class: "ls-explabel" }, e.label),
        e.date ? (e.tone ? SP.badge(e.date, e.tone) : h("span", { class: "ls-expdate" }, e.date)) : dash(),
        e.tone ? h("span", { class: "ls-expnote" }, daysText(e.days)) : null)));
    }
    /** 在库数 / 总数（可领用 / 入库数），下面小字写存放位置 */
    function qtyCell(item) {
      const stock = item.stock || {};
      const available = Number(item.available) || 0;
      const total = stock.quantity != null && stock.quantity !== "" ? stock.quantity : null;
      // 包一层：窄屏卡片里单元格是横排的，数量和存放位置仍上下排
      return h("div", {}, h("span", { class: "ls-qty" }, h("b", { class: ["ls-avail", available > 0 ? "" : "none"] }, String(available)), total != null ? ` / ${total} 件` : " 件"),
        stock.location ? h("div", { class: "ls-sub" }, stock.location) : null);
    }
    const stateBadge = item => { const lent = lentOf(item); return lent > 0 ? SP.badge(`已借出 ${lent} 件`) : SP.badge("在库", "green"); };
    function stockRow(item, from) {
      const id = String(item.id);
      const title = caseName(item);
      const loans = item.loans || [];
      const detailId = "ls-loans-" + id.replace(/[^A-Za-z0-9_-]/g, "");
      const open = loans.length > 0 && stockOpen.has(id);
      const detailCell = h("td", { class: "ls-loancell", colspan: String(cols.length) }, open ? loanTable(item) : null);
      const detail = loans.length ? h("tr", { class: "ls-loanrow", id: detailId, hidden: !open }, detailCell) : null;
      let toggle = null;
      if (loans.length) {
        toggle = h("button", { type: "button", class: "linkbtn ls-loantoggle", "aria-expanded": open ? "true" : "false", "aria-controls": detailId },
          h("span", {}, "借还记录（" + loans.length + "）"), SP.icon("chevronDown", "sm"));
        toggle.addEventListener("click", () => {
          const now = toggle.getAttribute("aria-expanded") !== "true";
          toggle.setAttribute("aria-expanded", now ? "true" : "false");
          if (now) { stockOpen.add(id); if (!detailCell.firstChild) detailCell.append(loanTable(item)); } else stockOpen.delete(id);
          detail.hidden = !now;
        });
      }
      const batches = batchesOf(item);
      const acts = (item.actions || []).filter(a => STOCK_ACTS[a.key]);
      const td = (cls, label, ...kids) => h("td", { class: cls, "data-label": label }, kids);
      const cells = [
        h("td", { class: "lead ls-c-title" }, nameNode(item, from), toggle),
        td("ls-c-style", "款号", item.style || dash()),
        td("ls-c-cust", "客户", item.customer || dash()),
        td("ls-c-round", "轮次", item.round ? `第 ${item.round} 轮` : dash()),
        td("ls-c-batch", "批号", batches.length ? h("div", { class: "ls-batches" }, batches.map(b => h("div", {}, batchLine(b)))) : dash()),
        td("ls-c-qty", "在库 / 总数", qtyCell(item)),
        td("ls-c-exp", "有效期", expiryCell(item)),
        td("ls-c-state", "状态", stateBadge(item)),
        canAct ? td("ls-c-op", "操作", acts.length
          ? h("div", { class: "ls-stockops" }, acts.map(a => SP.button(STOCK_ACTS[a.key].label, { variant: "ghost", small: true, icon: STOCK_ACTS[a.key].icon,
            href: SP.url.home({ view: "stock", case: id, act: a.key, from }), ariaLabel: STOCK_ACTS[a.key].label + "：" + title })))
          : dash()) : null,
      ];
      return h("tbody", { class: "ls-sitem" }, h("tr", { class: "ls-srow" }, cells), detail);
    }
    function stockTable(rows, from) {
      return h("div", { class: ["ls-table", "ls-stocktable", canAct ? "ls-acting" : ""] }, h("div", { class: "twrap" }, h("table", {},
        h("caption", { class: "visually-hidden" }, "已入库签样"),
        h("thead", {}, h("tr", {}, cols.map(([label, cls]) => h("th", { scope: "col", class: cls }, label)))),
        rows.map(item => stockRow(item, from)))));
    }

    /* ----- 全部借还流水 ----- */
    function flowTable(rows, from) {
      return cardRows(tableWrap("ls-flow", SP.table({
        caption: "全部借还流水",
        rows,
        columns: [
          { label: "时间", cls: "ls-c-when", render: e => loanTime(e.at, e.on) },
          { label: "类型", cls: "ls-c-kind", render: e => (e.kind === "return" ? SP.badge("归还", "green") : SP.badge("领用")) },
          { label: "打样案件", cls: "ls-c-title", render: e => {
            const sub = [e.item.style, e.item.customer].filter(Boolean).join(" · ");
            return h("div", {}, nameNode(e.item, from), sub ? h("div", { class: "ls-sub" }, sub) : null);
          } },
          { label: "批号", cls: "ls-c-batch", render: e => batchesOf(e.item).map(b => b.batch).filter(Boolean).join("、") || dash() },
          { label: "领取人", cls: "ls-c-who", render: e => e.loan.borrower || dash() },
          { label: "数量", cls: "ls-c-qty", render: e => qtyText(e.loan.quantity) || dash() },
          { label: "用途 / 说明", cls: "ls-c-note", render: e => (e.kind === "return" ? e.loan.result : e.loan.purpose) || dash() },
        ],
      })));
    }

    /* ----- 渲染与同页更新 ----- */
    const goPage = n => { focusResults = true; update({ page: n }); };
    function noMatch(title, reset) {
      return SP.empty({ icon: "search", title, text: "换个关键词，或把筛选改为「全部」再试。",
        action: SP.button("清除查找条件", { variant: "ghost", small: true, onClick: () => {
          Object.assign(state, { q: "" }, reset);
          syncControls();
          update({ page: 1 });
          input.focus();
        } }) });
    }
    function renderItems(terms) {
      const list = items.filter(it => hit(itemWords(it), terms)
        && (state.filter === "in" ? lentOf(it) === 0 : state.filter === "out" ? lentOf(it) > 0 : true)
        && (!state.soon || soonOf(it, today)));
      const p = paginate(list, state.page);
      state.page = p.page;
      count.textContent = terms.length || state.filter || state.soon ? `找到 ${list.length} 份 · 共 ${items.length} 份` : `共 ${items.length} 份`;
      const from = stateHref();
      return [list.length ? stockTable(p.rows, from) : noMatch("没有符合条件的签样", { filter: "", soon: false }),
        pager(p, n => stateHref({ page: n }), goPage, "份")];
    }
    function renderFlow(terms) {
      const list = events.filter(e => (!state.kind || e.kind === state.kind) && hit([...itemWords(e.item), e.loan.borrower], terms));
      const p = paginate(list, state.page);
      state.page = p.page;
      count.textContent = terms.length || state.kind ? `找到 ${list.length} 条 · 共 ${events.length} 条` : `共 ${events.length} 条`;
      const from = stateHref();
      const body = list.length ? flowTable(p.rows, from)
        : events.length ? noMatch("没有符合条件的借还记录", { kind: "" })
        : SP.empty({ icon: "history", title: "还没有借还记录", text: "QC 在签样库登记领用和归还后，会按时间列在这里。" });
      return [body, pager(p, n => stateHref({ page: n }), goPage, "条")];
    }
    const ITEM_TIP = "在库 = 入库数量减去还没归还的件数。有效期 45 天内到期标琥珀色，已过期标红。点「借还记录」可以看这份签样的每一次领用和归还"
      + (canAct ? "。" : "；本单经办人和管理员可以点案件名称查看完整流程。");
    const FLOW_TIP = "按时间倒序列出全部签样的领用和归还。" + (canAct ? "登记领用或归还，请切回「签样」，在对应签样的「操作」里办理。" : "领用和归还由 QC 或管理员在签样库登记。");
    let panelTitle = null;
    function renderStock() {
      const flow = isFlow();
      for (const link of modeLinks) {
        const on = (link.dataset.show === "loans") === flow;
        if (on) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
        link.setAttribute("href", stateHref({ show: link.dataset.show, page: 1 }));
      }
      if (panelTitle) panelTitle.textContent = flow ? "全部借还流水" : "已入库签样";
      itemFilters.hidden = flow;
      flowFilters.hidden = !flow;
      (flow ? flowRow : itemRow).append(count);
      input.placeholder = flow ? "案件名、款号、客户、批号或领取人" : "案件名、款号、客户或批号";
      tip.textContent = flow ? FLOW_TIP : ITEM_TIP;
      const terms = searchTerms(state.q);
      results.replaceChildren(...(flow ? renderFlow(terms) : renderItems(terms)).filter(Boolean));
      restoreFocus(results);
    }
    function syncControls() {
      if (input.value !== state.q) input.value = state.q;
      stateRadios.forEach(x => { x.checked = x.value === state.filter; });
      soonBox.checked = state.soon;
      kindRadios.forEach(x => { x.checked = x.value === state.kind; });
    }
    let urlTimer = 0;
    function syncUrl() {
      clearTimeout(urlTimer);
      urlTimer = 0;
      if (!results.isConnected) return;
      // 只改地址不重绘：同页切换、筛选、翻页不打断输入；地址作为「登记领用 / 归还」和案件页的返回地址
      const flow = isFlow();
      SP.setParams({ show: flow ? "loans" : "", q: String(state.q).trim() ? state.q : "", status: flow ? "" : state.filter,
        soon: !flow && state.soon ? "1" : "", kind: flow ? state.kind : "", page: state.page > 1 ? state.page : "" }, { replace: true, render: false });
    }
    function update(changes, { later = false } = {}) {
      Object.assign(state, changes);
      renderStock();
      if (later) { clearTimeout(urlTimer); urlTimer = setTimeout(syncUrl, 200); } else syncUrl();
    }
    let composing = false;
    input.addEventListener("compositionstart", () => { composing = true; });
    input.addEventListener("compositionend", () => { composing = false; update({ q: input.value, page: 1 }, { later: true }); });
    input.addEventListener("input", ev => { if (composing || ev.isComposing) return; update({ q: input.value, page: 1 }, { later: true }); });
    stateRadios.forEach(r => r.addEventListener("change", () => { if (r.checked) update({ filter: r.value, page: 1 }); }));
    soonBox.addEventListener("change", () => update({ soon: soonBox.checked, page: 1 }));
    kindRadios.forEach(r => r.addEventListener("change", () => { if (r.checked) update({ kind: r.value, page: 1 }); }));
    // 输入后立刻点「登记领用」或案件名称时，先把地址补上，浏览器返回也能回到筛选结果
    results.addEventListener("click", () => { if (urlTimer) syncUrl(); }, true);

    const panel = SP.panel({
      title: "已入库签样", badge, cls: "ls-panel ls-stockpanel",
      children: [
        modeNav,
        h("div", { class: "fields ls-filters" },
          h("div", { class: "field" }, h("label", { class: "flabel", for: "ls-sq" }, "查找签样"), input),
          itemFilters, flowFilters),
        results,
        tip,
      ],
    });
    panelTitle = panel.querySelector(".paneltitle h2");
    renderStock();
    SP.mount(head(), panel);
    // 地址里的页码超出范围时改成实际页码
    if (state.page !== route.page) syncUrl();
  };

  // 浏览器从往返缓存恢复页面时，由核心清缓存、重绘一次：台账发现数据换了会原地更新（见 views.cases），本模块不再另读。
})();
