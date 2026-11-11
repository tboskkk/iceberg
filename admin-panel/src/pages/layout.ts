import { html, type SafeHtml } from "../web.ts";
import { can } from "../../shared/permissions.ts";
import type { StaffRow } from "../store.ts";

const NAV: [string, string, string][] = [
  ["/", "Dashboard", "dashboard.view"],
  ["/staff", "Staff", "staff.view"],
  ["/cdn", "CDN", "cdn.view"],
  ["/audit", "Audit log", "audit.view"],
  ["/me", "Me", "dashboard.view"],
];

export function page(opts: { title: string; staff: StaffRow; csrf: string; body: SafeHtml }): SafeHtml {
  const { title, staff, csrf, body } = opts;
  const links = NAV.filter(([, , action]) => can(staff.role, staff.extras, action)).map(([href, label]) => html`<a href="${href}">${label}</a>`);
  return html`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Iceberg admin</title><link rel="stylesheet" href="/static/panel.css"></head>
<body><header><strong>Iceberg admin</strong><nav>${links}</nav><span class="who">${staff.email} (${staff.role})</span></header>
<main><h1>${title}</h1>${body}</main>
<form id="csrf" hidden><input type="hidden" name="_csrf" value="${csrf}"></form>
<script src="/static/live.js" defer></script></body></html>`;
}

export function errorPage(status: number, message: string): SafeHtml {
  return html`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${status}</title><link rel="stylesheet" href="/static/panel.css"></head>
<body><main><h1>${status}</h1><p>${message}</p></main></body></html>`;
}
