// A tiny stand-in for the browser page, to run web/app.js unchanged in Node.
class CL { constructor(e) { this.e = e; } get s() { return new Set(this.e.className.split(/\s+/).filter(Boolean)); } add(c) { const s = this.s; s.add(c); this.e.className = [...s].join(' '); } remove(c) { const s = this.s; s.delete(c); this.e.className = [...s].join(' '); } }
export class El {
  constructor(tag) { this.tag = tag; this.kids = []; this.parent = null; this.attrs = {}; this.on = {}; this.className = ''; this.hidden = false; this.classList = new CL(this);
    if (['button', 'input'].includes(tag)) { this.disabled = false; }
    if (tag === 'input') { this.value = ''; this.checked = false; }
    if (tag === 'progress') { this.value = 0; this.max = 1; }
    if (tag === 'details') { this._open = false; Object.defineProperty(this, 'open', { get: () => this._open, set: (v) => { if (v !== this._open) { this._open = v; queueMicrotask(() => this.fire('toggle')); } } }); }
    if (tag === 'dialog') this.open = false; }
  get children() { return this.kids.filter((k) => k instanceof El); }
  _in(xs) { return xs.map((x) => { const n = x instanceof El ? x : String(x); if (n instanceof El) { n.remove(); n.parent = this; } return n; }); }
  append(...xs) { this.kids.push(...this._in(xs)); }
  prepend(...xs) { this.kids.unshift(...this._in(xs)); }
  replaceChildren(...xs) { for (const k of this.kids) if (k instanceof El) k.parent = null; this.kids = []; this.append(...xs); }
  replaceWith(...xs) { const p = this.parent; const i = p.kids.indexOf(this); const n = p._in(xs); p.kids.splice(i, 1, ...n); this.parent = null; }
  remove() { if (this.parent) { const i = this.parent.kids.indexOf(this); if (i >= 0) this.parent.kids.splice(i, 1); this.parent = null; } }
  setAttribute(k, v) { this.attrs[k] = String(v); if (['title', 'type', 'placeholder'].includes(k)) this[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.on[t] ??= []).push(f); }
  fire(t, e = {}) { this[`on${t}`]?.(e); for (const f of this.on[t] ?? []) f({ target: this, ...e }); }
  /** In a real browser a disabled button can't be clicked */
  click() { if (this.disabled) return false; this.fire('click'); return true; }
  showModal() { this.open = true; } close() { this.open = false; }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : k)).join(''); }
  set textContent(v) { this.replaceChildren(String(v)); }
  all(f, out = []) { for (const k of this.children) { if (f(k)) out.push(k); k.all(f, out); } return out; }
  button(text) { return this.all((e) => e.tag === 'button' && e.textContent.includes(text))[0]; }
}
let n = 0;
/** Opens a “tab”: swaps the globals for stand-ins and loads app.js. base is the server's address. */
export async function openTab({ base, token }) {
  const byId = Object.fromEntries(['main', 'dialog', 'nav', 'offline'].map((id) => [id, new El(id === 'dialog' ? 'dialog' : 'div')]));
  byId.offline.hidden = true;
  const listeners = {};
  const log = [];
  const realFetch = globalThis.realFetch ??= globalThis.fetch;
  const tab = { ...byId, log, down: false, delay: null };
  const timers = [];
  globalThis.document = { getElementById: (id) => byId[id], createElement: (t) => new El(t), hidden: false, addEventListener: (t, f) => { listeners[t] = f; } };
  globalThis.location = { hash: `#${token}` };
  globalThis.scrollTo = () => {};
  const doc = globalThis.document;
  globalThis.fetch = async (p, o = {}) => {
    if (tab.down) throw new TypeError('Failed to fetch');
    if (!p.startsWith('/api/state')) log.push(`${o.method ?? 'GET'} ${p} ${o.body ?? ''}`);
    await tab.delay?.(p, o);
    return realFetch(base + p, o);
  };
  const si = globalThis.setInterval;
  globalThis.setInterval = (f, ms) => { const t = si(f, ms); timers.push(t); return t; };
  await import(new URL(`../web/app.js?tab=${++n}`, import.meta.url));
  globalThis.setInterval = si;
  tab.document = doc; tab.listeners = listeners;
  tab.close = () => timers.forEach(clearInterval);
  return tab;
}
export const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
export async function until(f, ms = 5000) { const t = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t > ms) throw new Error('never happened: ' + f); await wait(10); } }
