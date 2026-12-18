// Shared DOM helpers for browser-side source adapters.
export function textOf(el) { return el ? el.textContent.trim() : ''; }
export function stripHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent.trim();
}
export function firstImgUrl(el) {
  const img = el && el.querySelector('img');
  if (!img) return null;
  return img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || img.getAttribute('src');
}
