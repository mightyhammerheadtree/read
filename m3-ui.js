import * as M3 from './assets/m3svelte.js';

export { M3 };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function rawSnippet(html, setup) {
  return M3.createRawSnippet(() => ({ render: () => html, setup }));
}

export function textSnippet(text) {
  return rawSnippet(`<span>${escapeHtml(text)}</span>`);
}

export function createScope() {
  const instances = [];
  const cleanups = [];
  let destroyed = false;
  const scope = {
    get destroyed() { return destroyed; },
    mount(Component, target, props = {}) {
      if (destroyed || !target) return null;
      const instance = M3.mount(Component, { target, props });
      instances.push(instance);
      return instance;
    },
    onCleanup(fn) { if (typeof fn === 'function') cleanups.push(fn); },
    button(target, { label = '', variant = 'filled', size = 's', onclick, href, title, disabled = false, className = '' } = {}) {
      const props = { variant, size, iconType: 'none', children: textSnippet(label) };
      if (onclick) props.onclick = onclick;
      if (href) props.href = href;
      if (title) { props.title = title; props['aria-label'] = title; }
      if (disabled) props.disabled = true;
      const instance = this.mount(M3.Button, target, props);
      if (className) {
        const node = target.querySelector(':scope > .m3-container') || target.lastElementChild;
        for (const name of className.split(/\s+/).filter(Boolean)) node?.classList.add(name);
      }
      return instance;
    },
    chip(target, { label = '', variant = 'input', selected = false, onclick, title } = {}) {
      const props = { variant, selected, children: textSnippet(label) };
      if (onclick) props.onclick = onclick;
      if (title) props.title = title;
      return this.mount(M3.Chip, target, props);
    },
    card(target, { html = '', onclick, variant = 'filled', className = '' } = {}) {
      const instance = this.mount(M3.Card, target, { variant, children: rawSnippet(html), onclick });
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
