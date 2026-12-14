"use strict";
/*
 * 打样确认 · flow 模块（草图 01「打样完整流程」、99「完整流程」抽屉）。
 *
 *   SP.flow.button(c, {label})  「查看完整流程」次按钮，点开右侧抽屉
 *   SP.flow.open(c, opener)     打开抽屉：7 个阶段分组，当前阶段默认展开；每步显示状态、岗位与经办人、
 *                               最近办理；只有 available_actions 里的动作才有「去办理」
 *   SP.flow.close()             关闭抽屉，焦点回到打开它的按钮
 *   SP.flow.mapButton({label})  「查看打样流程」ghost 链接，去列表页的通用流程图（{base}?view=flow）
 *   SP.views.flow               全屏流程图：案件页 ?view=flow 按本案实际状态着色；列表页 ?view=flow 显示通用流程
 *
 * 案件页、表单页地址带 drawer=flow 时，页面渲染完自动打开抽屉。
 * 抽屉和全屏图的步骤按本单流程版本取（SP.tasks 按 step_orders 的版本）：现行流程（V3）画成第二轮走查后的样子——
 * QA 样「寄样 → 判定」，QA 提报数量直接交采购，签样一次采购，寄出签样与 DSS 归档核对并行，客户判定、寄回并收件一页，
 * 业务签样收件入库，入库后进签样库由 QC 借还；旧单（V1）仍按它自己的步骤显示。
 * 本模块只读，不提交任何数据；办理入口一律取自接口返回的 available_actions，服务端仍会复核。
 */
