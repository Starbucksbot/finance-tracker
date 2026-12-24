// A tiny stand-in for the browser, just enough to run public/lib.js + public/app.js in a vm and
// drive their event handlers from tests (no jsdom: no new dependencies). Selectors: tag, #id,
// .class, [attr], [attr="v"], :not([attr]), comma lists and one descendant level.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type Handler = (e: FakeEvent) => void;

export class FakeEl {
  tagName: string;
  attrs = new Map<string, string>();
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  private text = '';
  open = false;
  rect = { left: 0, top: 0, right: 0, bottom: 0 };
  value = '';
  doc: FakeDocument | null = null;
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  // attributes
  getAttribute(n: string): string | null {
    return this.attrs.has(n) ? (this.attrs.get(n) as string) : null;
  }
  setAttribute(n: string, v: string): void {
    this.attrs.set(n, String(v));
  }
  removeAttribute(n: string): void {
    this.attrs.delete(n);
  }
  hasAttribute(n: string): boolean {
    return this.attrs.has(n);
  }
  toggleAttribute(n: string, force?: boolean): boolean {
    const on = force ?? !this.attrs.has(n);
    if (on) this.attrs.set(n, '');
    else this.attrs.delete(n);
    return on;
  }
  get name(): string {
    return this.getAttribute('name') ?? '';
  }
  get id(): string {
    return this.getAttribute('id') ?? '';
  }
  get className(): string {
    return this.getAttribute('class') ?? '';
  }
  set className(v: string) {
    this.setAttribute('class', v);
  }
  get type(): string {
    return this.getAttribute('type') ?? '';
  }
  set type(v: string) {
    this.setAttribute('type', v);
  }
  get method(): string {
    return (this.getAttribute('method') ?? 'get').toLowerCase();
  }
  get hidden(): boolean {
    return this.hasAttribute('hidden');
  }
  set hidden(v: boolean) {
    this.toggleAttribute('hidden', v);
  }
  get classList() {
    const list = (): string[] => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (c: string) => { if (!list().includes(c)) this.className = [...list(), c].join(' '); },
      remove: (c: string) => { this.className = list().filter((x) => x !== c).join(' '); },
      toggle: (c: string, on?: boolean) => {
        const want = on ?? !list().includes(c);
        if (want) this.classList.add(c);
        else this.classList.remove(c);
        return want;
      },
      contains: (c: string) => list().includes(c),
    };
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.children = [];
    this.text = v;
  }
  // tree
  append(...els: FakeEl[]): void {
    for (const el of els) {
      el.remove();
      el.parent = this;
      this.children.push(el);
    }
  }
  prepend(el: FakeEl): void {
    el.remove();
    el.parent = this;
    this.children.unshift(el);
  }
  before(el: FakeEl): void {
    const p = this.parent;
    if (!p) return;
    el.remove();
    el.parent = p;
    p.children.splice(p.children.indexOf(this), 0, el);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  replaceChildren(...els: FakeEl[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.text = '';
    this.append(...els);
  }
  set innerHTML(v: string) {
    if (v !== '') throw new Error('fake DOM: only innerHTML = "" is supported');
    this.replaceChildren();
  }
  contains(other: unknown): boolean {
    for (let n = other instanceof FakeEl ? other : null; n; n = n.parent) if (n === this) return true;
    return false;
  }
  // selectors
  matches(sel: string): boolean {
    return sel.split(',').some((s) => matchComplex(this, s.trim()));
  }
  closest(sel: string): FakeEl | null {
    for (let n: FakeEl | null = this; n; n = n.parent) if (n.matches(sel)) return n;
    return null;
  }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (n: FakeEl): void => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  // dialog and focus
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    this.doc?.dispatch('close', { target: this });
  }
  getBoundingClientRect() {
    return this.rect;
  }
  focus(): void {
    if (this.doc) this.doc.activeElement = this;
  }
  scrollIntoView(): void {}
}

