'use strict';

// Injected on demand by background.js, only into tabs on allowed sites.
// Builds a compact text outline of the page with element references ("e12") and performs
// click / type / key / scroll on those references.
(() => {
  if (globalThis.__ffAgentLoaded) return;
  globalThis.__ffAgentLoaded = true;

  const refToEl = new Map(); // "e1" -> WeakRef<Element>
  const elToRef = new WeakMap(); // Element -> "e1"
  let nextRef = 1;

  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', 'svg']);
  const INLINE = new Set(['inline', 'inline-block', 'inline-flex', 'inline-grid', 'contents', 'ruby', 'ruby-text', 'ruby-base']);
  const ARIA_INTERACTIVE = new Set([
    'button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio',
    'switch', 'combobox', 'textbox', 'searchbox', 'option', 'treeitem', 'slider', 'spinbutton', 'listbox',
  ]);

  const clip = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };

  // ── References ─────────────────────────────────────────────────────────────

  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = 'e' + nextRef++;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
    }
    return ref;
  }

  function resolve(ref) {
    const el = refToEl.get(String(ref))?.deref();
    if (!el || !el.isConnected) {
      throw new Error(`Element ${ref} is gone or unknown. Take a new browser_snapshot and use the new refs.`);
    }
    return el;
  }

  // ── Describing elements ────────────────────────────────────────────────────

  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

  function inputRole(el) {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'hidden') return null;
    if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
    if (t === 'checkbox' || t === 'radio') return t;
    if (t === 'file') return 'file-input';
    if (t === 'range') return 'slider';
    if (t === 'password') return 'password-field';
    return 'textbox';
  }

  function roleOf(el, style) {
    const tag = el.localName;
    const explicit = (el.getAttribute('role') || '').toLowerCase();
    if (tag === 'input') return inputRole(el);
    if (tag === 'a') {
      if (el.hasAttribute('href')) return explicit || 'link';
      return ARIA_INTERACTIVE.has(explicit) ? explicit : null;
    }
    if (tag === 'button' || tag === 'summary') return explicit || 'button';
    if (tag === 'select') return 'select';
    if (tag === 'textarea') return 'textbox';
    if (ARIA_INTERACTIVE.has(explicit)) return explicit;
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce !== 'false') return 'textbox';
    const ti = el.getAttribute('tabindex');
    if (ti !== null && ti !== '-1') return 'clickable';
    if (style.cursor === 'pointer') {
      const parent = el.parentElement;
      if (parent && getComputedStyle(parent).cursor !== 'pointer') return 'clickable';
    }
    return null;
  }

  function nameOf(el) {
    let n = el.getAttribute('aria-label');
    if (!n) {
      const ids = el.getAttribute('aria-labelledby');
      if (ids) {
        const root = el.getRootNode();
        n = ids.split(/\s+/).map((id) => root.getElementById?.(id)?.textContent || '').join(' ');
      }
    }
    if (!n && el.labels && el.labels.length) n = [...el.labels].map((l) => l.textContent).join(' ');
    if (!n && el.localName === 'input' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase())) n = el.value;
    if (!n && (el.localName === 'input' || el.localName === 'textarea')) n = el.getAttribute('placeholder');
    if (!n) n = el.textContent;
    if (!n) n = el.getAttribute('title') || el.querySelector?.('img[alt]')?.getAttribute('alt');
    return clip(n, 100);
  }

  function isPasswordLike(el) {
    if (el.localName !== 'input') return false;
    const t = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    return t === 'password' || ac.startsWith('cc-') || ac === 'one-time-code';
  }

  function stateOf(el) {
    const parts = [];
    const tag = el.localName;
    if (tag === 'input' || tag === 'textarea') {
      if (isPasswordLike(el)) parts.push('value=<hidden>');
      else if (!['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file'].includes((el.type || '').toLowerCase()) && el.value) {
        parts.push(`value="${clip(el.value, 80)}"`);
      }
    } else if (tag === 'select') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      if (opt) parts.push(`value="${clip(opt.textContent, 80)}"`);
    } else if (el.getAttribute('contenteditable') !== null && el.textContent) {
      parts.push(`value="${clip(el.textContent, 80)}"`);
    }
    if (el.checked === true || el.getAttribute('aria-checked') === 'true') parts.push('checked');
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) parts.push(`expanded=${expanded}`);
    if (el.getAttribute('aria-selected') === 'true') parts.push('selected');
    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href && !href.startsWith('javascript:')) parts.push(`href=${clip(href, 80)}`);
    }
    return parts.length ? ' ' + parts.join(' ') : '';
  }

  // ── Page outline ───────────────────────────────────────────────────────────

  function childrenOf(node) {
    if (node.localName === 'slot' && node.assignedNodes) {
      const assigned = node.assignedNodes({ flatten: true });
      return assigned.length ? assigned : node.childNodes;
    }
    // openOrClosedShadowRoot is a Firefox extension API that also reaches closed shadow roots.
    const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
    return shadow ? shadow.childNodes : node.childNodes;
  }

  function inView(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  }

  function snapshot({ maxChars = 20000, viewportOnly = false } = {}) {
    const lines = [];
    let size = 0;
    let truncated = false;
    let buf = '';
    let prefix = '';

    const push = (line) => {
      if (truncated) return;
      if (size + line.length > maxChars) { truncated = true; return; }
      lines.push(line);
      size += line.length + 1;
    };
    const flush = () => {
      const t = buf.replace(/\s+/g, ' ').trim();
      if (t) push(prefix + clip(t, 400));
      buf = '';
    };

    const walk = (node, parentShown) => {
      if (truncated) return;

      if (node.nodeType === Node.TEXT_NODE) {
        if (!parentShown) return;
        const parent = node.parentElement;
        if (viewportOnly && parent && !inView(parent)) return;
        buf += node.nodeValue;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const el = node;
      const tag = el.localName;
      if (SKIP.has(tag)) return;
      const style = getComputedStyle(el);
      if (style.display === 'none') return;
      const shown = style.visibility === 'visible';
      const block = !INLINE.has(style.display);

      if (tag === 'iframe' || tag === 'frame') {
        flush();
        let where = el.getAttribute('src') || '';
        try { const u = new URL(where, location.href); where = u.origin + u.pathname; } catch { /* keep raw */ }
        push(`[iframe ${clip(where, 100)}] (contents not included; call browser_frames, then pass frameId)`);
        return;
      }
      if (tag === 'br') { flush(); return; }

      const role = shown ? roleOf(el, style) : null;
      if (role && el.getClientRects().length > 0 && (!viewportOnly || inView(el))) {
        flush();
        push(`[${refFor(el)}] ${role} "${nameOf(el)}"${stateOf(el)}`);
        // Semantic controls are fully described by their line; generic "clickable" wrappers still
        // contain content worth reading.
        if (role !== 'clickable') return;
      }

      const heading = /^h([1-6])$/.exec(tag);
      const marker = heading ? '#'.repeat(Number(heading[1])) + ' ' : tag === 'li' ? '- ' : null;
      const prevPrefix = prefix;
      if (block) flush();
      if (marker) prefix = marker;
      for (const child of childrenOf(el)) walk(child, shown);
      if (block || marker) flush();
      prefix = prevPrefix;
    };

    walk(document.body || document.documentElement, true);
    flush();

    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const header = [
      `Title: ${document.title}`,
      `URL: ${location.href}`,
      `Scroll: ${Math.round(window.scrollY)} of ${Math.round(maxScroll)} px`,
    ].join('\n');
    const tail = truncated ? '\n… (truncated: scroll and snapshot again, or pass viewportOnly)' : '';
    return { text: `${header}\n\n${lines.join('\n')}${tail}` };
  }

  // ── Finding an element by role and name instead of by ref ──────────────────

  // The controls a snapshot would list, found by the same rules: same visibility tests, same roles,
  // same names. So addressing an element by name can never reach anything a snapshot would not show.
  function controls() {
    const out = [];
    const walk = (node) => {
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      const tag = el.localName;
      if (SKIP.has(tag) || tag === 'iframe' || tag === 'frame') return;
      const style = getComputedStyle(el);
      if (style.display === 'none') return;
      const role = style.visibility === 'visible' ? roleOf(el, style) : null;
      if (role && el.getClientRects().length > 0) {
        out.push({ el, role, name: nameOf(el) });
        if (role !== 'clickable') return;
      }
      for (const child of childrenOf(el)) walk(child);
    };
    walk(document.body || document.documentElement);
    return out;
  }

  const describe = ({ role, name }) => `${role} "${name}"`;
  const hasTarget = (t) => Boolean(t && (t.ref || t.role || t.name));

  // Exact (case-insensitive) name matches win; otherwise names that contain the text.
  function resolveTarget(t) {
    if (t.ref) return resolve(t.ref);
    if (!t.role && !t.name) throw new Error('Say which element: a ref (from browser_snapshot) or a name, optionally with a role.');
    const wantRole = norm(t.role);
    const wantName = norm(t.name);
    const all = controls();
    const ofRole = wantRole ? all.filter((c) => c.role === wantRole) : all;
    let hits = ofRole;
    if (wantName) {
      hits = ofRole.filter((c) => norm(c.name) === wantName);
      if (!hits.length) hits = ofRole.filter((c) => norm(c.name).includes(wantName));
    }
    const label = [t.role && `role "${t.role}"`, t.name && `name "${t.name}"`].filter(Boolean).join(' ');
    const list = (cs) => cs.slice(0, 10).map((c) => `[${refFor(c.el)}] ${describe(c)}`).join('\n');
    if (hits.length === 1) return hits[0].el;
    if (hits.length > 1) {
      throw new Error(`${hits.length} visible elements match ${label}. Use the ref of the one you want:\n${list(hits)}${hits.length > 10 ? '\n…' : ''}`);
    }
    const near = wantRole ? ofRole : all;
    throw new Error(`No visible element matches ${label}.${near.length ? ` Elements on the page:\n${list(near)}${near.length > 10 ? '\n…' : ''}` : ''}`);
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  // Whole page, or one element (ref or name/role). `from` keeps only the text starting at the LAST
  // occurrence of a marker, which is how to read just the newest reply in a chat.
  function pageText({ maxChars = 30000, from, ref, role, name } = {}) {
    let text;
    if (hasTarget({ ref, role, name })) {
      const el = resolveTarget({ ref, role, name });
      text = el.innerText ?? el.textContent ?? '';
    } else {
      text = (document.body ? document.body.innerText : '') || '';
    }
    let note = '';
    if (from) {
      const i = text.lastIndexOf(from);
      if (i >= 0) text = text.slice(i);
      else note = `(marker "${clip(from, 60)}" not found; it is case-sensitive. Showing the text from the start.)\n`;
    }
    return { text: note + (text.length > maxChars ? text.slice(0, maxChars) + '\n… (truncated)' : text) };
  }

  // Cheap "has anything changed" check for browser_wait: answers the text conditions and returns a
  // fingerprint of the page text, so the background script never has to pull the whole text over.
  function probe({ text, gone } = {}) {
    const body = (document.body ? document.body.innerText : '') || '';
    let h = 5381;
    for (let i = 0; i < body.length; i++) h = ((h * 33) ^ body.charCodeAt(i)) | 0;
    const low = text || gone ? body.toLowerCase() : '';
    return {
      textOk: text ? low.includes(String(text).toLowerCase()) : true,
      goneOk: gone ? !low.includes(String(gone).toLowerCase()) : true,
      stamp: `${body.length}:${h}`,
    };
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  function mouse(el, type, x, y, Ctor = MouseEvent) {
    el.dispatchEvent(new Ctor(type, {
      bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: type.endsWith('down') ? 1 : 0,
    }));
  }

  // What a role/name lookup landed on, so the caller can see it hit the intended element.
  const matched = (msg, el) => (msg.ref ? undefined : describe({ role: roleOf(el, getComputedStyle(el)) || el.localName, name: nameOf(el) }));

  function click(msg) {
    const el = resolveTarget(msg);
    const ref = refFor(el);
    if (el.disabled === true) throw new Error(`Element ${ref} is disabled.`);
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;

    mouse(el, 'pointerdown', x, y, PointerEvent);
    mouse(el, 'mousedown', x, y);
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    mouse(el, 'pointerup', x, y, PointerEvent);
    mouse(el, 'mouseup', x, y);
    el.click();

    const atPoint = document.elementFromPoint(x, y);
    const covered = atPoint && atPoint !== el && !el.contains(atPoint) && !atPoint.contains(el);
    return {
      clicked: ref,
      matched: matched(msg, el),
      note: covered ? `Another element (<${atPoint.localName}>) appears to cover this point; the click may not have hit the intended target.` : undefined,
    };
  }

  function fire(el, type, Ctor, init) {
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, ...init }));
  }

  function submitFrom(el) {
    const form = el.form || el.closest?.('form');
    if (form && typeof form.requestSubmit === 'function') { form.requestSubmit(); return; }
    for (const type of ['keydown', 'keypress', 'keyup']) {
      fire(el, type, KeyboardEvent, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
    }
  }

  function type(msg) {
    const { text, append = false, submit = false } = msg;
    const el = resolveTarget(msg);
    const ref = refFor(el);
    if (isPasswordLike(el)) {
      throw new Error('Refusing to type into a password / card-number / one-time-code field. Ask the user to fill it in themselves.');
    }
    const tag = el.localName;
    const kind = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(kind)) {
      throw new Error(`Element ${ref} is a ${kind} input; use browser_click instead.`);
    }
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus({ preventScroll: true });

    if (tag === 'select') {
      const want = String(text).trim().toLowerCase();
      const opts = [...el.options];
      const hit = opts.find((o) => o.value.toLowerCase() === want || o.textContent.trim().toLowerCase() === want)
        || opts.find((o) => o.textContent.trim().toLowerCase().includes(want));
      if (!hit) throw new Error(`No option matching "${text}". Options: ${opts.map((o) => clip(o.textContent, 40)).join(' | ')}`);
      el.value = hit.value;
      fire(el, 'input', Event, {});
      fire(el, 'change', Event, {});
      return { ref, matched: matched(msg, el), selected: clip(hit.textContent, 80) };
    }

    if (tag === 'input' || tag === 'textarea') {
      const next = append ? el.value + text : String(text);
      el.value = next;
      fire(el, 'input', InputEvent, { inputType: 'insertText', data: String(text) });
      fire(el, 'change', Event, {});
    } else if (el.isContentEditable) {
      const sel = window.getSelection();
      sel.selectAllChildren(el);
      if (append) sel.collapseToEnd();
      if (!document.execCommand('insertText', false, String(text))) {
        el.textContent = (append ? el.textContent : '') + text;
        fire(el, 'input', InputEvent, { inputType: 'insertText', data: String(text) });
      }
    } else {
      throw new Error(`Element ${ref} is not a text field.`);
    }

    if (submit) submitFrom(el);
    return { ref, matched: matched(msg, el), typed: true, submitted: Boolean(submit) };
  }

  const KEYS = {
    Enter: ['Enter', 13], Escape: ['Escape', 27], Tab: ['Tab', 9], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
    ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39],
    Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], ' ': ['Space', 32],
  };

  function key(msg) {
    const { key: k } = msg;
    const named = hasTarget(msg);
    const target = named ? resolveTarget(msg) : (document.activeElement || document.body);
    if (named && typeof target.focus === 'function') target.focus({ preventScroll: true });
    const [code, keyCode] = KEYS[k] || [k.length === 1 ? 'Key' + k.toUpperCase() : k, k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0];
    const init = { key: k, code, keyCode, which: keyCode };
    fire(target, 'keydown', KeyboardEvent, init);
    const cancelled = !target.dispatchEvent(new KeyboardEvent('keypress', { bubbles: true, cancelable: true, composed: true, ...init }));
    fire(target, 'keyup', KeyboardEvent, init);
    if (!cancelled && k === 'Enter') {
      if (target.localName === 'input' && !['button', 'submit', 'checkbox', 'radio'].includes(target.type)) submitFrom(target);
      else if (target.localName === 'a' || target.localName === 'button') target.click();
    }
    return { pressed: k, matched: named ? matched(msg, target) : undefined };
  }

  function scroll(msg) {
    const { direction = 'down', amount = 600 } = msg;
    if (direction === 'to_element') {
      if (!hasTarget(msg)) throw new Error('direction "to_element" needs a ref, or a name.');
      resolveTarget(msg).scrollIntoView({ block: 'center', inline: 'center' });
    } else {
      const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
      const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
      (hasTarget(msg) ? resolveTarget(msg) : window).scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    return { scrollY: Math.round(window.scrollY), maxScrollY: Math.round(maxScroll) };
  }

  function readValue({ ref }) {
    const el = resolve(ref);
    // Same rule as snapshots and browser_type: never hand out password / card-number / one-time-code values.
    if (isPasswordLike(el)) return { value: '<hidden>' };
    const v = (el.localName === 'select' && el.selectedOptions[0]) ? el.selectedOptions[0].textContent
      : ('value' in el && el.type !== 'password' ? el.value : el.textContent);
    return { value: clip(v, 200) };
  }

  // ── Dispatch ───────────────────────────────────────────────────────────────

  function rect(msg) {
    const r = resolveTarget(msg).getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }

  function metrics() {
    return { innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio };
  }

  function src(msg) {
    const el = resolveTarget(msg);
    const node = el.tagName === 'IMG' ? el : el.querySelector('img');
    const target = node || el;
    return { src: target.getAttribute('src') || target.getAttribute('href') || '' };
  }

  // blob: URLs live in the page realm only, so the bytes must be read here, not from background.
  async function fetchBlob(msg) {
    if (typeof msg.url !== 'string' || !msg.url.startsWith('blob:')) {
      throw new Error('fetchBlob only accepts blob: URLs');
    }
    const res = await fetch(msg.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    let acc = '';
    for (let i = 0; i < buf.length; i += 0x8000) acc += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { mimeType: (res.headers.get('content-type') || '').split(';')[0].trim(), data: btoa(acc), bytes: buf.length };
  }

  const handlers = { snapshot, text: pageText, click, type, key, scroll, probe, readValue, rect, metrics, src, fetchBlob };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.__ffAgent !== true) return undefined;
    return Promise.resolve().then(() => {
      const fn = handlers[msg.cmd];
      if (!fn) throw new Error(`Unknown content command: ${msg.cmd}`);
      return fn(msg);
    }).catch((e) => ({ error: (e && e.message) || String(e) }));
  });
})();
