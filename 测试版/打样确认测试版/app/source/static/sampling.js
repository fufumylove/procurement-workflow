"use strict";
/*
 * 打样确认 · 蓝白版前端核心。
 *
 * 这里只放外框、路由、接口、通用组件和业务数据辅助；各视图在 static/sampling/*.js 里
 * 注册到 SamplingUI.views，由 render() 按地址分派：
 *   列表页  {base}?view=cases|todo|reminders|create|flow|stock → views.cases / todo / reminders / create / flow / stock
 *           {base}?view=stock&case=<id>&act=borrow|return  → views.stockform（QC、管理员在签样库登记领用、归还）
 *   案件页  {base}/<id>                                    → views.case（?tab=overview|team|flow|files|ledger|history）
 *           {base}/<id>?act=<动作键>                        → views.form（办理表单）
 *           {base}/<id>?view=flow                          → views.flow（本案全屏流程图）
 *           {base}/<id>?view=expiry&kind=sample|test       → views.expiry（到期提醒详情）
 * 列表页之间、列表与案件之间整页跳转；同一页内换页签、开表单、翻页、筛选用 history.pushState。
 * 所有角色和动作以接口返回为准：前端隐藏按钮不能替代后端校验。
 */
(() => {
  const doc = document;
  const boot = JSON.parse(doc.getElementById("sampling-boot").textContent);
  const base = String(boot.base_url || "").replace(/\/$/, "");
  const SP = window.SamplingUI = { boot, base, views: {}, version: "bluewhite-1" };
  const userId = String(boot.actor.id);
  SP.userId = userId;
  SP.isAdmin = boot.actor.role === "admin";
  /** QC 不担任案件岗位，在签样库里为全部已入库签样登记领用和归还 */
  SP.isQC = !!boot.actor.is_qc;
  /** 能否新建打样单：管理员，或能担任三个岗位之一的同事（服务端按部门给出） */
  SP.canCreate = boot.can_create !== false;
  /** 签样库：所有人都能看；QC 和管理员能登记领用和归还 */
  SP.hasLedger = boot.ledger !== false;
  SP.canRegisterLoans = !!boot.ledger_register;

  /* ======================= DOM ======================= */
  const PROPS = new Set(["value", "checked", "selected", "disabled", "indeterminate"]);
  /** h("div", {class:"x", text:"…", onclick, dataset:{…}, "aria-label":"…"}, ...children) */
  function h(tag, props, ...kids) {
    if (props == null || typeof props !== "object" || props instanceof Node || Array.isArray(props)) {
      if (props != null) kids.unshift(props);
      props = {};
    }
    const el = doc.createElement(tag);
    const late = [];
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = Array.isArray(v) ? v.filter(Boolean).join(" ") : String(v);
      else if (k === "text") el.textContent = String(v);
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (PROPS.has(k)) late.push([k, v]);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    append(el, kids);
    for (const [k, v] of late) el[k] = v;
    return el;
  }
  function append(el, kids) {
    for (const kid of [kids].flat(Infinity)) {
      if (kid == null || kid === false || kid === "") continue;
      el.append(kid instanceof Node ? kid : String(kid));
    }
    return el;
  }
  SP.h = h;
  SP.append = append;
  SP.$ = sel => doc.querySelector(sel);

  /* ======================= 图标（描边，24 网格） ======================= */
  const ICONS = {
    folder: ["M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.2h7.5A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"],
    clipboard: ["M9 3.5h6v3H9z", "M8 5H6.5A1.5 1.5 0 0 0 5 6.5v13A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 17.5 5H16", "m9 13.5 2 2 4-4"],
    bell: ["M6 9a6 6 0 1 1 12 0c0 6.5 2.5 8 2.5 8h-17S6 15.5 6 9", "M10.3 20.5a1.9 1.9 0 0 0 3.4 0"],
    flow: ["M10 3h4v4h-4z", "M3.5 17h5v4h-5z", "M15.5 17h5v4h-5z", "M12 7v4.5", "M6 17v-3h12v3"],
    arrowRight: ["M5 12h14", "m13 6 6 6-6 6"],
    arrowLeft: ["M19 12H5", "m11 18-6-6 6-6"],
    check: ["m5 12.5 4.5 4.5L19 7.5"],
    x: ["M18 6 6 18", "m6 6 12 12"],
    upload: ["M12 15V4", "m7 9 5-5 5 5", "M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"],
    download: ["M12 4v11", "m7 10 5 5 5-5", "M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"],
    file: ["M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z", "M14 3v5h5"],
    search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "m20 20-4.2-4.2"],
    trash: ["M4 7h16", "M10 11v6", "M14 11v6", "M6 7l.9 12.2A2 2 0 0 0 8.9 21h6.2a2 2 0 0 0 2-1.8L18 7", "M9 7V4.5h6V7"],
    users: ["M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M2.5 21a6.5 6.5 0 0 1 13 0", "M16 3.3a4 4 0 0 1 0 7.4", "M18 14.5a6.5 6.5 0 0 1 3.5 6.5"],
    refresh: ["M20.5 12a8.5 8.5 0 1 1-2.5-6", "M20.5 4v5h-5"],
    alert: ["M12 9v4", "M12 17h.01", "M10.3 4 2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0z"],
    info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5", "M12 7.5h.01"],
    clock: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 7v5l3 2"],
    calendar: ["M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v12a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z", "M8 3v4", "M16 3v4", "M4 10h16"],
    chevronDown: ["m6 9 6 6 6-6"],
    chevronRight: ["m9 6 6 6-6 6"],
    plus: ["M12 5v14", "M5 12h14"],
    external: ["M14 4h6v6", "M20 4l-9 9", "M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"],
    box: ["M12 3 20 7.5v9L12 21l-8-4.5v-9z", "M4 7.5 12 12l8-4.5", "M12 12v9"],
    swap: ["M7 7h13", "m16 3 4 4-4 4", "M17 17H4", "m8 13-4 4 4 4"],
    expand: ["M4 9V4h5", "M20 9V4h-5", "M4 15v5h5", "M20 15v5h-5"],
    history: ["M3.5 12a8.5 8.5 0 1 0 2.5-6", "M3.5 4v4h4", "M12 7.5V12l3 2"],
    paperclip: ["m20 11.5-8.3 8.3a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"],
    undo: ["M9 14 4 9l5-5", "M4 9h10a6 6 0 0 1 0 12h-3"],
    home: ["M3 11 12 3.5 21 11", "M5.5 9.5V20h13V9.5"],
    image: ["M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z", "m4 16 4.5-4.5 3.5 3.5 2.5-2.5L20 18", "M15.5 9.5h.01"],
  };
  /** icon("flow") → <svg class="ico">；第二个参数可以加 class，例如 "sm" */
  function icon(name, cls) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "ico" + (cls ? " " + cls : ""));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    for (const d of ICONS[name] || ICONS.info) {
      const path = doc.createElementNS(ns, "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    return svg;
  }
  SP.icon = icon;

  /* ======================= 文案、人员、格式 ======================= */
  const people = new Map((boot.users || []).map(u => [String(u.id), u]));
  SP.person = id => {
    if (id == null || id === "") return "待指定";
    const u = people.get(String(id));
    return u ? (u.display_name || u.username) : "员工 #" + id;
  };
  SP.initial = name => String(name || "?").trim().slice(0, 1) || "?";
  /** 把名字放进中文句子：名字首尾是英文或数字（QA1、业务1）时和相邻汉字之间补一个空格，
   *  与「第 1 轮」「提供 Spec」的写法一致；中文名字原样拼接。可作模板标签，也可传 [前, 后] 数组。 */
  const CJK = /[\u3400-\u9fff]/, ASC = /[A-Za-z0-9]/;
  SP.says = (parts, ...names) => parts.reduce((out, part, i) => {
    const n = String(names[i - 1] ?? "");
    const lead = CJK.test(out.slice(-1)) && ASC.test(n.charAt(0)) ? " " : "";
    const tail = ASC.test(n.slice(-1)) && CJK.test(part.charAt(0)) ? " " : "";
    return out + lead + n + tail + part;
  });
  SP.users = () => boot.users || [];
  /** 某个岗位可选的同事：服务端按部门过滤好的名单（业务部门只列营销，我方 QA 只列质检里的 QA，采购跟单员只列采购） */
  SP.candidates = role => ((boot.role_candidates || {})[role] || []).map(id => people.get(String(id))).filter(Boolean);
  /** QC 验货借还是 QC 共用的签样库操作，不挂在某个人身上 */
  const SHARED_ROLES = new Set(["qc"]);
  SP.isSharedRole = role => SHARED_ROLES.has(role);
  /** 步骤经办人的显示名：共用岗位写「QC 共用」，其余写本单经办人 */
  SP.holderName = (c, role) => (SP.isSharedRole(role) ? "QC 共用" : SP.person(SP.holder(c, role)));
  const LEGACY_ROLES = { customer_qa: "对方 QA（旧单）" };
  SP.roleName = role => (boot.roles || {})[role] || LEGACY_ROLES[role] || "经办人";
  SP.roleOrder = () => boot.role_order || Object.keys(boot.roles || {});
  SP.fieldLabel = key => (boot.field_labels || {})[key] || key;
  SP.fileLabel = kind => (boot.file_labels || {})[kind] || "业务附件";
  SP.decisionLabel = v => (boot.decision_labels || {})[v] || v || "—";
  SP.uploadHint = () => {
    const exts = (boot.upload_extensions || []).map(e => String(e).replace(".", "").toUpperCase());
    return (exts.length ? "支持 " + exts.join("、") + "，" : "") + "单个文件不超过 " + (boot.upload_max_mb || 20) + " MB。";
  };
  SP.uploadAccept = () => (boot.upload_extensions || []).join(",");
  SP.fmtDate = value => {
    if (!value) return "—";
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
    return m ? `${m[1]}-${m[2]}-${m[3]}` : String(value);
  };
  SP.fmtDateTime = value => {
    if (!value) return "—";
    const d = new Date(value);
    if (Number.isNaN(+d)) return String(value);
    const p = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
    const g = t => (p.find(x => x.type === t) || {}).value || "";
    return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`;
  };
  SP.today = () => {
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    return p; // YYYY-MM-DD
  };
  SP.daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
  SP.fileSize = bytes => {
    const n = Number(bytes) || 0;
    if (!n) return "";
    return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  };
  SP.fileExt = name => ((/\.([a-z0-9]+)$/i.exec(String(name || "")) || [])[1] || "file").toLowerCase();

  /* ======================= 地址与路由 ======================= */
  const caseIdFromPath = () => {
    const rest = location.pathname.slice(base.length).replace(/^\/+/, "");
    return rest ? decodeURIComponent(rest.split("/")[0]) : null;
  };
  /** 当前地址解析成路由对象 */
  function route() {
    const p = new URL(location.href).searchParams;
    const caseId = boot.case_id || caseIdFromPath();
    return {
      caseId,
      view: p.get("view") || "",
      tab: p.get("tab") || "overview",
      act: p.get("act") || "",
      kind: p.get("kind") || "",
      q: p.get("q") || "",
      status: p.get("status") || "",
      stockCase: p.get("case") || "",
      page: Math.max(1, parseInt(p.get("page"), 10) || 1),
      from: safeFrom(p.get("from")),
      drawer: p.get("drawer") || "",
      params: p,
    };
  }
  SP.route = route;
  function safeFrom(value) {
    // 只接受本模块里的列表地址，防止被拼成外部跳转。
    if (!value) return "";
    try {
      const u = new URL(value, location.origin);
      if (u.origin !== location.origin) return "";
      if (u.pathname !== base && !u.pathname.startsWith(base + "/")) return "";
      return u.pathname + u.search;
    } catch (_) { return ""; }
  }
  const query = params => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "" && v !== false) q.set(k, String(v));
    const s = q.toString();
    return s ? "?" + s : "";
  };
  SP.url = {
    home: params => (base || "/") + query(params),
    case: (id, params) => base + "/" + encodeURIComponent(id) + query(params),
    file: (caseId, fileId) => base + "/api/cases/" + encodeURIComponent(caseId) + "/files/" + encodeURIComponent(fileId),
    /** 在浏览器里打开：图片和 PDF 直接显示（缩略图、预览），其他类型仍是下载 */
    view: (caseId, fileId) => base + "/api/cases/" + encodeURIComponent(caseId) + "/files/" + encodeURIComponent(fileId) + "/view",
    /** 当前页面地址（作为 from 带到案件页，返回时恢复筛选和页码） */
    here: () => location.pathname + location.search,
  };
  /** 同一页面内改参数（换页签、开表单、翻页）；replace=true 时不新增历史记录 */
  SP.setParams = (changes, { replace = false, keep = true, render: rerender = true } = {}) => {
    const u = new URL(location.href);
    const p = keep ? u.searchParams : new URLSearchParams();
    for (const [k, v] of Object.entries(changes)) {
      if (v == null || v === "" || v === false) p.delete(k);
      else p.set(k, String(v));
    }
    const next = u.pathname + (p.toString() ? "?" + p.toString() : "");
    history[replace ? "replaceState" : "pushState"](null, "", next);
    if (rerender) render();
  };
  /** 整页跳转 */
  SP.go = href => { location.assign(href); };
  /** 返回地址：优先 from，其次案件台账 */
  SP.backHref = r => (r || route()).from || SP.url.home();
  const decodeAll = value => {
    let cur = String(value || ""), prev = "";
    for (let i = 0; i < 6 && cur !== prev; i++) { prev = cur; try { cur = decodeURIComponent(cur); } catch (_) { break; } }
    return cur;
  };
  /** 来源入口：{href, nav:"cases"|"todo"|"reminders", label, isCase}；嵌套的 from 逐层解开判断最初的入口 */
  SP.entryOf = from => {
    const href = safeFrom(from) || SP.url.home();
    const flat = decodeAll(href);
    const nav = /[?&]view=todo\b/.test(flat) ? "todo" : /[?&]view=reminders\b/.test(flat) ? "reminders" : /[?&]view=stock\b/.test(flat) ? "stock" : "cases";
    const path = href.split("?")[0];
    const isCase = path.length > base.length + 1 && path.startsWith(base + "/");
    const label = isCase ? "返回案件" : nav === "todo" ? "我的待办" : nav === "reminders" ? "到期提醒" : nav === "stock" ? "签样库" : "案件台账";
    let listHref = href;
    for (let i = 0; i < 6; i++) {
      const u = new URL(listHref, location.origin);
      if (u.pathname === base || u.pathname === base + "/") break;
      listHref = safeFrom(u.searchParams.get("from")) || SP.url.home(nav === "cases" ? {} : { view: nav });
    }
    return { href, nav, label, isCase, listHref };
  };

  /* ======================= 接口 ======================= */
  async function api(path, body) {
    const options = { headers: { Accept: "application/json" }, credentials: "same-origin" };
    if (body !== undefined) {
      options.method = "POST";
      options.headers["X-CSRF-Token"] = boot.csrf;
      if (body instanceof FormData) options.body = body;
      else { options.headers["Content-Type"] = "application/json"; options.body = JSON.stringify(body); }
    }
    let response;
    try {
      response = await fetch(base + path, options);
    } catch (_) {
      const err = new Error(body === undefined ? "网络连接中断，请检查网络后重试。" : "网络连接中断，提交结果不确定。请刷新案件，看办理历史是否已有这条记录，再决定是否重交。");
      err.status = 0;
      throw err;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const fallback = response.status === 403 && !data ? "页面已过期或登录状态已变，请刷新页面后再操作。"
        : response.status === 403 ? "当前账号无权办理这一步，请核对登录账号和本单经办人。"
        : response.status === 404 ? "找不到这张打样单，可能已被删除或你不是本单参与人。"
        : response.status === 409 ? "打样单已被其他人更新，请核对最新内容后再提交。"
        : response.status === 413 ? "文件超过大小限制。" : "暂时无法完成，请稍后重试。";
      const err = new Error((data && data.error) || fallback);
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data;
  }
  SP.api = api;
  SP.apiPath = id => "/api/cases/" + encodeURIComponent(id);

  /* ======================= 数据缓存 ======================= */
  const cache = { overview: null, cases: new Map(), ledger: null };
  SP.data = {
    /** {cases:[卡片+available_actions], reminders:[…]} */
    overview: async ({ force = false } = {}) => {
      if (!cache.overview || force) cache.overview = api("/api/cases").catch(err => { cache.overview = null; throw err; });
      return cache.overview;
    },
    /** 签样库 {items:[{id, revision, title, style, customer, status, round, batches:[{batch, quantity}], stock:{location,quantity,date},
     *  available, lent, expiries:{sample,test}, loans, can_open, actions}]}；actions 是 QC 和管理员能办的领用 / 归还表单，其他人为空；
     *  can_open 表示本人能不能打开这张案件 */
    ledger: async ({ force = false } = {}) => {
      if (!cache.ledger || force) cache.ledger = api("/api/ledger").catch(err => { cache.ledger = null; throw err; });
      return cache.ledger;
    },
    /** {case, history, reminders}；case 带 available_actions（含 fields）、upload_kinds 和 can_manage */
    case: async (id, { force = false } = {}) => {
      if (!cache.cases.has(id) || force) cache.cases.set(id, api(SP.apiPath(id)).catch(err => { cache.cases.delete(id); throw err; }));
      return cache.cases.get(id);
    },
    /** 写操作成功后调用：把接口返回的最新案件放进缓存，并让列表数据失效 */
    accept: (id, caseBody) => {
      cache.overview = null;
      const prev = cache.cases.get(id);
      if (caseBody && prev) cache.cases.set(id, prev.then(d => ({ ...d, case: caseBody, stale: true })).catch(() => ({ case: caseBody, history: [], reminders: [], stale: true })));
      else cache.cases.delete(id);
    },
    invalidate: id => { cache.overview = null; cache.ledger = null; if (id) cache.cases.delete(id); else cache.cases.clear(); },
  };

  /* ======================= 业务数据辅助 ======================= */
  const version = c => Number(c && c.workflow_version) || 1;
  SP.versionOf = version;
  /** 按流程版本的步骤顺序列出任务：[{key,label,role,status,data}] */
  SP.tasks = c => {
    const order = (boot.step_orders || {})[version(c)] || Object.keys((c && c.tasks) || {});
    return order.filter(k => c.tasks && c.tasks[k]).map(k => ({ key: k, ...c.tasks[k] }));
  };
  SP.openTasks = c => SP.tasks(c).filter(t => t.status === "ready" || t.status === "active");
  SP.holder = (c, role) => (c && c.roles ? c.roles[role] : undefined);
  SP.rolesOf = (c, uid = userId) => Object.entries((c && c.roles) || {}).filter(([, v]) => String(v) === String(uid)).map(([k]) => k);
  SP.isMember = (c, uid = userId) => SP.rolesOf(c, uid).length > 0;
  /** 删除、恢复、更换经办人：本单业务部门经办人或管理员（接口给出 can_manage，服务端仍复核） */
  SP.canManage = c => (c && c.can_manage != null ? !!c.can_manage : SP.isAdmin || String(SP.holder(c, "business")) === userId);
  SP.canDelete = SP.canManage;
  /** 软删除：从列表移走，办理历史和附件都保留，可在「已删除」里恢复 */
  SP.isDeleted = c => !!(c && c.deleted);
  SP.attachment = (c, id) => ((c && c.attachments) || []).find(a => String(a.id) === String(id));
  SP.filesOf = (c, kind) => ((c && c.attachments) || []).filter(a => !kind || a.kind === kind);
  const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp"]);
  SP.isImage = name => IMAGE_EXT.has(SP.fileExt(name));
  /** 能在浏览器里直接打开的文件（图片、PDF）：用 SP.url.view；其余用 SP.url.file 下载 */
  SP.canPreview = name => SP.isImage(name) || SP.fileExt(name) === "pdf";
  SP.imageAccept = () => (boot.image_extensions || [".jpg", ".jpeg", ".png", ".webp"]).join(",");
  /** 版本号：打样设计稿资料和样品图片按“同名文件”编号（同一份文件重新上传算新版本，不同文件并列），
   *  其余类别（Spec、Checklist、报告…）按同类上传先后编号。返回 "V1"、"V2"…；找不到返回 "" */
  const BY_NAME = new Set(["artwork", "sample_image"]);
  SP.fileVersion = (c, file) => {
    if (!file) return "";
    const key = f => String(f.name || "").toLowerCase();
    const same = SP.filesOf(c, file.kind).filter(f => !BY_NAME.has(file.kind) || key(f) === key(file));
    const i = same.findIndex(f => String(f.id) === String(file.id));
    return i < 0 ? "" : "V" + (i + 1);
  };

  /* 7 个阶段（与原型一致）。V1 旧单的步骤也落到同一组阶段里。 */
  const PHASES = [
    { no: 1, key: "notice", label: "打样通知", short: "打样通知" },
    { no: 2, key: "prepare", label: "样品与资料准备", short: "资料准备" },
    { no: 3, key: "qa", label: "QA 样确认", short: "QA 样确认" },
    { no: 4, key: "test", label: "测试样与实验室测试", short: "测试样与送检" },
    { no: 5, key: "signed", label: "签样与资料归档", short: "签样与归档" },
    { no: 6, key: "stock", label: "有效期与入库", short: "有效期与入库" },
    { no: 7, key: "qc", label: "验货借还与到期提醒", short: "验货与提醒" },
  ];
  const STEP_PHASE = {
    notice: 1, buyer: 2, spec: 2, checklist: 2, qa_sample: 3, receive: 3, judge: 3, client_result: 5,
    our_test_qty: 4, business_test_qty: 4, customer_test_qty: 4, buy_test: 4, lab: 4, test_decision: 4,
    report: 5, our_sign_qty: 5, customer_sign_qty: 5, buy_signed: 5, sign_receive: 5, archive: 5,
    client_sign_receive: 5, sign_decision: 5, sign_return: 5, sign_back: 5,
    validity: 6, stock: 6, qc: 7, reminder: 7,
  };
  /** 动作键 → 所属步骤（revise_spec → spec，sign_ship → sign_receive，borrow/return → qc） */
  const ACTION_STEP = { revise_spec: "spec", revise_checklist: "checklist", sign_ship: "sign_receive", borrow: "qc", return: "qc" };
  SP.PHASES = PHASES;
  SP.stepOfAction = key => ACTION_STEP[key] || key;
  SP.phaseOf = key => PHASES[(STEP_PHASE[SP.stepOfAction(key)] || 1) - 1];
  /** 每个阶段的实际状态：done / current / waiting；current 里如有退回待重办，returned=true */
  SP.phases = c => {
    const tasks = SP.tasks(c);
    const returns = SP.openReturns(c);
    return PHASES.map(ph => {
      const steps = tasks.filter(t => (STEP_PHASE[t.key] || 0) === ph.no);
      // 到期提醒由系统自动发出，不算需要人办的进行中环节。
      const open = steps.filter(t => (t.status === "ready" || t.status === "active") && t.key !== "reminder");
      const done = steps.filter(t => t.status === "done" || (t.key === "reminder" && t.status === "active"));
      let status = "waiting";
      if (open.length) status = "current";
      else if (steps.length && done.length === steps.length) status = "done";
      else if (ph.no === 7 && c.status === "archived") status = "done";
      const returned = returns.some(r => (STEP_PHASE[r.step] || 0) === ph.no);
      return { ...ph, steps, open, done, status, returned };
    });
  };
  /** 案件当前所在阶段号：最靠前的进行中阶段；都完成时为 7 */
  SP.currentPhase = c => {
    const list = SP.phases(c);
    const cur = list.find(p => p.status === "current" && p.no < 7) || list.find(p => p.status === "current");
    if (cur) return cur.no;
    const lastDone = [...list].reverse().find(p => p.status === "done");
    return lastDone ? Math.min(7, lastDone.no + (lastDone.no < 7 ? 1 : 0)) : 1;
  };

  /** 各判定步骤最近一次的结果：[{step,label,decision,feedback,requirements,at,actor_id,round}] */
  SP.decisions = c => {
    const latest = new Map();
    for (const e of (c && c.history) || []) if (e.data && e.data.decision) latest.set(e.step, e);
    return [...latest.values()].map(e => ({ step: e.step, label: e.label, decision: e.data.decision, feedback: e.data.feedback || "", requirements: e.data.requirements || "", at: e.at, actor_id: e.actor_id, round: e.data.signed_round || null }));
  };
  /** 退回后还没重办的事项（退回原因 + 接手的重办步骤），重办提交后就不再返回。用于橙色退回提示。 */
  // 判定退回 → 接手重办的步骤。V3 把客户签样判定合进「客户判定、寄回并收件」（client_result）；sign_decision 留给历史记录
  const REWORK = { judge: "qa_sample", test_decision: "buy_test", sign_decision: "buy_signed", client_result: "buy_signed" };
  SP.openReturns = c => {
    const out = [];
    const hist = (c && c.history) || [];
    for (const [judgeStep, redo] of Object.entries(REWORK)) {
      let lastJudge = -1, lastRedo = -1;
      hist.forEach((e, i) => { if (e.step === judgeStep && e.data && e.data.decision) lastJudge = i; if (e.action === redo) lastRedo = i; });
      if (lastJudge < 0) continue;
      const e = hist[lastJudge];
      if (e.data.decision !== "return") continue;
      const task = c.tasks && c.tasks[redo];
      // 退回之后重办动作已经提交过，就不再是“待重办”（等的是下一次判定）。
      if (lastRedo > lastJudge) continue;
      out.push({ step: judgeStep, redo, label: e.label, feedback: e.data.feedback || "", requirements: e.data.requirements || "", at: e.at, actor_id: e.actor_id, round: e.data.signed_round || null, pending: true, redoRole: task ? task.role : "" });
    }
    return out;
  };

  /** 动作的页面标题（取自草图），退回、重寄、补样、复核等变体按本轮数据显示 */
  const TITLES = {
    notice: "登记打样通知", buyer: "核对买手确认样", spec: "提供 Spec 规格资料", checklist: "编制 Checklist",
    revise_spec: "更新 Spec 版本", revise_checklist: "更新 Checklist 版本", qa_sample: "制作并寄送 QA 样",
    receive: "登记客户接收 QA 样", judge: "登记 QA 样判定", our_test_qty: "提报测试样数量",
    business_test_qty: "确认测试样数量", customer_test_qty: "提出测试样数量", buy_test: "采购并交付测试样",
    lab: "登记实验室测试", test_decision: "判定测试样是否合格", report: "接收实验室测试报告",
    our_sign_qty: "确定签样数量", customer_sign_qty: "确认签样数量", buy_signed: "采购签样",
    sign_receive: "接收采购签样", sign_ship: "寄出签样", archive: "DSS 归档核对",
    client_result: "客户判定、寄回并收件",
    client_sign_receive: "登记客户收到签样", sign_decision: "登记客户签样判定", sign_return: "登记客户签字并寄回",
    sign_back: "接收客户寄回的签样", validity: "登记签样及测试有效期", stock: "签样收件入库",
    borrow: "登记 QC 领用", return: "登记 QC 归还", qc: "签样库借还",
  };
  // 第二轮走查前（V2）的叫法：旧单的办理历史里仍会出现
  const V2_TITLES = { our_test_qty: "提出测试样数量", buy_signed: "分两批采购签样", archive: "归档并登记 DSS 上传" };
  SP.actionTitle = (c, action) => {
    const key = typeof action === "string" ? action : action.key;
    const fallback = typeof action === "string" ? key : action.label;
    if (version(c) < 2) {
      // 草图标题按四岗版写；旧单（V1）沿用服务端的环节名，例如 V1 的 our_test_qty 是「确认测试样数量」。
      const legacy = c && c.tasks && c.tasks[SP.stepOfAction(key)];
      if (fallback && fallback !== key) return fallback;
      return (legacy && legacy.label) || TITLES[key] || key;
    }
    const ret = SP.openReturns(c).find(r => r.redo === key && r.pending);
    if (ret && key === "qa_sample") return "重新寄送 QA 样";
    if (ret && key === "buy_test") return "重新交付测试样";
    if (ret && key === "buy_signed") return version(c) >= 3 ? "重新采购签样" : "重新采购两批签样";
    const ourQty = c.tasks && c.tasks.our_test_qty, bizQty = c.tasks && c.tasks.business_test_qty;
    if (key === "our_test_qty" && ourQty && ourQty.status === "ready" && bizQty && bizQty.data && bizQty.data.quantity != null) return "复核调整后的数量";
    if (version(c) === 2 && V2_TITLES[key]) return V2_TITLES[key];
    return TITLES[key] || fallback || key;
  };
  SP.stepTitle = key => TITLES[key] || key;
  const OPTIONAL_ACTIONS = new Set(["revise_spec", "revise_checklist"]);
  const ONGOING_ACTIONS = new Set(["borrow", "return", "sign_ship"]);
  /** 可办动作排序：必办环节按流程顺序在前，补登寄出与 QC 借还其次，可选的“更新版本”最后 */
  SP.sortActions = (c, actions) => {
    const order = (boot.step_orders || {})[version(c)] || [];
    const rank = a => {
      const step = SP.stepOfAction(a.key);
      const pos = order.indexOf(step);
      const group = OPTIONAL_ACTIONS.has(a.key) ? 2 : ONGOING_ACTIONS.has(a.key) ? 1 : 0;
      return [group, pos < 0 ? 999 : pos, a.key === "return" ? 1 : 0];
    };
    return [...(actions || [])].sort((x, y) => {
      const a = rank(x), b = rank(y);
      return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    });
  };
  SP.isOptionalAction = key => OPTIONAL_ACTIONS.has(key);

  /** 签样轮次：Map(round → 该轮事件)；status: {returned, decision, feedback} */
  SP.signedRounds = c => {
    const rounds = new Map();
    for (const e of (c && c.history) || []) {
      const r = e.data && e.data.signed_round;
      if (!r) continue;
      if (!rounds.has(r)) rounds.set(r, []);
      rounds.get(r).push(e);
    }
    return rounds;
  };
  SP.roundStatus = events => {
    const list = events || [];
    // V3 在「客户判定、寄回并收件」里判定；旧单的判定在 sign_decision
    const judged = list.filter(e => (e.action === "sign_decision" || e.action === "client_result") && e.data && e.data.decision);
    const last = judged[judged.length - 1];
    const decision = last ? last.data.decision : "";
    return { returned: decision === "return", decision, feedback: String((last && last.data.feedback) || "") };
  };
  /** 签样库存：入库数、借出未还、可领 */
  SP.stock = c => {
    const stock = c && c.tasks && c.tasks.stock;
    const stocked = stock && stock.status === "done" ? Number(stock.data.quantity) || 0 : 0;
    const out = ((c && c.loans) || []).filter(l => !l.returned_on).reduce((n, l) => n + (Number(l.quantity) || 0), 0);
    return { stocked, out, available: Math.max(0, stocked - out), location: stock && stock.data ? stock.data.stock_location || "" : "", done: !!(stock && stock.status === "done") };
  };
  /** 办理历史：把数据库事件（新的在前）与案件内的办理记录对齐，得到可读条目 */
  SP.historyEntries = (c, events) => {
    const actions = [...((c && c.history) || [])].reverse();
    return (events || []).map(ev => {
      if (ev.action === "create") return { kind: "create", label: "创建打样案件", at: ev.created, actor_id: ev.actor_id, data: null };
      if (ev.action === "upload") return { kind: "upload", label: "上传" + SP.fileLabel(ev.payload && ev.payload.kind), file: ev.payload, at: ev.created, actor_id: ev.actor_id, data: null };
      // 删除、恢复、更换经办人只记在数据库事件里，不占案件内的办理记录（c.history）
      if (ev.action === "delete") return { kind: "delete", label: "删除打样单", at: ev.created, actor_id: ev.actor_id, data: null };
      if (ev.action === "restore") return { kind: "restore", label: "恢复打样单", at: ev.created, actor_id: ev.actor_id, data: null };
      if (ev.action === "reassign") {
        const p = ev.payload || {};
        return { kind: "reassign", label: "更换" + SP.roleName(p.role), role: p.role, from: p.from, to: p.to, at: ev.created, actor_id: ev.actor_id, data: null };
      }
      const a = actions.shift();
      return a ? { kind: "action", ...a } : { kind: "action", label: "办理记录", at: ev.created, actor_id: ev.actor_id, data: ev.payload };
    });
  };
  /** 字段值的展示文本（附件、日期、判定、人员） */
  SP.valueText = (c, key, value) => {
    if (value == null || value === "") return key === "due" ? "未设定" : "—";
    if (Array.isArray(value)) return value.map(v => SP.valueText(c, key, v)).join("、") || "—";
    const file = SP.attachment(c, value);
    if (file) return file.name;
    if (key === "decision") return SP.decisionLabel(value);
    if (key === "actor_id" || key === "uploader_id") return SP.person(value);
    if (typeof value === "boolean") return value ? "是" : "否";
    if (typeof value === "object") return Object.values(value).filter(v => typeof v !== "object").join("、");
    return String(value);
  };

  /* ======================= 通用组件 ======================= */
  SP.badge = (text, tone) => h("span", { class: ["tbadge", tone] }, text);
  SP.ownerLabel = text => h("span", { class: "ownerlabel" }, text);
  /** 按钮或链接：{variant:"primary"|"ghost"|"danger"|"link", icon, iconAfter, href, onClick, type, small, disabled} */
  SP.button = (label, opts = {}) => {
    const cls = { primary: "primary", ghost: "ghost", danger: "dangerbtn", "danger-soft": "dangerbtn soft", link: "linkbtn" }[opts.variant || "primary"];
    const kids = [opts.icon ? icon(opts.icon, "sm") : null, h("span", { class: "btxt" }, label), opts.iconAfter ? icon(opts.iconAfter, "sm") : null];
    if (opts.href) return h("a", { class: [cls, opts.small && "small", opts.class], href: opts.href, "aria-label": opts.ariaLabel }, kids);
    return h("button", { class: [cls, opts.small && "small", opts.class], type: opts.type || "button", onclick: opts.onClick, disabled: opts.disabled, "aria-label": opts.ariaLabel }, kids);
  };
  /** 提交中：禁用按钮并换成忙碌文字，返回恢复函数 */
  SP.busy = (btn, text = "正在提交…") => {
    if (!btn) return () => {};
    const label = btn.querySelector(".btxt");
    const before = label ? label.textContent : btn.textContent;
    btn.disabled = true;
    btn.classList.add("busy");
    btn.setAttribute("aria-busy", "true");
    if (label) label.textContent = text;
    return () => {
      btn.disabled = false;
      btn.classList.remove("busy");
      btn.removeAttribute("aria-busy");
      if (label) label.textContent = before;
    };
  };
  /** 页头：{eyebrow, title, subtitle, actions:[节点]} */
  SP.pageHead = ({ eyebrow, title, subtitle, actions }) => h("header", { class: "pagehead" },
    h("div", {},
      eyebrow ? h("div", { class: "eyebrow" }, h("i"), eyebrow) : null,
      h("h1", { id: "sp-title" }, title),
      subtitle ? h("p", { class: "subtitle" }, subtitle) : null),
    actions && actions.length ? h("div", { class: "headactions" }, actions) : null);
  /** 面板：{title, badge, children, foot, class, id, headExtra} */
  SP.panel = ({ title, badge, children, foot, cls, id, headExtra }) => h("section", { class: ["panel", cls], id },
    h("div", { class: "panelbody" },
      title ? h("div", { class: "paneltitle" }, h("h2", {}, title), headExtra || null, badge ? SP.ownerLabel(badge) : null) : null,
      children,
      foot ? h("div", { class: "actions" }, foot) : null));
  /** 表格：{columns:[{label, render(row) → 节点/文本, cls}], rows, empty, caption, rowHref(row)} */
  SP.table = ({ columns, rows, empty, caption, rowHref }) => {
    if (!rows || !rows.length) return empty || SP.empty({ title: "暂无记录" });
    return h("div", { class: "twrap" }, h("table", {},
      caption ? h("caption", { class: "visually-hidden" }, caption) : null,
      h("thead", {}, h("tr", {}, columns.map(col => h("th", { scope: "col", class: col.cls }, col.label)))),
      h("tbody", {}, rows.map(row => {
        const tr = h("tr", { class: rowHref ? "clickable" : null }, columns.map((col, i) => h("td", { class: [i === 0 ? "lead" : "", col.cls] }, col.render(row))));
        if (rowHref) tr.addEventListener("click", ev => {
          if (ev.target.closest("a,button,input,select,textarea,label")) return;
          const href = rowHref(row);
          if (href) SP.go(href);
        });
        return tr;
      }))));
  };
  SP.empty = ({ icon: ic = "folder", title, text, action } = {}) => h("div", { class: "empty" }, icon(ic), title ? h("b", {}, title) : null, text ? h("p", {}, text) : null, action || null);
  SP.loading = (text = "正在读取…") => h("div", { class: "loadingline", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), text);
  SP.fail = (err, retry) => h("div", { class: "failbox", role: "alert" }, icon("alert"),
    h("div", {}, h("b", {}, err && err.status === 404 ? "找不到这张打样单" : "暂时无法显示"), h("p", {}, (err && err.message) || "请稍后重试。")),
    retry ? SP.button("重试", { variant: "ghost", icon: "refresh", onClick: retry }) : null);
  SP.banner = (text, tone, ic) => h("div", { class: ["banner", tone], role: tone === "err" ? "alert" : "status" }, icon(ic || (tone === "ok" ? "check" : tone === "warn" || tone === "err" ? "alert" : "info")), h("div", {}, text));
  /** 文件小卡：图标 + 名称（链接到授权下载） */
  SP.fileChip = (c, file) => h("a", { class: "box file", href: SP.url.file(c.id, file.id), title: file.name },
    h("span", { class: ["format", SP.fileExt(file.name)] }, SP.fileExt(file.name).slice(0, 4)), h("span", {}, file.name));
  /** 右侧案件卡：缩略占位 + 名称款号 + 经办人 */
  SP.caseCard = (c, { team = true } = {}) => h("section", { class: "panel casecard" },
    h("div", { class: "casetop" }, h("span", { class: "casethumb", "aria-hidden": "true" }, SP.initial(c.title)),
      h("div", {}, h("div", { class: "prod" }, c.title), h("div", { class: "sku" }, [c.style, c.customer].filter(Boolean).join(" · ") || "未填款号"))),
    team ? SP.teamList(c) : null);
  SP.teamList = c => {
    const roles = Object.keys(c.roles || {});
    const order = [...SP.roleOrder().filter(r => roles.includes(r)), ...roles.filter(r => !SP.roleOrder().includes(r))];
    return h("div", { class: "people" }, h("div", { class: "smallh" }, "案件经办人"),
      order.map(role => h("div", { class: ["person", String(c.roles[role]) === userId ? "me" : ""] }, h("span", {}, SP.roleName(role)), h("b", {}, SP.person(c.roles[role])))));
  };
  SP.note = ({ title = "流程提示", text, tone, ic = "flow" }) => h("section", { class: ["note", tone] }, h("h3", {}, icon(ic, "sm"), title), typeof text === "string" ? h("p", {}, text) : text);
  /** 7 段阶段条；current 为当前办理所在阶段号，可选 onSelect(no) */
  SP.stages = (c, { current } = {}) => {
    const list = c ? SP.phases(c) : PHASES.map(p => ({ ...p, status: "waiting" }));
    const cur = current || (c ? SP.currentPhase(c) : 1);
    const nav = h("nav", { class: "stages", "aria-label": "打样阶段" });
    list.forEach((ph, i) => {
      if (i) nav.append(h("i", { class: "join", "aria-hidden": "true" }));
      const state = ph.no === cur ? "current" : ph.status === "done" ? "done" : "";
      nav.append(h("span", { class: ["stage", state, ph.returned ? "return" : ""], "aria-current": ph.no === cur ? "step" : null, title: ph.label },
        h("span", {}, ph.status === "done" && ph.no !== cur ? "✓" : String(ph.no)), ph.short));
    });
    // 窄屏阶段条可横向滚动：挂到页面后把当前段滚到中间，不影响页面纵向位置。
    requestAnimationFrame(() => {
      const here = nav.querySelector('[aria-current="step"]');
      if (here && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = Math.max(0, here.offsetLeft - (nav.clientWidth - here.offsetWidth) / 2);
    });
    return nav;
  };
  /** 页签：items=[{key,label}]，current，onChange 由调用方用 SP.setParams 实现 */
  SP.tabs = (items, current, hrefFor) => h("nav", { class: "detailnav", "aria-label": "案件内容" },
    items.map(it => h("a", { href: hrefFor(it.key), "aria-current": it.key === current ? "page" : null, "data-tab": it.key, onclick: ev => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      SP.setParams({ tab: it.key === "overview" ? "" : it.key, act: "", view: "" });
    } }, it.label)));

  /* ======================= 提示与确认 ======================= */
  let toastTimer;
  SP.toast = (message, tone) => {
    const node = doc.getElementById("sp-toast");
    node.textContent = message;
    node.className = "toast show" + (tone === "err" ? " err" : tone === "warn" ? " warn" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.className = "toast"; }, 4200);
  };
  /** 一次性提示：跨整页跳转保留（例如提交后回到案件页显示“已记录”） */
  SP.flash = (message, tone = "ok") => { try { sessionStorage.setItem("sp-flash", JSON.stringify({ message, tone })); } catch (_) { /* 无存储时忽略 */ } };
  SP.takeFlash = () => {
    try {
      const raw = sessionStorage.getItem("sp-flash");
      sessionStorage.removeItem("sp-flash");
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  };
  /** 确认框，返回 Promise<boolean>。{title, body, okLabel, tone:"danger"|"primary", detail(节点)} */
  SP.confirm = ({ title, body, okLabel = "确定", cancelLabel = "取消", tone = "danger", detail }) => new Promise(resolve => {
    const dlg = doc.getElementById("sp-dialog");
    const opener = doc.activeElement;
    const ok = SP.button(okLabel, { variant: tone === "danger" ? "danger" : "primary" });
    const cancel = SP.button(cancelLabel, { variant: "ghost" });
    dlg.replaceChildren(
      h("div", { class: "dlghead" }, h("span", { class: "dlgicon", "aria-hidden": "true" }, icon(tone === "danger" ? "trash" : "info")), h("h2", { id: "sp-dialog-title" }, title)),
      h("div", { class: "dlgbody" }, body ? h("p", {}, body) : null, detail || null),
      h("div", { class: "dlgfoot" }, cancel, ok));
    const stop = new AbortController();
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      stop.abort();
      dlg.close();
      if (opener && opener.isConnected && typeof opener.focus === "function") opener.focus();
      resolve(value);
    };
    ok.addEventListener("click", () => done(true), { signal: stop.signal });
    cancel.addEventListener("click", () => done(false), { signal: stop.signal });
    dlg.addEventListener("cancel", ev => { ev.preventDefault(); done(false); }, { signal: stop.signal });
    dlg.showModal();
    cancel.focus();
  });

  /* ======================= 外框 ======================= */
  const NAV_ICONS = { cases: "folder", todo: "clipboard", reminders: "bell", stock: "box" };
  function decorateNav() {
    doc.querySelectorAll("#sp-nav .navitem").forEach(a => {
      if (!a.querySelector("svg")) a.prepend(icon(NAV_ICONS[a.dataset.view] || "folder"));
    });
  }
  SP.setNav = view => {
    doc.querySelectorAll("#sp-nav .navitem").forEach(a => {
      const on = a.dataset.view === view;
      a.classList.toggle("on", on);
      if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    });
  };
  /** 面包屑：parts = ["文本" | {label, href}]，首项固定为“打样确认” */
  SP.crumb = (...parts) => {
    const nav = doc.getElementById("sp-crumb");
    const items = [{ label: "打样确认", href: SP.url.home() }, ...parts.filter(Boolean)];
    nav.replaceChildren();
    items.forEach((p, i) => {
      if (i) nav.append(h("span", { class: "sep", "aria-hidden": "true" }, "/"));
      const last = i === items.length - 1;
      const label = typeof p === "string" ? p : p.label;
      if (last) nav.append(h("b", { "aria-current": "page" }, label));
      else nav.append(typeof p === "string" || !p.href ? h("span", {}, label) : h("a", { href: p.href }, label));
    });
  };
  SP.topActions = (...nodes) => doc.getElementById("sp-topactions").replaceChildren(...nodes.filter(Boolean));
  SP.setTitle = text => { doc.title = (text ? text + " · " : "") + "打样确认 · 工具站"; };
  /** 用列表数据更新导航计数、到期提醒入口和左下角岗位说明（不阻塞页面） */
  SP.refreshShell = async () => {
    try {
      const ov = await SP.data.overview();
      const cases = ov.cases || [];
      const reminders = ov.reminders || [];
      const todo = cases.filter(c => (c.available_actions || []).length).length;
      const setCount = (key, n, alert) => {
        const el = doc.querySelector(`[data-count="${key}"]`);
        if (!el) return;
        el.textContent = n ? String(n) : "";
        el.classList.toggle("alert", !!alert && n > 0);
        el.setAttribute("aria-label", n ? n + " 项" : "");
      };
      setCount("todo", todo);
      setCount("reminders", reminders.length, true);
      const qaSomewhere = cases.some(c => String((c.roles || {}).qa) === userId);
      const remindNav = doc.querySelector('#sp-nav [data-view="reminders"]');
      if (remindNav) remindNav.hidden = !(reminders.length || qaSomewhere);
      // QC 只看签样库；同时担任案件岗位（例如旧单）时才保留案件台账和待办
      const qcOnly = SP.isQC && !cases.length;
      for (const view of ["cases", "todo"]) {
        const item = doc.querySelector(`#sp-nav [data-view="${view}"]`);
        if (item) item.hidden = qcOnly;
      }
      const held = new Set();
      for (const c of cases) for (const r of SP.rolesOf(c)) held.add(SP.roleName(r));
      if (SP.isQC) held.add("QC");
      doc.getElementById("sp-profile-role").textContent = SP.isAdmin ? "管理员" + (held.size ? " · " + [...held].join("、") : "")
        : held.size ? [...held].join("、") : "内部员工";
    } catch (_) { /* 导航计数失败不影响当前页面 */ }
  };

  /* ======================= 渲染分派 ======================= */
  const main = () => doc.getElementById("sp-main");
  /** 视图把内容交给 mount；会清空旧内容、恢复 aria-busy */
  SP.mount = (...nodes) => {
    const m = main();
    m.replaceChildren(...nodes.flat(Infinity).filter(Boolean));
    m.setAttribute("aria-busy", "false");
    doc.dispatchEvent(new CustomEvent("sp:mounted", { detail: { route: route() } }));
  };
  SP.showLoading = text => { const m = main(); m.setAttribute("aria-busy", "true"); m.replaceChildren(SP.loading(text)); };
  let renderSeq = 0;
  /** 视图可以用 isCurrent() 判断异步数据回来时用户是否已换页 */
  async function render() {
    const seq = ++renderSeq;
    if (boot.missing_case) {
      // 服务端已按 404 处理：单据不存在或不对本账号开放。只给返回入口，不再请求接口。
      SP.setNav("cases");
      SP.crumb("找不到打样单");
      SP.setTitle("找不到打样单");
      SP.mount(
        SP.pageHead({ eyebrow: "案件查阅", title: "找不到这张打样单", subtitle: "可能已被删除，或你不是这张单的经办人。需要查看时，请联系本单的业务经办人。" }),
        SP.panel({ children: SP.empty({ icon: "folder", title: "没有可显示的内容", text: "打样单只对本单经办人和管理员开放。", action: SP.button("返回案件台账", { href: SP.url.home(), iconAfter: "arrowRight" }) }) }));
      return;
    }
    const r = route();
    // QC 打开首页直接进签样库
    const home = SP.isQC && !r.view ? "stock" : "cases";
    const key = r.caseId
      ? (r.view === "flow" ? "flow" : r.view === "expiry" ? "expiry" : r.act ? "form" : "case")
      : r.view === "stock" && r.stockCase && r.act ? "stockform"
      : (["todo", "reminders", "create", "flow", "stock"].includes(r.view) ? r.view : home);
    SP.setNav(key === "todo" ? "todo" : key === "reminders" || key === "expiry" ? "reminders" : key === "stock" || key === "stockform" ? "stock"
      : r.caseId ? SP.entryOf(r.from).nav : "cases");
    SP.topActions();
    const view = SP.views[key];
    if (!view) { SP.mount(SP.fail(new Error("这个页面还没有准备好。"))); return; }
    try {
      await view({ route: r, isCurrent: () => seq === renderSeq });
    } catch (err) {
      if (seq !== renderSeq) return;
      SP.mount(SP.fail(err, () => { SP.data.invalidate(r.caseId); render(); }));
    }
  }
  SP.render = render;
  SP.start = () => {
    decorateNav();
    const flash = SP.takeFlash();
    if (flash) setTimeout(() => SP.toast(flash.message, flash.tone), 50);
    window.addEventListener("popstate", () => render());
    window.addEventListener("pageshow", ev => {
      if (!ev.persisted) return;
      SP.data.invalidate();
      render();
      SP.refreshShell();
    });
    render();
    SP.refreshShell();
  };
  // 各模块是后面的 defer 脚本；DOMContentLoaded 要等它们全部执行完才触发，视图这时都已注册。
  if (doc.readyState !== "complete") doc.addEventListener("DOMContentLoaded", SP.start, { once: true });
  else setTimeout(SP.start, 0);
})();
