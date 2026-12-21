// Small PDF 1.4 writer for JPEG-backed manga pages. Pages are supplied as
// { data: Uint8Array, width: number, height: number } records.
const enc = new TextEncoder();
const ascii = text => enc.encode(text);

function join(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

export function makePdf(pages) {
  if (!pages?.length) throw new Error('PDF needs at least one page');
  const parts = [new Uint8Array([37,80,68,70,45,49,46,52,10,37,226,227,207,211,10])];
  const offsets = [0];
  let position = parts[0].length;
  const add = bytes => { parts.push(bytes); position += bytes.length; };
  const object = (id, body) => {
    offsets[id] = position;
    add(ascii(`${id} 0 obj\n${body}\nendobj\n`));
  };
  const streamObject = (id, dictionary, data) => {
    offsets[id] = position;
    add(ascii(`${id} 0 obj\n${dictionary.replace('__LENGTH__', String(data.length))}\nstream\n`));
    add(data);
    add(ascii('\nendstream\nendobj\n'));
  };

  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const pageIds = pages.map((_, i) => 3 + i * 3);
  object(2, `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  pages.forEach((page, i) => {
    const pageId = pageIds[i], imageId = pageId + 1, contentId = pageId + 2;
    const scale = Math.min(612 / page.width, 792 / page.height);
    const width = (page.width * scale).toFixed(2), height = (page.height * scale).toFixed(2);
    object(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    streamObject(imageId, `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length __LENGTH__ >>`, page.data);
    const commands = ascii(`q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ`);
    streamObject(contentId, `<< /Length __LENGTH__ >>`, commands);
  });

  const xrefOffset = position;
  const xref = ['xref\n', `0 ${pages.length * 3 + 3}\n`, '0000000000 65535 f \n'];
  for (let id = 1; id < pages.length * 3 + 3; id++) xref.push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  add(ascii(xref.join('')));
  add(ascii(`trailer\n<< /Size ${pages.length * 3 + 3} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`));
  return join(parts);
}
