import { html, type SafeHtml } from "../web.ts";

export function dashboardBody(): SafeHtml {
  return html`<section id="live" data-src="/live/dashboard">
<p>Web API: <b id="webapi">…</b></p>
<p>Game server: <b id="game">…</b></p>
<p>Players online: <b id="online">…</b></p>
<p class="muted">Updates every 5 seconds.</p></section>`;
}
