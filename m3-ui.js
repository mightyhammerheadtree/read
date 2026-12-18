import * as M3 from './assets/m3svelte.js';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function rawSnippet(html, setup) {
  return M3.createRawSnippet(() => ({ render: () => html, setup }));
}

function textSnippet(text) {
  return rawSnippet(`<span>${escapeHtml(text)}</span>`);
}

let snackbarMounted = false;

export function showSnackbar(message, timeout = 3600) {
  const host = document.querySelector('#b-manga-snackbar-host');
  if (host && !snackbarMounted) {
    M3.mount(M3.Snackbar, { target: host });
    snackbarMounted = true;
  }
  try { M3.snackbar(String(message ?? ''), {}, false, timeout); }
  catch { console.info('[b-manga]', message); }
}

export function createScope() {
  const instances = [];
  const cleanups = [];
  let destroyed = false;
  const scope = {
    mount(Component, target, props = {}) {
      if (destroyed || !target) return null;
      const instance = M3.mount(Component, { target, props });
      instances.push(instance);
      return instance;
    },
    onCleanup(fn) { if (typeof fn === 'function') cleanups.push(fn); },
    button(target, { label = '', variant = 'filled', size = 's', onclick, title, disabled = false, className = '' } = {}) {
      const props = { variant, size, iconType: 'none', children: textSnippet(label) };
      if (onclick) props.onclick = onclick;
      if (title) { props.title = title; props['aria-label'] = title; }
      if (disabled) props.disabled = true;
      const instance = this.mount(M3.Button, target, props);
      if (className) {
        const node = target.querySelector(':scope > .m3-container') || target.lastElementChild;
        for (const name of className.split(/\s+/).filter(Boolean)) node?.classList.add(name);
      }
      return instance;
    },
    card(target, { html = '', onclick, variant = 'filled', className = '', ariaLabel = '' } = {}) {
      const props = { variant, children: rawSnippet(html), onclick };
      if (ariaLabel) props['aria-label'] = ariaLabel;
      const instance = this.mount(M3.Card, target, props);
      const node = target.querySelector(':scope > .m3-container') || target.lastElementChild;
      if (className) for (const name of className.split(/\s+/).filter(Boolean)) node?.classList.add(name);
      return instance;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      while (cleanups.length) { try { cleanups.pop()(); } catch {} }
      while (instances.length) { try { M3.unmount(instances.pop()); } catch {} }
    }
  };
  return scope;
}
