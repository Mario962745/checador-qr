// Generador mínimo de PDF (carta horizontal, texto y tablas) sin dependencias externas.
const ANCHO = 792, ALTO = 612, MARGEN = 36;

// Las fuentes estándar del PDF usan Latin-1: se sustituye lo que no existe ahí.
const limpiar = (s) => String(s ?? '').replace(/[–—]/g, '-').replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
  .replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
const escapar = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
// Ancho aproximado (por exceso) de Helvetica, en fracción del tamaño de letra.
const anchoLetra = (c) => /[ijl.,:;'|!()[\] fIt-]/.test(c) ? 0.34 : /[mwMW@%]/.test(c) ? 0.95 : /[A-ZÁÉÍÓÚÑ]/.test(c) ? 0.74 : 0.58;

function partir(texto, ancho, tam) {
  const lineas = []; let linea = '', w = 0;
  for (const palabra of limpiar(texto).split(/(?<= )/)) {
    const wp = [...palabra].reduce((s, c) => s + anchoLetra(c) * tam, 0);
    if (linea && w + wp > ancho) { lineas.push(linea.trimEnd()); linea = ''; w = 0; }
    for (const c of palabra) {          // palabras más anchas que la celda se cortan
      const wc = anchoLetra(c) * tam;
      if (linea && w + wc > ancho) { lineas.push(linea); linea = ''; w = 0; }
      linea += c; w += wc;
    }
  }
  lineas.push(linea.trimEnd());
  return lineas;
}

// bloques: { h1 } | { h2 } | { p } | { salto: true } | { cols: [{ t, k, w }], filas: [...] }
export function crearPdf({ titulo, pie }, bloques) {
  const paginas = []; let ops, y;
  const nueva = () => { ops = []; paginas.push(ops); y = ALTO - MARGEN; };
  const texto = (s, x, yy, tam, negrita) => ops.push(`BT /${negrita ? 'F2' : 'F1'} ${tam} Tf ${x.toFixed(1)} ${yy.toFixed(1)} Td (${escapar(limpiar(s))}) Tj ET`);
  const cabe = (alto) => { if (y - alto < MARGEN + 16) { nueva(); return false; } return true; };
  const parrafo = (s, tam, negrita, antes) => {
    y -= antes;
    for (const l of partir(s, ANCHO - 2 * MARGEN, tam)) { cabe(tam * 1.3); y -= tam * 1.3; texto(l, MARGEN, y, tam, negrita); }
  };
  nueva();
  for (const b of bloques) {
    if (b.salto) { if (ops.length) nueva(); }
    else if (b.h1) parrafo(b.h1, 14, true, 0);
    else if (b.h2) { cabe(60); parrafo(b.h2, 10.5, true, 8); }
    else if (b.p) parrafo(b.p, 8.5, false, 2);
    else if (b.cols) {
      const T = 7.5, total = b.cols.reduce((s, c) => s + c.w, 0), util = ANCHO - 2 * MARGEN;
      const cols = b.cols.map((c) => ({ ...c, w: c.w / total * util }));
      const fila = (celdas, negrita) => {
        const partes = celdas.map((v, i) => partir(v, cols[i].w - 6, T));
        const alto = Math.max(...partes.map((p) => p.length)) * T * 1.25 + 5;
        if (!cabe(alto) && !negrita) fila(cols.map((c) => c.t), true);
        let x = MARGEN;
        if (negrita) ops.push(`0.92 g ${MARGEN} ${(y - alto).toFixed(1)} ${util} ${alto.toFixed(1)} re f 0 g`);
        partes.forEach((p, i) => {
          p.forEach((l, n) => texto(l, x + 3, y - T - 2 - n * T * 1.25, T, negrita));
          ops.push(`0.5 w 0.7 G ${x.toFixed(1)} ${(y - alto).toFixed(1)} ${cols[i].w.toFixed(1)} ${alto.toFixed(1)} re S 0 G`);
          x += cols[i].w;
        });
        y -= alto;
      };
      y -= 4;
      cabe(40);
      fila(cols.map((c) => c.t), true);
      for (const f of b.filas) fila(cols.map((c) => f[c.k] ?? ''), false);
    }
  }
  paginas.forEach((p, i) => { ops = p; texto(`${pie}  |  Página ${i + 1} de ${paginas.length}`, MARGEN, MARGEN - 12, 7, false); });

  // Ensamblado: 1 catálogo, 2 páginas, 3 y 4 fuentes, 5 información, después cada página y su contenido
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${paginas.length} /Kids [${paginas.map((_, i) => `${6 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Title (${escapar(limpiar(titulo))}) /Producer (Checador QR) >>`];
  paginas.forEach((p, i) => {
    const c = p.join('\n');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ANCHO} ${ALTO}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
  });
  let pdf = '%PDF-1.4\n'; const pos = [];
  objs.forEach((o, i) => { pos.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${pos.map((p) => String(p).padStart(10, '0') + ' 00000 n \n').join('')}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
