// 自绘日期面板 + 日历弹层。完全不触发浏览器原生 input[type=date] 的日历弹层，
// 配色全部走 --tt-* 变量（深色 / 浅色 / 宿主三态都自然）。
//
// 面板里是「开始日期 至 结束日期」两个格子加一个「应用日期」，两者共用同一个日历弹层：
// 点日期不收日历，当前端自动从「开始」切到「结束」，于是起止可以连着点完。
// 只点框外（或按 Esc）才收起。

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

// 所有自绘日期弹层共享“同一时刻只开一个”。
let activeCloser = null;
// 弹层已挂到 body（或处于 130ms 淡出、等待摘除）的实例集合。
// 渲染入口在重建宿主容器前调用 closeOpenDate()，把它们整批立即摘除，避免弹层变孤儿。
const livePopups = new Set();

// 关闭当前所有打开（或等待摘除）的日期弹层：立即移除并解绑 document/window 监听。
export function closeOpenDate() {
  for (const instance of [...livePopups]) instance.closeNow();
}

const pad2 = (n) => String(n).padStart(2, "0");
const toISO = (d) => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());

function parseISO(value) {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalize(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : toISO(value);
  const d = parseISO(value);
  return d ? toISO(d) : "";
}


// 起止日期共用一个日历弹层。
//
// 为什么要单独一个：两个独立字段各有自己的日历时，在「开始」里点完日期，日历就收了，
// 想再选「结束」得把日历重新调出来 —— 那几下点击纯属来回折腾。
// 这里把日历做成面板级的一个：面板里两个格子只表示「当前在改哪一端」，
// 点日期不收日历，另一端还空着时自动把当前端切过去，于是起止可以连着点完。
// 界面上还是那两个格子加「至」字加「应用日期」，形状没变。
export function createDateRangePicker(options = {}) {
  const doc = options.document || document;
  const win = doc.defaultView || window;
  const onChange = typeof options.onChange === "function" ? options.onChange : () => {};

  let from = normalize(options.from);
  let to = normalize(options.to);
  let target = "from";               // 当前在改哪一端：from | to
  // 弹层锚在哪一格：开在哪就钉在哪，不跟着当前端跑。
  // 面板不跳，读者的眼睛才不会跟着日历跑一遍。
  let anchor = "from";
  let view = parseISO(from || to);
  view = view ? new Date(view.getFullYear(), view.getMonth(), 1) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);

  const makeChip = (ariaLabel) => {
    const chip = doc.createElement("div");
    chip.className = "tt-date-field";
    chip.setAttribute("role", "button");
    chip.setAttribute("tabindex", "0");
    chip.setAttribute("aria-haspopup", "dialog");
    chip.setAttribute("aria-label", ariaLabel);
    const label = doc.createElement("span");
    label.className = "tt-date-field-label";
    chip.append(label);
    return chip;
  };

  const chipFrom = makeChip("开始日期");
  const chipTo = makeChip("结束日期");

  const popup = doc.createElement("div");
  popup.className = "tt-date-popup";
  popup.setAttribute("role", "dialog");
  popup.setAttribute("aria-label", "选择起止日期");

  const head = doc.createElement("div");
  head.className = "tt-date-popup-hd";
  const prev = doc.createElement("button");
  prev.type = "button";
  prev.className = "tt-date-nav";
  prev.setAttribute("aria-label", "上个月");
  prev.textContent = "\u2039";
  const next = doc.createElement("button");
  next.type = "button";
  next.className = "tt-date-nav";
  next.setAttribute("aria-label", "下个月");
  next.textContent = "\u203a";
  const monthLabel = doc.createElement("span");
  monthLabel.className = "tt-date-month";
  head.append(prev, monthLabel, next);

  const grid = doc.createElement("div");
  grid.className = "tt-date-grid";
  popup.append(head, grid);

  let open = false;
  let hideTimer = null;

  const activeValue = () => (target === "from" ? from : to);
  const otherValue = () => (target === "from" ? to : from);

  function renderChips() {
    chipFrom.querySelector(".tt-date-field-label").textContent = from || "开始日期";
    chipFrom.classList.toggle("empty", !from);
    chipTo.querySelector(".tt-date-field-label").textContent = to || "结束日期";
    chipTo.classList.toggle("empty", !to);
    // 高亮标在锚点上（开在哪一格就亮哪一格），不是当前正在改的那一端。
    chipFrom.classList.toggle("open", open && anchor === "from");
    chipTo.classList.toggle("open", open && anchor === "to");
  }

  // 日历网格：按格子位置就地更新，不重建节点。
  //
  // 为什么要就地更新：重建会把按钮换掉，而「双击某天」靠的是同一元素上连续两次点击。
  // 节点一换，第一次点击的对象就消失了，双击凑不齐，也就成了单击。
  // 另一个好处：选中状态变化时焦点不丢，不用额外补焦点。
  const cellNodes = [];   // 与 cells 一一对应（空白格也是节点，只是不能点）
  let cellIsos = [];     // 当前网格对应的日期序列（空白为 ""），用来判断有没有换月
  let gridBuilt = false;

  function buildGrid(cells) {
    const weekdayRow = WEEKDAYS.map((w) => {
      const span = doc.createElement("span");
      span.className = "tt-date-weekday";
      span.textContent = w;
      return span;
    });
    const nodes = cells.map((d) => {
      if (!d) {
        const blank = doc.createElement("span");
        blank.className = "tt-date-day blank";
        return blank;
      }
      const iso = toISO(d);
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "tt-date-day";
      btn.dataset.date = iso;
      btn.textContent = String(d.getDate());
      btn.setAttribute("aria-label", iso);
      btn.setAttribute("title", "单击选为区间一端，双击只看这一天");
      btn.addEventListener("click", (e) => { e.stopPropagation(); pick(iso); });
      // 双击某天 = 只看这一天：区间缩成单日并立即应用。
      //
      // 双击前浏览器会先派发两次 click，那两次已经把区间选成了同一天
      // （开始=那天、结束=那天），这里只是把当前端拨回「开始」并通知外面应用。
      btn.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
        pickSingle(iso);
      });
      // 键盘回车 = 选中这天，并立即应用（与应用日期按钮等价）。
      // preventDefault 是为了拦下浏览器默认的按钮激活：否则回车会先派发一次 click，
      // 再走 keydown 这条路，选中与应用各来一遍。
      btn.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        e.stopPropagation();
        pick(iso);
        if (typeof options.onApply === "function") options.onApply({ from, to });
      });
      return btn;
    });
    grid.replaceChildren(...weekdayRow, ...nodes);
    cellNodes.length = 0;
    cellNodes.push(...nodes);
    cellIsos = cells.map((d) => (d ? toISO(d) : ""));
    gridBuilt = true;
  }

  function renderCalendar() {
    monthLabel.textContent = view.getFullYear() + "年" + (view.getMonth() + 1) + "月";
    const today = toISO(new Date());
    const active = activeValue();
    const other = otherValue();
    const first = new Date(view.getFullYear(), view.getMonth(), 1);
    const lead = (first.getDay() + 6) % 7; // 以周一为一周起点
    const days = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();

    const cells = [];
    for (let i = 0; i < lead; i++) cells.push(null);
    for (let d = 1; d <= days; d++) cells.push(new Date(view.getFullYear(), view.getMonth(), d));
    while (cells.length % 7 !== 0) cells.push(null);

    // 换了月才重建网格；同一月内只改标记与文案。
    // 比较的是日期序列本身：空白格也要算进去，否则每月天数不同时会算错。
    const isos = cells.map((d) => (d ? toISO(d) : ""));
    const monthChanged = !gridBuilt
      || isos.length !== cellIsos.length
      || isos.some((iso, i) => iso !== cellIsos[i]);
    if (monthChanged) {
      buildGrid(cells);
    }

    for (let i = 0; i < cells.length; i++) {
      const btn = cellNodes[i];
      if (!btn || !cells[i]) continue;
      const iso = cellIsos[i];
      const isActive = iso === active;
      btn.classList.toggle("selected", isActive);
      btn.classList.toggle("selected-alt", !isActive && iso === other);
      btn.classList.toggle("today", !isActive && iso !== other && iso === today);
      if (isActive) btn.setAttribute("aria-pressed", "true");
      else btn.removeAttribute("aria-pressed");
      if (!isActive && iso === other) btn.setAttribute("aria-label", iso + "（区间另一端）");
      else if (!isActive && iso === today) btn.setAttribute("aria-current", "date");
      else {
        btn.setAttribute("aria-label", iso);
        if (!isActive) btn.removeAttribute("aria-current");
      }
    }
  }

  // 双击某天：只看这一天。区间缩成单日，起止都是那天。
  function pickSingle(iso) {
    from = iso;
    to = iso;
    target = "from";
    renderChips();
    if (open) renderCalendar();
    onChange(from, to);
    if (typeof options.onSingle === "function") options.onSingle({ from, to });
  }

  function pick(iso) {
    if (target === "from") {
      from = iso;
      // 结束还空着就先补成同一天（单日区间）；已有的结束早于开始时两头顶齐，不留倒挂区间。
      if (!to) to = iso;
      else if (to < iso) to = iso;
      // 选完开始就把当前端切到结束：接着点第二下就能把区间补完。
      target = "to";
    } else {
      to = iso;
      if (!from) from = iso;
      else if (from > iso) from = iso;
    }
    renderChips();
    if (open) { renderCalendar(); position(); }
    onChange(from, to);
    // 刻意不收日历：连选起止要在同一个开合里点完。
  }

  function openCalendar(which) {
    if (which) {
      // 已在开着的状态下换锚点：先收起来，由用户重新点那一格打开。
      if (open && anchor !== which) { close(); target = which; return; }
      target = which;
      anchor = which;
    }
    if (open) {
      renderChips();
      renderCalendar();
      position();
      return;
    }
    if (activeCloser && activeCloser !== close) activeCloser();
    renderCalendar();
    doc.body.appendChild(popup);

    open = true;
    position();
    popup.classList.add("open");
    activeCloser = close;
    livePopups.add(instance);
    renderChips();
    doc.addEventListener("pointerdown", onDocPointer, true);
    doc.addEventListener("keydown", onDocKey, true);
    win.addEventListener("scroll", onScroll, true);
    win.addEventListener("resize", close, true);
  }

  // 弹层贴在开它的那一格下方：锚点固定，选完起止也不挪位置。
  function position() {
    const anchorEl = (anchor === "from" ? chipFrom : chipTo).getBoundingClientRect();
    const vh = win.innerHeight || doc.documentElement.clientHeight || 480;
    const vw = win.innerWidth || doc.documentElement.clientWidth || 320;
    const pad = 8;
    const gap = 6;

    popup.style.left = Math.round(anchorEl.left) + "px";
    popup.style.top = Math.round(anchorEl.bottom + gap) + "px";
    popup.classList.remove("flip");

    const ph = popup.offsetHeight;
    const pw = popup.offsetWidth;
    if (anchorEl.bottom + gap + ph > vh - pad && anchorEl.top - gap - ph >= pad) {
      popup.style.top = Math.round(anchorEl.top - gap - ph) + "px";
      popup.classList.add("flip");
    }
    if (anchorEl.left + pw > vw - pad) {
      popup.style.left = Math.max(pad, vw - pw - pad) + "px";
    }
  }

  function detach() {
    doc.removeEventListener("pointerdown", onDocPointer, true);
    doc.removeEventListener("keydown", onDocKey, true);
    win.removeEventListener("scroll", onScroll, true);
    win.removeEventListener("resize", close, true);
  }

  function clearHideTimer() {
    if (hideTimer != null) { win.clearTimeout(hideTimer); hideTimer = null; }
  }

  function close() {
    if (!open) return;
    open = false;
    popup.classList.remove("open");
    renderChips();
    detach();
    if (activeCloser === close) activeCloser = null;
    clearHideTimer();
    hideTimer = win.setTimeout(() => {
      hideTimer = null;
      if (!open) popup.remove();
      livePopups.delete(instance);
    }, 130);
  }

  function closeNow() {
    if (open) {
      open = false;
      popup.classList.remove("open");
      renderChips();
      detach();
    }
    if (activeCloser === close) activeCloser = null;
    clearHideTimer();
    popup.remove();
    livePopups.delete(instance);
  }

  function onDocPointer(e) {
    if (popup.contains(e.target) || chipFrom.contains(e.target) || chipTo.contains(e.target)) return;
    close();
  }
  function onScroll(e) {
    if (popup.contains(e.target)) return;
    close();
  }
  function onDocKey(e) {
    if (e.key === "Escape" && open) { e.preventDefault(); close(); (target === "from" ? chipFrom : chipTo).focus(); }
  }

  const chipClick = (chip, which) => {
    chip.addEventListener("click", (e) => {
      e.stopPropagation();
      // 开着的同一格：点一下收起。开着的另一格：也收起（换锚点得重新点开那一格）。
      if (open) { close(); target = which; return; }
      openCalendar(which);
    });
    chip.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (open) { close(); target = which; return; }
        openCalendar(which);
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        close();
      }
    });
  };
  chipClick(chipFrom, "from");
  chipClick(chipTo, "to");

  prev.addEventListener("click", (e) => {
    e.stopPropagation();
    view = new Date(view.getFullYear(), view.getMonth() - 1, 1);
    renderCalendar();
  });
  next.addEventListener("click", (e) => {
    e.stopPropagation();
    view = new Date(view.getFullYear(), view.getMonth() + 1, 1);
    renderCalendar();
  });

  const instance = { closeNow };
  renderChips();
  return {
    chipFrom,
    chipTo,
    getRange: () => ({ from, to }),
    open: (which) => openCalendar(which),
    close,
    closeNow,
  };
}
