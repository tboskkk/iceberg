// The panel's one script. Text only: values are written with textContent,
// DOM nodes are built with createElement, never from HTML strings.
(() => {
  // Times: <time datetime="ISO">… UTC</time> → the viewer's local time.
  const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  for (const t of document.querySelectorAll("time[datetime]")) {
    const d = new Date(t.getAttribute("datetime"));
    if (!Number.isNaN(d.getTime())) { t.title = t.textContent; t.textContent = fmt.format(d); }
  }

  // Dialogs: [data-dialog=id] opens <dialog id>, [data-close] closes it.
  document.addEventListener("click", (e) => {
    const opener = e.target.closest("[data-dialog]");
    if (opener) { const dlg = document.getElementById(opener.dataset.dialog); if (dlg && dlg.showModal) { e.preventDefault(); dlg.showModal(); } return; }
    const closer = e.target.closest("[data-close]");
    if (closer) { const dlg = closer.closest("dialog"); if (dlg) dlg.close(); }
  });

  // A second tap on a submit button must not send the form twice.
  document.addEventListener("submit", (e) => {
    for (const b of e.target.querySelectorAll("button[type=submit], button:not([type])")) { if (!e.defaultPrevented) setTimeout(() => { b.disabled = true; }, 0); }
  });

  // Live values (Home): SSE → [data-live=key] and the rooms list.
  const live = document.getElementById("live");
  if (!live || !live.dataset.src) return;
  const show = (v) => (v === null || v === undefined ? "–" : String(v));
  const renderRooms = (box, worlds) => {
    box.replaceChildren();
    if (!worlds.length) { const p = document.createElement("p"); p.className = "muted"; p.textContent = "Nobody online."; box.append(p); return; }
    for (const w of worlds) {
      const card = document.createElement("div"); card.className = "world";
      const h = document.createElement("h3");
      const name = document.createElement("span"); name.textContent = String(w.world);
      const total = document.createElement("span"); total.textContent = String(w.total);
      h.append(name, total);
      const ul = document.createElement("ul");
      for (const r of w.rooms || []) {
        const li = document.createElement("li");
        const a = document.createElement("span"); a.textContent = String(r.room);
        const b = document.createElement("span"); b.textContent = String(r.count);
        li.append(a, b); ul.append(li);
      }
      card.append(h, ul); box.append(card);
    }
  };
  const es = new EventSource(live.dataset.src);
  es.onmessage = (e) => {
    let data; try { data = JSON.parse(e.data); } catch { return; }
    for (const [key, value] of Object.entries(data)) {
      if (key === "worlds") continue;
      for (const el of document.querySelectorAll(`[data-live="${CSS.escape(key)}"]`)) el.textContent = show(value);
    }
    const box = document.querySelector("[data-live-rooms]");
    if (box && Array.isArray(data.worlds)) renderRooms(box, data.worlds);
  };
})();
