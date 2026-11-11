// Live values for pages with <section id="live" data-src="...">. Text only:
// values are written with textContent, never as HTML.
(() => {
  const live = document.getElementById("live");
  if (!live || !live.dataset.src) return;
  const es = new EventSource(live.dataset.src);
  es.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    for (const [key, value] of Object.entries(data)) {
      const el = document.getElementById(key);
      if (el) el.textContent = String(value);
    }
  };
})();