function matchCompound(el: FakeEl, sel: string): boolean {
  const m = /^([a-z][a-z0-9-]*)?(.*)$/i.exec(sel);
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  let rest = m[2] ?? '';
  while (rest) {
    let t: RegExpExecArray | null;
    if ((t = /^#([\w-]+)/.exec(rest))) {
      if (el.id !== t[1]) return false;
    } else if ((t = /^\.([\w-]+)/.exec(rest))) {
      if (!el.classList.contains(t[1] as string)) return false;
    } else if ((t = /^:not\(\[([\w-]+)\]\)/.exec(rest))) {
      if (el.hasAttribute(t[1] as string)) return false;
    } else if ((t = /^\[([\w-]+)(?:([~]?=)["']?([^"'\]]*)["']?)?\]/.exec(rest))) {
      const v = el.getAttribute(t[1] as string);
      if (v === null) return false;
      if (t[2] === '=' && v !== t[3]) return false;
      if (t[2] === '~=' && !v.split(/\s+/).includes(t[3] as string)) return false;
    } else {
      throw new Error(`fake DOM: unsupported selector ${sel}`);
    }
    rest = rest.slice(t[0].length);
  }
  return true;
}

function matchComplex(el: FakeEl, sel: string): boolean {
  const parts = sel.split(/\s+(?![^[]*\])/);
  if (!matchCompound(el, parts[parts.length - 1] as string)) return false;
  let i = parts.length - 2;
  for (let n = el.parent; n && i >= 0; n = n.parent) if (matchCompound(n, parts[i] as string)) i--;
  return i < 0;
}

export interface FakeEvent {
  type: string;
  target?: unknown;
  detail?: Record<string, unknown>;
  isTrusted?: boolean;
  clientX?: number;
  clientY?: number;
  persisted?: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

export class FakeDocument {
  handlers = new Map<string, Handler[]>();
  documentElement = new FakeEl('html');
  body = new FakeEl('body');
  activeElement: FakeEl | null = null;
  visibilityState = 'visible';
  constructor() {
    this.documentElement.append(this.body);
    this.documentElement.doc = this;
    this.activeElement = this.body;
  }
  addEventListener(type: string, fn: Handler): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  dispatch(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const e: FakeEvent = {
      type, isTrusted: true, ...init, defaultPrevented: init.defaultPrevented ?? false,
      preventDefault() { this.defaultPrevented = true; },
    };
    for (const fn of this.handlers.get(type) ?? []) fn(e);
    return e;
  }
  createElement(tag: string): FakeEl {
    const el = makeEl(tag);
    el.doc = this;
    return el;
  }
  getElementById(id: string): FakeEl | null {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(sel: string): FakeEl | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): FakeEl[] {
    return this.documentElement.querySelectorAll(sel);
  }
}

export class FakeForm extends FakeEl {
  /** form.elements.<name>: the first control with that name. */
  get elements(): Record<string, FakeEl | undefined> {
    return new Proxy({}, { get: (_t, n) => this.querySelector(`[name="${String(n)}"]`) ?? undefined });
  }
}
export class FakeInput extends FakeEl {}
const makeEl = (tag: string): FakeEl => (tag === 'form' ? new FakeForm(tag) : tag === 'input' ? new FakeInput(tag) : new FakeEl(tag));

/** Build an element: el(doc, 'form', { method: 'post' }, child, …). */
export function el(doc: FakeDocument, tag: string, attrs: Record<string, string> = {}, ...kids: FakeEl[]): FakeEl {
  const e = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

/** What the scripts did that a test can look at. */
export interface Page {
  doc: FakeDocument;
  window: Record<string, unknown> & { moneyLib: Record<string, (...a: never[]) => unknown> };
  confirms: string[];
  reloads: number;
  triggered: string[];
  clock: { now: number };
  nav: { onLine: boolean };
  answerConfirm: boolean;
  /** Run the timers set for `ms` or less (in order); longer ones stay queued. */
  runTimers(ms: number): void;
  dispatchWindow(type: string, init?: Partial<FakeEvent>): void;
}

/** Load lib.js (and app.js unless `libOnly`) into a fresh fake page. `build` adds elements first. */
export function loadPage(build: (doc: FakeDocument) => void = () => {}, libOnly = false): Page {
  const doc = new FakeDocument();
  build(doc);
  const winHandlers = new Map<string, Handler[]>();
  let timers: Array<{ fn: () => void; ms: number }> = [];
  const page = {
    doc, confirms: [] as string[], reloads: 0, triggered: [] as string[], clock: { now: Date.parse('2026-12-23T12:00:00Z') },
    nav: { onLine: true }, answerConfirm: true,
  } as unknown as Page;
  const RealDate = Date;
  class FakeDate extends RealDate {
    static override now(): number {
      return page.clock.now;
    }
  }
  const sandbox: Record<string, unknown> = {
    document: doc,
    navigator: page.nav,
    Element: FakeEl, HTMLElement: FakeEl, HTMLFormElement: FakeForm, HTMLInputElement: FakeInput,
    HTMLTextAreaElement: class extends FakeEl {}, HTMLDetailsElement: class extends FakeEl {},
    HTMLSelectElement: class extends FakeEl {}, HTMLOptGroupElement: class extends FakeEl {},
    Event: class { constructor(public type: string) {} },
    CSS: { escape: (s: string) => s },
    DOMParser: class {
      parseFromString(text: string) {
        const d = new FakeDocument();
        const m = /<main [^>]*data-error-page[^>]*>/.exec(text);
        if (m) {
          const main = el(d, 'main', { 'data-error-page': '', ...(m[0].includes('data-reload') ? { 'data-reload': '' } : {}) });
          const p = /<p class="muted">([^<]*)<\/p>/.exec(text);
          if (p) main.append(el(d, 'p'));
          if (p) (main.children[0] as FakeEl).textContent = p[1] as string;
          d.body.append(main);
        }
        return d;
      }
    },
    Intl, Date: FakeDate, setTimeout: (fn: () => void, ms = 0) => { timers.push({ fn, ms }); return timers.length; }, console,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { reload: () => { page.reloads++; } },
    confirm: (q: string) => { page.confirms.push(q); return page.answerConfirm; },
    htmx: { trigger: (_el: unknown, name: string) => { page.triggered.push(name); } },
    addEventListener: (type: string, fn: Handler) => winHandlers.set(type, [...(winHandlers.get(type) ?? []), fn]),
    isSecureContext: false,
  };
  sandbox['window'] = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../public/lib.js', import.meta.url), 'utf8'), sandbox);
  if (!libOnly) vm.runInContext(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), sandbox);
  page.window = sandbox as Page['window'];
  page.runTimers = (ms) => {
    const due = timers.filter((t) => t.ms <= ms);
    timers = timers.filter((t) => t.ms > ms);
    for (const t of due) t.fn();
  };
  page.dispatchWindow = (type, init = {}) => {
    const e: FakeEvent = { type, ...init, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of winHandlers.get(type) ?? []) fn(e);
  };
  return page;
}