(() => {
  const SP = window.SamplingUI;
  if (!SP) return;
  const h = SP.h;
  const doc = document;

  /* ======================= 基础 ======================= */
  const OPEN = new Set(["ready", "active"]);
  const pad = n => String(n).padStart(2, "0");
  const taskOf = (c, key) => (c && c.tasks && c.tasks[key]) || null;
  const statusOf = (c, key) => (taskOf(c, key) || {}).status || "";
  // 到期提醒是到期前自动发出的，不算「当前办理」
  const isLive = (key, t) => !!t && OPEN.has(t.status) && key !== "reminder";
  // 共用的 QC 步骤不挂在某个人身上：领用和归还由 QC 在签样库登记，显示「QC 共用（签样库）」，不写人名或「待指定」
  const sharedWho = (c, role) => SP.holderName(c, role) + "（签样库）";
  const who = (c, role) => (SP.isSharedRole(role) ? sharedWho(c, role) : SP.roleName(role) + " · " + SP.person(SP.holder(c, role)));
  const ROLE_SHORT = { business: "业务", purchase: "采购", qa: "QA", qc: "QC" };
  const whoShort = (c, role) => (SP.isSharedRole(role) ? sharedWho(c, role) : (ROLE_SHORT[role] || SP.roleName(role)) + " · " + SP.person(SP.holder(c, role)));
  const isMine = (c, role) => String(SP.holder(c, role)) === SP.userId;
  const actionsFor = (c, stepKey) => ((c && c.available_actions) || []).filter(a => (a.step || SP.stepOfAction(a.key)) === stepKey);
  const lastEventOf = (c, stepKey) => {
    let last = null;
    for (const e of (c && c.history) || []) if (e.step === stepKey) last = e;
    return last;
  };
  const liveReturns = c => SP.openReturns(c).filter(r => r.pending);
  const isFull = c => !!c && !!c.tasks && Array.isArray(c.history);
  const legacy = c => SP.versionOf(c) < 2;
  const isV3 = c => SP.versionOf(c) >= 3; // 第二轮走查后的现行流程

  /* ---------- from：与案件页、表单页一致，往深处走的链接带「当前页地址」 ----------
     列表进案件 from=列表；案件页、全屏图去表单 from=当前页；表单页再去别的表单沿用它自己的 from（不层层嵌套）。 */
  const BASE = SP.base;
  /** 当前页地址（去掉 drawer，返回时不再自动弹出抽屉） */
  const hereClean = () => {
    const u = new URL(location.href);
    u.searchParams.delete("drawer");
    return u.pathname + u.search;
  };
  const parseFrom = value => {
    if (!value) return null;
    try {
      const u = new URL(value, location.origin);
      if (u.origin !== location.origin || (u.pathname !== BASE && !u.pathname.startsWith(BASE + "/"))) return null;
      return u;
    } catch (_) { return null; }
  };
  const isListPath = u => u.pathname === BASE || u.pathname === BASE + "/" || (!BASE && u.pathname === "/");
  const HOME_ENTRY = () => ({ label: "案件台账", href: SP.url.home(), from: "", nav: "cases" });
  /** 一路拆开 from，找到最初的列表入口（台账 / 我的待办 / 到期提醒）：面包屑用 */
  function listEntry(value, depth = 0) {
    const u = parseFrom(value);
    if (!u) return HOME_ENTRY();
    if (!isListPath(u)) return depth < 3 ? listEntry(u.searchParams.get("from"), depth + 1) : HOME_ENTRY();
    const view = u.searchParams.get("view") || "";
    const href = u.pathname + u.search;
    if (view === "todo") return { label: "我的待办", href, from: href, nav: "todo" };
    if (view === "reminders") return { label: "到期提醒", href, from: href, nav: "reminders" };
    // 从签样库打开案件、再看流程：面包屑和导航仍指回签样库
    if (view === "stock" && !u.searchParams.get("act")) return { label: "签样库", href, from: href, nav: "stock" };
    return view === "" || view === "cases" ? { label: "案件台账", href, from: href, nav: "cases" } : HOME_ENTRY();
  }
  /** 全屏图从哪里来：列表 / 本案案件页（保留页签）/ 本案办理页 */
  function originOf(from, caseId) {
    const entry = listEntry(from);
    const caseHref = SP.url.case(caseId, { from: entry.from });
    const u = parseFrom(from);
    if (u && u.pathname === SP.url.case(caseId)) {
      u.searchParams.delete("drawer");
      const href = u.pathname + u.search;
      if (u.searchParams.get("act")) return { entry, caseHref, back: { label: "返回办理页", href } };
      if (u.searchParams.get("view") !== "flow") return { entry, caseHref: href, back: { label: "返回案件", href } };
    }
    return { entry, caseHref, back: { label: "返回案件", href: caseHref } };
  }

  /** 步骤名称：待办的步骤用草图标题（含重寄、补样、复核等变体），其余用基本标题；旧单用接口返回的名称 */
  const stepTitle = (c, t) => {
    if (legacy(c)) return t.label || SP.stepTitle(t.key);
    if (t.key === "qc" && isV3(c)) return "签样库（QC 借还）";
    if (t.status === "ready") return SP.actionTitle(c, { key: t.key, label: t.label });
    const base = SP.stepTitle(t.key);
    return base !== t.key ? base : (t.label || t.key);
  };

  /** 阶段实际状态（SP.phases 的基础上：只有到期提醒在进行时不算当前阶段） */
  const phaseList = c => SP.phases(c).map(ph => {
    const live = ph.steps.filter(t => isLive(t.key, t));
    let status = ph.status;
    if (live.length) status = "current";
    else if (status === "current") status = "waiting";
    return { ...ph, live, status };
  });

  /* 等待前序的步骤：一句说明它什么时候开始（按各版本服务端的流转规则） */
  const WAIT = {
    3: {
      buyer: "登记打样通知后开始", spec: "登记打样通知后开始", checklist: "登记打样通知后开始",
      qa_sample: "三项资料齐备后开始", judge: "寄出 QA 样后开始",
      our_test_qty: "QA 样判定通过后开始", buy_test: "QA 提报测试样数量后开始",
      lab: "采购交付测试样后开始", test_decision: "实验室测试登记后开始",
      report: "测试判定通过后开始", our_sign_qty: "接收测试报告后开始", buy_signed: "确定签样数量后开始",
      sign_receive: "采购签样后开始", archive: "QA 收到签样后开始，可与寄出签样同时办理",
      client_result: "签样寄给对方 QA 后开始",
      validity: "客户判定通过、收到回签样后开始", stock: "登记有效期后开始",
      qc: "签样入库后开始", reminder: "登记有效期后开始",
    },
    2: {
      buyer: "登记打样通知后开始", spec: "登记打样通知后开始", checklist: "登记打样通知后开始",
      qa_sample: "三项资料齐备后开始", receive: "寄出 QA 样后开始", judge: "客户收到 QA 样后开始",
      our_test_qty: "QA 样判定通过后开始", business_test_qty: "我方 QA 提出数量后开始",
      buy_test: "双方确认测试样数量后开始", lab: "采购交付测试样后开始", test_decision: "实验室测试登记后开始",
      report: "测试判定通过后开始", our_sign_qty: "接收测试报告后开始", buy_signed: "确定签样数量后开始",
      sign_receive: "两批签样采购后开始", archive: "QA 收到签样后开始，可与寄样并行",
      client_sign_receive: "签样寄出后开始", sign_decision: "客户收到签样后开始",
      sign_return: "签样判定通过后开始", sign_back: "客户签字寄回后开始",
      validity: "收到回签样后开始", stock: "登记有效期后开始",
      qc: "签样入库后开始", reminder: "登记有效期后开始",
    },
    1: {
      buyer: "登记打样通知后开始", spec: "登记打样通知后开始", checklist: "登记打样通知后开始",
      qa_sample: "三项资料齐备后开始", receive: "寄出 QA 样后开始", judge: "收到 QA 样后开始",
      customer_test_qty: "QA 样判定通过后开始", our_test_qty: "对方提出数量后开始",
      buy_test: "双方确认测试样数量后开始", lab: "采购交付测试样后开始", test_decision: "实验室测试登记后开始",
      our_sign_qty: "测试通过后开始", customer_sign_qty: "我方提出签样数量后开始",
      buy_signed: "双方确认签样数量后开始", report: "测试通过后开始", archive: "接收测试报告后开始",
      stock: "签样采购后开始", validity: "签样入库后开始", qc: "签样入库后开始", reminder: "登记有效期后开始",
    },
  };
  const waitText = (c, t) => c.status === "archived" ? "本单已归档，这一步没有办理。"
    : ((WAIT[Math.min(3, SP.versionOf(c))] || WAIT[2])[t.key] || "前序步骤完成后开始");

  /* 抽屉里各阶段的并行、返工说明（现行流程 V3；V2 是第二轮走查前的四岗流程） */
  const PHASE_NOTE = {
    3: {
      2: "三岗并行，三项齐备后寄 QA 样。",
      3: "寄出 QA 样后，客户结果回来直接登记判定；退回后由我方 QA 修改并重新寄送 QA 样。",
      4: "我方 QA 提报的数量直接交采购交付；测试不合格由采购重新交付。",
      5: "签样一次采购。QA 收件后，寄出签样与 DSS 归档核对同时办理；客户判定退回后，采购重新采购签样。",
      6: "客户判定通过、收到回签样后，先由 QA 登记有效期，再由业务签样收件入库。",
      7: "入库后签样进入签样库，由 QC 登记领用和归还；到期前 45 天提醒我方 QA。",
    },
    2: {
      2: "三岗并行，三项齐备后寄 QA 样。",
      3: "客户退回后，由我方 QA 修改并重新寄样。",
      4: "我方 QA 与业务数量一致后交采购；测试不合格由采购补样。",
      5: "QA 收件后，签样寄客户与资料归档两线并行；签样退回后重新分两批采购。",
      6: "收到客户寄回的签样后，先由 QA 登记有效期，再由采购入库。",
      7: "入库后 QC 可领用、归还；到期前 45 天提醒我方 QA。",
    },
  };
  const phaseNote = (c, no) => (legacy(c) ? "" : (PHASE_NOTE[isV3(c) ? 3 : 2] || {})[no] || "");
  const JUDGE_NAME = { judge: "QA 样", test_decision: "测试样", sign_decision: "签样", client_result: "签样" };

  /** 步骤状态（抽屉）：已完成 / 待办理 / 办理中 / 等待前序 / 退回重办 */
  function stepState(c, t, returns) {
    if (t.status === "done") return { key: "done", text: "已完成", tone: "green" };
    if (t.status === "ready") return returns.some(r => r.redo === t.key)
      ? { key: "return", text: "退回重办", tone: "amber" } : { key: "ready", text: "待办理", tone: "" };
    if (t.status === "active") return t.key === "reminder" ? { key: "remind", text: "提醒中", tone: "" } : { key: "active", text: "办理中", tone: "" };
    if (c.status === "archived") return { key: "skip", text: "未办理", tone: "gray" };
    return { key: "waiting", text: "等待前序", tone: "gray" };
  }

  /** 个别步骤的补充信息：打样通知的设计稿和要求完成日期、QC 库存、提醒的到期日、收件未寄出 */
  function stepExtra(c, t) {
    if (t.key === "notice" && t.status === "done" && t.data) {
      // 新单的打样设计稿是多份（id 数组），旧单是一份；要求完成日期选填，空着写「未设定」（日期不在连字符处折行）
      const art = t.data.artwork;
      const list = Array.isArray(art) ? art : art ? [art] : [];
      const names = SP.valueText(c, "artwork", list.slice(0, 3)) + (list.length > 3 ? " 等" : ""); // 抽屉里最多列三份
      return [list.length ? `打样设计稿 ${list.length} 份：${names}；` : "", "要求完成日期：",
        h("span", { class: "fl-nowrap" }, SP.valueText(c, "due", t.data.due)), "。"];
    }
    if (t.key === "qc" && t.status === "active") {
      const s = SP.stock(c);
      return `签样库：在库 ${s.stocked} 件，借出未还 ${s.out} 件，可领 ${s.available} 件` + (s.location ? `（${s.location}）` : "") + "。";
    }
    if (t.key === "reminder" && t.status !== "waiting") {
      const e = (c.expiries && Object.keys(c.expiries).length ? c.expiries : t.data) || {};
      const parts = [e.sample ? "签样 " + SP.fmtDate(e.sample) + " 到期" : "", e.test ? "测试 " + SP.fmtDate(e.test) + " 到期" : ""].filter(Boolean);
      return (parts.length ? parts.join("，") + "；" : "") + SP.says`到期前 45 天提醒${SP.person(SP.holder(c, "qa"))}。`;
    }
    if (t.key === "sign_receive" && t.status === "active") return isV3(c) ? "签样已收到，还没寄给对方 QA；DSS 归档核对可以先办。" : "签样已收到，还没登记寄出；DSS 归档可以先办。";
    return "";
  }

  /* ======================= 页面内跳转 ======================= */
  // 办理页上已填的内容：页面重新渲染时清零，表单控件有输入时记下（只用于离开前的提醒）
  let dirty = false;
  const formDirty = () => dirty && !!SP.route().act;

  /** 去办理、打开全屏图、返回案件：同一案件页内用 SP.setParams（不刷新），否则整页跳转 */
  function navigate(ev, href) {
    if (ev.defaultPrevented || ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const url = new URL(href, location.href);
    const samePage = url.origin === location.origin && url.pathname === location.pathname;
    if (!samePage && !formDirty()) return; // 交给浏览器整页跳转
    ev.preventDefault();
    const go = () => {
      closeDrawer({ restore: false });
      if (!samePage) { SP.go(url.pathname + url.search); return; }
      SP.setParams(Object.fromEntries(url.searchParams), { keep: false });
      window.scrollTo(0, 0);
      const main = doc.getElementById("sp-main");
      if (main) main.focus({ preventScroll: true });
    };
    if (!formDirty()) { go(); return; }
    SP.confirm({ title: "离开办理页面？", body: "这一页已填写的内容还没有提交，离开后不会保留。", okLabel: "离开", cancelLabel: "留在本页", tone: "primary" })
      .then(ok => { if (ok) go(); });
  }
  const navLink = (node, href) => { node.addEventListener("click", ev => navigate(ev, href)); return node; };

  /* ======================= 抽屉 ======================= */
  const layerEl = () => doc.getElementById("sp-drawer");
  const sheetEl = () => doc.querySelector(".sheet");
  let current = null; // {c, opener, ctx, loaded}
  let maskDown = false;

  const FOCUSABLE = 'a[href], button:not([disabled]), summary, input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const focusables = root => [...root.querySelectorAll(FOCUSABLE)].filter(el => el.getClientRects().length > 0);

  function goButton(c, a, t, ctx) {
    const title = SP.actionTitle(c, a);
    if (ctx.pageCase === c.id && ctx.pageAct === a.key) {
      return h("span", { class: "fl-here", "aria-current": "page" }, SP.icon("check", "sm"), "当前页面：" + title);
    }
    const href = SP.url.case(c.id, { act: a.key, from: ctx.goFrom });
    const main = a.key === t.key;
    return navLink(SP.button(main ? "去办理" : title, { variant: "primary", small: true, iconAfter: "arrowRight", href, ariaLabel: main ? "去办理：" + title : null }), href);
  }

  function stepItem(c, t, ctx) {
    const st = stepState(c, t, ctx.returns);
    const ret = st.key === "return" ? ctx.returns.find(r => r.redo === t.key) : null;
    const last = lastEventOf(c, t.key);
    const acts = actionsFor(c, t.key);
    const extra = stepExtra(c, t);
    const waiting = st.key === "waiting" || st.key === "skip";
    return h("li", { class: ["fl-step", "is-" + st.key], "data-step": t.key },
      h("span", { class: "fl-dot", "aria-hidden": "true" }, st.key === "done" ? SP.icon("check") : null),
      h("div", { class: "fl-sbody" },
        h("div", { class: "fl-shead" }, h("b", { class: "fl-sname" }, stepTitle(c, t)), SP.badge(st.text, st.tone)),
        h("p", { class: ["fl-swho", isMine(c, t.role) && "is-me"] }, who(c, t.role)),
        ret ? h("p", { class: "fl-snote is-return" }, SP.icon("alert", "sm"), h("span", {}, "退回原因：" + (ret.feedback || "未填写"))) : null,
        waiting ? h("p", { class: "fl-snote" }, SP.icon("clock", "sm"), h("span", {}, waitText(c, t))) : null,
        extra ? h("p", { class: "fl-snote" }, SP.icon("info", "sm"), h("span", {}, extra)) : null,
        last ? h("p", { class: "fl-smeta" }, (waiting || ret ? "上一轮办理 " : "最近办理 ") + SP.fmtDateTime(last.at) + " · " + SP.person(last.actor_id)) : null,
        acts.length ? h("div", { class: "fl-sgo" }, acts.map(a => goButton(c, a, t, ctx))) : null));
  }

  function returnNote(c, r) {
    return h("div", { class: "fl-return" }, SP.icon("alert", "sm"),
      h("div", {},
        h("b", {}, (JUDGE_NAME[r.step] || r.label || "") + "被退回" + (r.round ? `（第 ${r.round} 轮）` : "")),
        h("p", {}, "原因：" + (r.feedback || "未填写")),
        r.step === "judge" && r.requirements ? h("p", {}, "客户测试要求：" + r.requirements) : null,
        h("p", {}, "接手：" + who(c, r.redoRole) + "，" + SP.actionTitle(c, r.redo) + "。")));
  }

  function drawerHead(c) {
    return h("div", { class: "fl-dhead" },
      h("div", { class: "fl-dtitle" },
        h("h2", { id: "fl-drawer-title" }, "完整流程"),
        h("p", { class: "fl-dcase", id: "fl-drawer-case" }, c ? c.title : "", c && c.style ? [" · ", h("span", { class: "fl-code" }, c.style)] : null)),
      SP.button("关闭", { variant: "ghost", iconAfter: "x", ariaLabel: "关闭完整流程", class: "fl-dclose", onClick: () => closeDrawer() }));
  }

  const dialogShell = (...kids) => h("div", {
    class: "drawerpanel fl-drawer", role: "dialog", "aria-modal": "true",
    "aria-labelledby": "fl-drawer-title fl-drawer-case", tabindex: "-1",
  }, kids);

  function drawerPanel(c, ctx, openSet) {
    const returns = liveReturns(c);
    const phases = phaseList(c);
    const now = SP.currentPhase(c);
    const pagePhase = ctx.pageAct ? SP.phaseOf(ctx.pageAct).no : 0;
    const sctx = { ...ctx, returns };
    const placed = new Set(phases.flatMap(p => p.steps.map(t => t.key)));
    const others = Object.keys(c.tasks || {}).filter(k => !placed.has(k)).map(k => ({ key: k, ...c.tasks[k] }));
    const isOpen = key => openSet ? openSet.has(key) : key === String(now) || key === String(pagePhase);

    const groups = phases.map(ph => {
      const mine = ph.steps.reduce((n, t) => n + actionsFor(c, t.key).length, 0);
      const back = returns.some(r => ph.steps.some(t => t.key === r.redo));
      const [text, tone] = ph.status === "done" ? ["已完成", "green"] : ph.status === "current" ? (back ? ["退回重办", "amber"] : ["进行中", ""]) : ["未开始", "gray"];
      const key = String(ph.no);
      return h("details", { class: ["fl-phase", "is-" + ph.status, ph.no === now && "is-now"], open: isOpen(key), "data-phase": key },
        h("summary", {},
          h("span", { class: "fl-pno", "aria-hidden": "true" }, pad(ph.no)),
          h("span", { class: "fl-pname" }, h("span", { class: "visually-hidden" }, pad(ph.no) + " "), ph.short,
            ph.no === now ? h("small", {}, "当前阶段") : null),
          mine ? SP.badge("可办理 " + mine, "blue") : null,
          SP.badge(text, tone),
          SP.icon("chevronDown", "sm fl-chev")),
        phaseNote(c, ph.no) ? h("p", { class: "fl-pnote" }, phaseNote(c, ph.no)) : null,
        ph.steps.length ? h("ol", { class: "fl-steps" }, ph.steps.map(t => stepItem(c, t, sctx)))
          : h("p", { class: "fl-pnote" }, "本单没有这一阶段的步骤。"));
    });
    if (others.length) {
      groups.push(h("details", { class: "fl-phase is-waiting", open: isOpen("other"), "data-phase": "other" },
        h("summary", {}, h("span", { class: "fl-pno", "aria-hidden": "true" }, "··"), h("span", { class: "fl-pname" }, "其他步骤"),
          SP.icon("chevronDown", "sm fl-chev")),
        h("ol", { class: "fl-steps" }, others.map(t => stepItem(c, t, sctx)))));
    }
    const fullHref = SP.url.case(c.id, { view: "flow", from: ctx.mapFrom });
    return dialogShell(
      drawerHead(c),
      h("p", { class: "fl-dnote" }, `当前在「${pad(now)} ${SP.PHASES[now - 1].short}」。展开阶段可查看各步骤的状态、经办人和办理入口。`),
      c.status === "archived" ? h("p", { class: "fl-dstatus is-ok" }, SP.icon("check", "sm"), h("span", {}, "本单已归档；入库的签样在签样库里，仍可领用和归还。")) : null,
      returns.map(r => returnNote(c, r)),
      legacy(c) ? h("p", { class: "fl-dstatus" }, SP.icon("info", "sm"), h("span", {}, "旧版流程：岗位和步骤按本单实际记录显示。")) : null,
      h("div", { class: "fl-phases" }, groups),
      h("div", { class: "fl-dfoot" }, navLink(SP.button("打开全屏流程图", { variant: "ghost", iconAfter: "arrowRight", href: fullHref }), fullHref)));
  }

  /** 把当前状态画进 #sp-drawer；重画时保留展开的阶段和焦点 */
  function paint() {
    const layer = layerEl();
    if (!current || !layer) return;
    const old = layer.querySelector(".fl-drawer");
    const hadFocus = !!old && old.contains(doc.activeElement);
    const openSet = old ? new Set([...old.querySelectorAll("details[open]")].map(d => d.dataset.phase)) : null;
    const { c } = current;
    let node;
    if (current.error) {
      const gone = current.error.status === 404 || current.error.status === 403;
      node = dialogShell(drawerHead(c), h("div", { class: "fl-dbody" }, SP.fail(current.error, gone ? null : () => { current.error = null; paint(); load(c.id); })));
    } else if (isFull(c) || current.loaded) {
      node = drawerPanel(c, current.ctx, old && old.querySelector("details") ? openSet : null);
    } else {
      node = dialogShell(drawerHead(c), SP.loading("正在读取流程…"));
    }
    if (!old) node.classList.add("is-enter"); // 只有新开时滑入，重画不再动
    layer.replaceChildren(node);
    if (hadFocus || !old) node.focus({ preventScroll: true });
  }

  /** 读取（或刷新）案件详情：列表卡片缺少办理记录时补读；按钮拿着旧版本时换成缓存里更新的版本 */
  function load(id, { onlyNewer = false } = {}) {
    SP.data.case(id).then(d => {
      if (!current || current.c.id !== id || !d || !d.case) return;
      if (onlyNewer && !(Number(d.case.revision) > Number(current.c.revision))) return;
      current.c = d.case;
      current.loaded = true;
      paint();
    }, err => {
      if (!current || current.c.id !== id || onlyNewer) return;
      current.error = err;
      paint();
    });
  }

  function onKeydown(ev) {
    if (!current) return;
    if (ev.target && ev.target.closest && ev.target.closest("dialog")) return; // 确认框自己处理键盘
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeDrawer();
      return;
    }
    if (ev.key !== "Tab") return;
    const panel = layerEl() && layerEl().querySelector(".fl-drawer");
    if (!panel) return;
    const items = focusables(panel);
    if (!items.length) { ev.preventDefault(); panel.focus(); return; }
    const first = items[0], last = items[items.length - 1], active = doc.activeElement;
    const inside = panel.contains(active);
    if (ev.shiftKey) {
      if (!inside || active === first || active === panel) { ev.preventDefault(); last.focus(); }
    } else if (!inside || active === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  function openDrawer(c, opener) {
    const layer = layerEl();
    if (!layer || !c || !c.id) return;
    const r = SP.route();
    const onForm = r.caseId === c.id && !!r.act;
    const here = hereClean();
    // 去别的表单：表单页沿用它自己的 from（不层层嵌套），其它页带当前页；全屏图一律带当前页（返回时回到这里）
    const ctx = { pageCase: r.caseId || "", pageAct: onForm ? r.act : "", goFrom: onForm ? (r.from || SP.url.case(c.id)) : here, mapFrom: here };
    const first = !current;
    if (first) {
      const active = doc.activeElement;
      current = { opener: opener || (active && active !== doc.body ? active : null) };
    } else if (opener) current.opener = opener;
    Object.assign(current, { c, ctx, loaded: isFull(c), error: null });
    if (first) {
      layer.replaceChildren(); // 新开时按默认展开当前阶段
      layer.hidden = false;
    }
    paint();
    if (first) {
      const sheet = sheetEl();
      if (sheet) sheet.inert = true; // 背景不可聚焦、读屏不进入
      doc.documentElement.classList.add("fl-locked");
      if (current.opener && current.opener.getAttribute && current.opener.getAttribute("aria-expanded") === "false") current.opener.setAttribute("aria-expanded", "true");
      doc.addEventListener("keydown", onKeydown, true);
    }
    load(c.id, { onlyNewer: isFull(c) });
  }

  function dropDrawerParam() {
    const u = new URL(location.href);
    if (!u.searchParams.has("drawer")) return;
    u.searchParams.delete("drawer");
    history.replaceState(history.state, "", u.pathname + u.search + u.hash);
  }

  function closeDrawer({ restore = true } = {}) {
    if (!current) return;
    const { opener } = current;
    current = null;
    const layer = layerEl();
    if (layer) { layer.hidden = true; layer.replaceChildren(); }
    const sheet = sheetEl();
    if (sheet) sheet.inert = false;
    doc.documentElement.classList.remove("fl-locked");
    doc.removeEventListener("keydown", onKeydown, true);
    if (opener && opener.getAttribute && opener.getAttribute("aria-expanded") === "true") opener.setAttribute("aria-expanded", "false");
    dropDrawerParam();
    if (!restore) return;
    const target = opener && opener.isConnected ? opener
      : doc.querySelector("#sp-main [data-flow-button], #sp-topactions [data-flow-button]") || doc.getElementById("sp-main");
    if (target) target.focus();
  }

  /** 「查看完整流程」：ghost 按钮，图标 flow */
  function flowButton(c, { label = "查看完整流程" } = {}) {
    const btn = SP.button(label, { variant: "ghost", icon: "flow" });
    btn.setAttribute("data-flow-button", "");
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-controls", "sp-drawer");
    btn.addEventListener("click", () => openDrawer(c, btn));
    return btn;
  }

  /** 「查看打样流程」：去通用流程图（{base}?view=flow，不带案件）的 ghost 链接，给列表页（例如案件台账页头）用 */
  function mapButton({ label = "查看打样流程", small = false } = {}) {
    const link = SP.button(label, { variant: "ghost", icon: "flow", href: SP.url.home({ view: "flow" }), small });
    link.setAttribute("data-flow-map", "");
    return link;
  }

  SP.flow = { button: flowButton, open: openDrawer, close: closeDrawer, isOpen: () => !!current, mapButton };

  /* 遮罩：按下和松开都在遮罩上才关闭（在抽屉里拖选文字拖到外面不会误关） */
  const layer0 = layerEl();
  if (layer0) {
    layer0.addEventListener("pointerdown", ev => { maskDown = ev.target === layer0; });
    layer0.addEventListener("click", ev => {
      if (ev.target === layer0 && maskDown) closeDrawer();
      maskDown = false;
    });
  }
  window.addEventListener("popstate", () => closeDrawer({ restore: false }));

  /* 页面渲染完成（SP.mount 把 aria-busy 设为 false）：清除已填标记；地址带 drawer=flow 时自动打开 */
  let autoOpening = false;
  async function autoOpen() {
    const r = SP.route();
    if (SP.boot.missing_case) return; // 服务端已按 404 处理的页面：不再请求接口
    if (r.drawer !== "flow" || !r.caseId || r.view === "flow" || current || autoOpening) return;
    autoOpening = true;
    try {
      const d = await SP.data.case(r.caseId);
      const now = SP.route();
      if (now.drawer !== "flow" || now.caseId !== r.caseId || now.view === "flow" || current) return;
      openDrawer(d.case, doc.querySelector("#sp-main [data-flow-button], #sp-topactions [data-flow-button]"));
    } catch (_) {
      /* 看不到这张单时，页面本身会提示 */
    } finally {
      autoOpening = false;
    }
  }
  const mainEl = doc.getElementById("sp-main");
  if (mainEl) {
    new MutationObserver(() => {
      if (mainEl.getAttribute("aria-busy") !== "false") return;
      dirty = false;
      autoOpen();
    }).observe(mainEl, { attributes: true, attributeFilter: ["aria-busy"] });
    const mark = ev => { if (ev.target && ev.target.matches && ev.target.matches("input, select, textarea")) dirty = true; };
    mainEl.addEventListener("input", mark, true);
    mainEl.addEventListener("change", mark, true);
  }

  /* ======================= 全屏流程图 ======================= */
  // 胶囊：label、keys 为对应的步骤，acts 为可直接打开的动作（按顺序取第一个可办的）
  const pill = (label, keys, extra = {}) => ({ label, keys: [].concat(keys), acts: [].concat(extra.acts || keys), ...extra });
  // 现行流程（第二轮走查后）：QA 样「寄样 → 判定」；QA 提报数量直接交采购；签样一次采购，收件后寄出签样与 DSS 归档核对同时办理，
  // 客户判定、寄回并收件一页；业务签样收件入库，入库后进签样库由 QC 借还。退回分支：QA 样判定退回 → 重新寄送 QA 样；
  // 测试不合格 → 采购重新交付；客户判定退回 → 采购重新采购签样。
  const MAP_TOP = [
    { no: 1, name: "打样通知", rows: [{ seq: [pill("登记通知", "notice")] }], text: "由业务部门登记采购发来的通知" },
    { no: 2, name: "样品与资料准备", rows: [{ label: "三岗并行", lanes: [
      { tag: "业务", seq: [pill("买手确认样", "buyer")] },
      { tag: "采购", seq: [pill("Spec", "spec", { acts: ["spec", "revise_spec"] })] },
      { tag: "QA", seq: [pill("Checklist", "checklist", { acts: ["checklist", "revise_checklist"] })] },
    ] }], text: "三岗并行，全部完成后寄样" },
    { no: 3, name: "QA 样确认", rows: [{ seq: [pill("寄样", "qa_sample"), pill("判定", "judge")] }],
      loop: { judge: "judge", text: "退回后修改并重新寄送 QA 样" } },
    { no: 4, name: "测试样与实验室测试", rows: [
      { seq: [pill("QA 提报数量", "our_test_qty"), pill("采购交付", "buy_test")] },
      { seq: [pill("实验室测试", "lab"), pill("判定", "test_decision")] },
    ], loop: { judge: "test_decision", text: "不合格时由采购重新交付" } },
  ];
  const MAP_LOW = [
    { no: 5, name: "签样与资料归档", rows: [
      { seq: [pill("报告", "report"), pill("定件数", "our_sign_qty"), pill("采购签样", "buy_signed"), pill("接收签样", "sign_receive", { received: true })] },
      { label: "收件后同时办理", lanes: [
        { tag: "签样", seq: [pill("寄出签样", "sign_receive", { acts: ["sign_ship"], ship: true }), pill("客户判定、寄回并收件", "client_result")] },
        { tag: "归档", seq: [pill("DSS 归档核对", "archive")] },
      ] },
    ], text: "签样一次采购；寄出签样与 DSS 归档核对同时办理。", loop: { judge: "client_result", text: "客户判定退回后重新采购签样" } },
    { no: 6, name: "有效期与入库", rows: [{ seq: [pill("登记有效期", "validity"), pill("签样收件入库（业务）", "stock")] }],
      text: "客户判定通过、收到回签样后，先由 QA 登记有效期，再由业务签样收件入库。" },
    { no: 7, name: "验货与到期提醒", rows: [{ label: "入库后借还，有效期登记后提醒", lanes: [
      { tag: "签样库", join: "⇄", seq: [pill("QC 领用", "qc", { acts: [], loan: "borrow" }), pill("QC 归还", "qc", { acts: [], loan: "return" })] },
      { tag: "有效期登记后", seq: [pill("到期提醒", "reminder", { acts: [], remind: true })] },
    ] }], text: "入库后签样进入签样库，由 QC 登记领用和归还；签样及测试有效期分别计算，到期前 45 天提醒我方 QA。" },
  ];
  const MAP_KEYS = [...MAP_TOP, ...MAP_LOW].flatMap(d => d.rows.flatMap(r => (r.seq || r.lanes.flatMap(l => l.seq)).flatMap(p => p.keys)));
  // 现行流程的单（步骤都对得上）画成上面的图；旧单和步骤对不上的按本单实际步骤排（legacyDefs）
  const usesMap = c => isV3(c) && MAP_KEYS.every(k => taskOf(c, k));

  const PILL_TEXT = { done: "已完成", current: "当前办理", return: "退回重办", waiting: "未开始", idle: "暂无可办", set: "已设提醒", due: "已到提醒期" };

  function pillState(c, p, ctx) {
    if (!p.keys.some(k => taskOf(c, k))) return "missing";
    if (p.loan) {
      if (statusOf(c, "qc") !== "active") return c.status === "archived" ? "idle" : "waiting";
      const s = SP.stock(c);
      return (p.loan === "borrow" ? s.available > 0 : s.out > 0) ? "current" : "idle";
    }
    if (p.remind) return statusOf(c, "reminder") === "waiting" ? "waiting" : ctx.due.length ? "due" : "set";
    if (p.ship) {
      // 寄出签样不是单独的步骤：收件时选了已寄出（或之后补登寄出）后接收签样才算办完；收了还没寄出时是 active
      const s = statusOf(c, "sign_receive");
      return s === "active" ? "current" : s === "done" ? "done" : c.status === "archived" ? "idle" : "waiting";
    }
    if (p.received && statusOf(c, "sign_receive") === "active") return "done";
    const tasks = p.keys.map(k => taskOf(c, k)).filter(Boolean);
    if (tasks.some(t => OPEN.has(t.status))) return ctx.returns.some(r => p.keys.includes(r.redo)) ? "return" : "current";
    if (tasks.every(t => t.status === "done")) return "done";
    return c.status === "archived" ? "idle" : "waiting";
  }

  function pillNode(c, p, ctx) {
    if (ctx.generic) return h("span", { class: "fl-pill" }, p.label);
    const state = pillState(c, p, ctx);
    if (state === "missing") return null;
    const acts = c.available_actions || [];
    const act = p.acts.map(k => acts.find(a => a.key === k)).find(Boolean);
    let href, tail;
    if (act) {
      href = SP.url.case(c.id, { act: act.key, from: ctx.formFrom });
      tail = "，去办理「" + SP.actionTitle(c, act) + "」";
    } else if (p.loan) {
      // 领用、归还在签样库登记（QC 和管理员），所有人都能看在库情况
      href = SP.url.home({ view: "stock" });
      tail = "，打开签样库";
    } else if (p.remind && c.expiries && (c.expiries.sample || c.expiries.test)) {
      const kind = (ctx.due[0] && ctx.due[0].kind) || (c.expiries.sample ? "sample" : "test");
      href = SP.url.case(c.id, { view: "expiry", kind, from: ctx.caseFrom });
      tail = "，查看到期提醒";
    } else {
      href = SP.url.case(c.id, { tab: "flow", from: ctx.caseFrom });
      tail = "，查看流程记录";
    }
    const label = p.label + "：" + PILL_TEXT[state] + tail;
    return navLink(h("a", { class: ["fl-pill", "is-" + state, act && "is-mine"], href, title: label, "aria-label": label },
      state === "done" || state === "set" ? SP.icon("check", "sm") : null,
      p.label,
      act ? SP.icon("arrowRight", "sm") : null), href);
  }

  const seqNode = (c, list, ctx, join = "→") => {
    const nodes = list.map(p => pillNode(c, p, ctx)).filter(Boolean);
    return h("ol", { class: "fl-seq" }, nodes.map((n, i) => h("li", {}, i ? h("span", { class: "fl-arrow", "aria-hidden": "true" }, join) : null, n)));
  };
  const rowNode = (c, row, ctx) => row.lanes
    ? h("ul", { class: "fl-lanes", "aria-label": row.label || "并行办理" },
      row.lanes.map(l => h("li", {}, h("em", {}, l.tag), seqNode(c, l.seq, ctx, l.join))))
    : seqNode(c, row.seq, ctx);

  /** 本单在这个判定上退回过几次（含已重办完的），返工路径留痕 */
  const returnTimes = (c, judge) => ((c && c.history) || []).filter(e => e.step === judge && e.data && e.data.decision === "return").length;

  function loopNode(c, loop, ctx) {
    const kids = [loop.text, " ", SP.icon("refresh", "sm")];
    if (ctx.generic) return h("span", { class: "fl-loop" }, kids);
    const ret = ctx.returns.find(r => r.step === loop.judge);
    const times = returnTimes(c, loop.judge);
    const act = ret && (c.available_actions || []).find(a => a.key === ret.redo);
    const href = act ? SP.url.case(c.id, { act: act.key, from: ctx.formFrom }) : SP.url.case(c.id, { tab: "flow", from: ctx.caseFrom });
    const label = loop.text + (ret ? "：本轮已退回" + (act ? "，去办理「" + SP.actionTitle(c, act) + "」" : "，查看流程记录")
      : times ? `：本单退回过 ${times} 次，查看流程记录` : "，查看流程记录");
    return [navLink(h("a", { class: ["fl-loop", ret && "is-live"], href, title: label, "aria-label": label }, kids), href),
      !ret && times ? h("span", { class: "fl-loopn" }, `已退回 ${times} 次`) : null];
  }

  function cardNode(c, def, ctx) {
    const ph = ctx.phases ? ctx.phases[def.no - 1] : null;
    const state = ph ? ph.status : "plain";
    const now = state === "current";
    const ret = !ctx.generic && def.loop ? ctx.returns.find(r => r.step === def.loop.judge) : null;
    let text = def.text;
    if (!ctx.generic && def.no === 1) text = who(c, (taskOf(c, "notice") || {}).role || "business");
    const roles = now ? [...new Set(ph.live.map(t => t.role))] : [];
    const holders = roles.map(role => (roles.length > 1 ? whoShort : who)(c, role)); // 多人同时办理时用简称，免得折行
    return h("section", { class: ["fl-card", "is-" + state, now && "is-now"], "aria-labelledby": "fl-card-" + def.no },
      h("div", { class: "fl-chead" },
        h("span", { class: "fl-no", "aria-hidden": "true" }, pad(def.no)),
        h("h3", { id: "fl-card-" + def.no }, h("span", { class: "visually-hidden" }, pad(def.no) + " "), def.name,
          ph ? h("span", { class: "visually-hidden" }, "（" + (now ? "当前办理" : state === "done" ? "已完成" : "未开始") + "）") : null)),
      def.rows.map(row => rowNode(c, row, ctx)),
      holders.length && def.no !== 1 ? h("p", { class: "fl-small fl-who" }, "当前办理：" + holders.join("、")) : null,
      text || def.loop ? h("p", { class: ["fl-small", def.no === 1 && now && "fl-who"] }, text || null, def.loop ? loopNode(c, def.loop, ctx) : null) : null,
      ret ? h("p", { class: "fl-why" }, "本轮退回：" + (ret.feedback || "未填写原因"),
        returnTimes(c, def.loop.judge) > 1 ? `（本单累计退回 ${returnTimes(c, def.loop.judge)} 次）` : "") : null);
  }

  /* 旧版流程里同时进行的几组步骤（按 V1 服务端的流转）：画成分支，其余步骤按先后排 */
  const LEGACY_LANES = {
    2: [{ tag: "业务", keys: ["buyer"] }, { tag: "采购", keys: ["spec"] }, { tag: "QA", keys: ["checklist"] }],
    5: [{ tag: "签样", keys: ["our_sign_qty", "customer_sign_qty", "buy_signed"] }, { tag: "报告归档", keys: ["report", "archive"] }],
    7: [{ tag: "入库后", keys: ["qc"] }, { tag: "有效期登记后", keys: ["reminder"] }],
  };
  const LEGACY_LOOPS = { 3: { judge: "judge", text: "退回后重新寄样" }, 4: { judge: "test_decision", text: "不合格时由采购补样" } };
  /** 旧版流程（或步骤对不上四岗图时）：每个阶段按本单实际步骤排，并行的画成分支 */
  function legacyDefs(c) {
    const mk = t => pill(t.label || SP.stepTitle(t.key), t.key, t.key === "reminder"
      ? { acts: [], remind: true } : { acts: [t.key, ...actionsFor(c, t.key).map(a => a.key)] });
    return phaseList(c).map(ph => {
      const byKey = new Map(ph.steps.map(t => [t.key, t]));
      const lanes = (LEGACY_LANES[ph.no] || [])
        .map(l => ({ tag: l.tag, seq: l.keys.filter(k => byKey.has(k)).map(k => mk(byKey.get(k))) }))
        .filter(l => l.seq.length);
      const laneKeys = new Set(lanes.flatMap(l => l.seq.flatMap(p => p.keys)));
      const rest = ph.steps.filter(t => !laneKeys.has(t.key)).map(mk);
      const rows = [];
      if (rest.length) rows.push({ seq: rest });
      if (lanes.length > 1) rows.push({ label: "同时办理", lanes });
      else if (lanes.length) rows.push({ seq: lanes[0].seq });
      return {
        no: ph.no, name: ph.label, rows,
        text: ph.steps.length ? (lanes.length > 1 ? "分支同时办理。" : "") : "本单没有这一阶段的步骤。",
        loop: LEGACY_LOOPS[ph.no] && taskOf(c, LEGACY_LOOPS[ph.no].judge) ? LEGACY_LOOPS[ph.no] : null,
      };
    });
  }

  function legendNode(c, ctx, anyMine) {
    // 通用图的环节不能点，「打开一张打样单可按本单进度办理」已写在页头副标题里，这里只解释记号
    if (ctx.generic) return h("p", { class: "fl-legend" }, "分支表示并行办理，", SP.icon("refresh", "sm"), "表示退回后重办。");
    const item = (cls, text, kid) => h("li", { class: cls }, kid || h("i", { "aria-hidden": "true" }), text);
    return h("ul", { class: "fl-legend", "aria-label": "图例" },
      item("k-current", "当前办理"),
      item("k-done", "已完成"),
      item("k-wait", "未开始"),
      ctx.returns.length ? item("k-return", "退回重办") : null,
      anyMine ? item("k-mine", "可由你办理", SP.icon("arrowRight", "sm")) : null,
      h("li", { class: "k-hint" }, "点选环节查看办理页"));
  }

  function footNode(c, ctx, mapped) {
    const text = mapped ? "本轮签样已收件入库，且本轮 DSS 归档核对已完成；之后签样在签样库领用和归还。"
      : "有效期已登记，且资料归档已完成；之后仍可办理验货借还。";
    if (ctx.generic) return h("div", { class: "fl-foot" }, h("strong", {}, "案件归档"), h("span", {}, text));
    const archived = c.status === "archived";
    const cond = (label, key) => statusOf(c, key) === "done"
      ? h("span", { class: "tbadge green" }, SP.icon("check", "sm"), label)
      : SP.badge("待" + label, "gray");
    return h("div", { class: ["fl-foot", archived && "is-done"] },
      h("strong", {}, "案件归档"), h("span", {}, text),
      h("span", { class: "fl-conds" }, archived ? h("span", { class: "tbadge green" }, SP.icon("check", "sm"), "已归档")
        : mapped ? [cond("签样收件入库", "stock"), cond("本轮 DSS 归档核对", "archive")] : [cond("登记有效期", "validity"), cond("资料归档", "archive")]));
  }

  /** caseFrom：去案件页（流程页签、到期提醒）带的列表入口；formFrom：去表单带的当前页（表单「返回」回到全屏图） */
  function mapPanel(c, { caseFrom = "", formFrom = "", reminders } = {}) {
    const generic = !c;
    const mapped = generic || usesMap(c);
    const phases = generic ? null : phaseList(c);
    const ctx = { generic, caseFrom, formFrom, phases, returns: generic ? [] : liveReturns(c),
      due: generic ? [] : (reminders || []).filter(r => !r.case_id || r.case_id === c.id) };
    const defs = mapped ? null : legacyDefs(c);
    const top = mapped ? MAP_TOP : defs.slice(0, 4);
    const low = mapped ? MAP_LOW : defs.slice(4);
    const anyMine = !generic && (c.available_actions || []).length > 0;
    const testDone = phases && phases[3] && phases[3].status === "done";
    return h("section", { class: "fl-mapwrap", "aria-label": generic ? "打样全流程概览" : "本单打样流程" },
      h("div", { class: ["fl-map", generic && "is-generic", !mapped && "is-legacy"] },
        h("div", { class: "fl-line" },
          h("div", { class: "fl-lead" }, h("strong", {}, generic ? "流程全览" : c.title),
            generic ? null : h("span", {}, [c.style, c.customer, legacy(c) ? "旧版流程" : "四岗流程"].filter(Boolean).join(" · "))),
          legendNode(c, ctx, anyMine)),
        h("div", { class: "fl-grid fl-grid-top" }, top.map(d => cardNode(c, d, ctx))),
        h("div", { class: ["fl-join", testDone && "is-done"] }, mapped ? "测试通过后，接收报告并准备签样 ↓" : "测试通过后，进入签样与资料归档 ↓"),
        h("div", { class: "fl-grid fl-grid-low" }, low.map(d => cardNode(c, d, ctx))),
        footNode(c, ctx, mapped)));
  }

  const HEAD = { eyebrow: "流程全览", title: "打样完整流程", subtitle: "从采购通知到验货借还，选择一个环节查看对应的办理页面。" };
  // 通用流程图（列表页 ?view=flow）不对应具体打样单，环节胶囊只是文字，副标题不承诺能点进办理页
  const HEAD_GENERIC = { ...HEAD, subtitle: "从采购通知到验货借还的完整流程；打开一张打样单可按本单进度办理。" };

  SP.views.flow = async ({ route, isCurrent }) => {
    if (!route.caseId) {
      SP.crumb("流程全览");
      SP.setTitle("打样完整流程");
      SP.mount(SP.pageHead(HEAD_GENERIC), mapPanel(null));
      return;
    }
    const origin = originOf(route.from, route.caseId);
    const entry = origin.entry;
    SP.setNav(entry.nav); // from 可能是案件页地址（里面再带列表入口），导航高亮按最初的入口
    SP.crumb(entry, "流程全览");
    SP.setTitle("打样完整流程");
    SP.showLoading("正在读取流程…");
    let detail;
    try {
      detail = await SP.data.case(route.caseId);
      // 写操作后缓存里只换了案件本体（stale），到期提醒等仍是旧的：重读一次
      if (detail && detail.stale) detail = await SP.data.case(route.caseId, { force: true });
    } catch (err) {
      if (!isCurrent()) return;
      const hidden = err.status === 404 || err.status === 403;
      const retry = hidden ? null : () => { SP.data.invalidate(route.caseId); SP.render(); };
      SP.mount(SP.pageHead(HEAD), SP.fail(err, retry),
        hidden ? h("div", { class: "fl-missing" },
          h("p", {}, "这张打样单可能已被删除，或者你不是本单的经办人。被指定为经办人后，可以在案件台账里找到它。"),
          SP.button("返回案件台账", { variant: "ghost", icon: "arrowLeft", href: SP.url.home() })) : null);
      SP.crumb(entry, hidden ? "找不到打样单" : "流程全览");
      return;
    }
    if (!isCurrent()) return;
    const c = detail.case;
    const { back, caseHref } = origin;
    SP.crumb(entry, { label: c.title, href: caseHref }, "流程全览");
    SP.setTitle(c.title + " · 完整流程");
    SP.mount(SP.pageHead({ ...HEAD, actions: [navLink(SP.button(back.label, { variant: "ghost", icon: "arrowLeft", href: back.href }), back.href)] }),
      // 去表单带全屏图地址（表单显示「返回流程图」），其中的 from 只留列表入口，来回切换时地址不会越套越长
      mapPanel(c, { caseFrom: entry.from, formFrom: SP.url.case(c.id, { view: "flow", from: entry.from }), reminders: detail.reminders }));
  };
})();
