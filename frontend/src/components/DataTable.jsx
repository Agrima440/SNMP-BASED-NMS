import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Columns3, FileDown, FileSpreadsheet } from 'lucide-react';

const xmlEscape = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const plain = (value) => String(value ?? '—').replace(/\s+/g, ' ').trim();

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function makePdf(title, columns, rows) {
  const safe = (value) => plain(value).normalize('NFKD').replace(/[^\x20-\x7e]/g, '?').replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const pageWidth = 842; const pageHeight = 595; const margin = 34; const contentWidth = pageWidth - margin * 2;
  const widths = columns.map(() => contentWidth / Math.max(1, columns.length));
  const wrap = (value, width) => {
    const maxChars = Math.max(8, Math.floor((width - 12) / 4.2)); const words = safe(value).split(' '); const lines = []; let line = '';
    for (const word of words) { if ((line + ' ' + word).trim().length > maxChars && line) { lines.push(line); line = word; } else line = (line ? `${line} ` : '') + word; }
    if (line) lines.push(line); return lines;
  };
  const timestamp = new Date().toLocaleString();
  const makePage = (pageNumber) => {
    const commands = ['q', '0.10 0.20 0.34 rg', `0 ${pageHeight - 62} ${pageWidth} 62 re f`, 'Q', 'BT', '/F1 16 Tf', '1 1 1 rg', `1 0 0 1 ${margin} ${pageHeight - 39} Tm`, `(${safe(title)}) Tj`, '/F1 8 Tf', `1 0 0 1 ${pageWidth - 225} ${pageHeight - 37} Tm`, `(${safe(`SNMP NMS  |  ${timestamp}`)}) Tj`, 'ET'];
    const headerY = pageHeight - 82; const headerH = 24;
    commands.push('0.89 0.92 0.96 rg', `${margin} ${headerY - headerH} ${contentWidth} ${headerH} re f`);
    let x = margin;
    columns.forEach((column, index) => {
      commands.push('BT', '/F1 8 Tf', '0.12 0.20 0.31 rg', `1 0 0 1 ${x + 6} ${headerY - 15} Tm`, `(${safe(column.label).slice(0, 48)}) Tj`, 'ET');
      x += widths[index];
    });
    commands.push('0.78 0.82 0.88 RG', '0.6 w', `${margin} ${headerY - headerH} m ${margin + contentWidth} ${headerY - headerH} l S`);
    return { commands, y: headerY - headerH, rowsOnPage: 0 };
  };
  const pages = [makePage(1)];
  rows.forEach((row, rowIndex) => {
    const cellLines = columns.map((column, index) => wrap(column.exportValue(row), widths[index]));
    const rowHeight = Math.max(22, Math.min(8, Math.max(...cellLines.map((lines) => lines.length))) * 10 + 10);
    let current = pages[pages.length - 1];
    if (current.y - rowHeight < 45) { current = makePage(pages.length + 1); pages.push(current); }
    if (rowIndex % 2 === 1) current.commands.push('0.965 0.975 0.987 rg', `${margin} ${current.y - rowHeight} ${contentWidth} ${rowHeight} re f`);
    let x = margin;
    cellLines.forEach((lines, columnIndex) => {
      current.commands.push('BT', '/F1 8 Tf', '0.20 0.27 0.37 rg');
      lines.slice(0, 8).forEach((line, lineIndex) => current.commands.push(`1 0 0 1 ${x + 6} ${current.y - 14 - lineIndex * 10} Tm`, `(${line.slice(0, 120)}) Tj`));
      current.commands.push('ET'); x += widths[columnIndex];
    });
    current.y -= rowHeight; current.rowsOnPage += 1;
    current.commands.push('0.88 0.90 0.93 RG', '0.35 w', `${margin} ${current.y} m ${margin + contentWidth} ${current.y} l S`);
  });
  pages.forEach((page, index) => {
    page.commands.push('0.78 0.82 0.88 RG', '0.5 w', `${margin} 31 m ${pageWidth - margin} 31 l S`, 'BT', '/F1 8 Tf', '0.38 0.45 0.55 rg', `1 0 0 1 ${margin} 18 Tm`, '(SNMP NMS  |  Confidential operational inventory) Tj', `1 0 0 1 ${pageWidth - 100} 18 Tm`, `(${index + 1} / ${pages.length}) Tj`, 'ET');
  });
  const objects = [];
  const add = (value) => { objects.push(value); return objects.length; };
  const catalogId = add(''); const pagesId = add(''); const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds = [];
  pages.forEach((page) => {
    const content = page.commands.join('\n');
    const contentId = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`));
  });
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length; pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => { pdf += `${String(offset).padStart(10, '0')} 00000 n \n`; });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([pdf], { type: 'application/pdf' });
}

export default function DataTable({ columns, rows, rowKey, title, className = '', onRowClick, emptyState }) {
  const storageKey = `snmp-nms-columns-${title}`;
  const [page, setPage] = useState(1); const [pageSize, setPageSize] = useState(10);
  const [menuOpen, setMenuOpen] = useState(false);
  const pickerRef = useRef(null);
  const [selectedKeys, setSelectedKeys] = useState(() => {
    try { const saved = JSON.parse(localStorage.getItem(storageKey)); return Array.isArray(saved) ? saved : columns.map(({ key }) => key); }
    catch { return columns.map(({ key }) => key); }
  });
  useEffect(() => { setPage(1); }, [rows.length, pageSize]);
  useEffect(() => { localStorage.setItem(storageKey, JSON.stringify(selectedKeys)); }, [storageKey, selectedKeys]);
  useEffect(() => {
    if (!menuOpen) return undefined;
    const closeOnOutsidePointer = (event) => {
      if (!pickerRef.current?.contains(event.target)) setMenuOpen(false);
    };
    const closeOnEscape = (event) => { if (event.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [menuOpen]);
  const visibleColumns = useMemo(() => columns.filter(({ key }) => selectedKeys.includes(key)), [columns, selectedKeys]);
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const pageRows = rows.slice((safePage - 1) * pageSize, safePage * pageSize);
  const selectedForExport = visibleColumns.length ? visibleColumns : columns;
  const excel = () => {
    const headers = selectedForExport.map(({ label }) => `<Cell><Data ss:Type="String">${xmlEscape(label)}</Data></Cell>`).join('');
    const body = rows.map((row) => `<Row>${selectedForExport.map((column) => `<Cell><Data ss:Type="String">${xmlEscape(column.exportValue(row))}</Data></Cell>`).join('')}</Row>`).join('');
    const workbook = `<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="${xmlEscape(title).slice(0, 31)}"><Table><Row>${headers}</Row>${body}</Table></Worksheet></Workbook>`;
    download(new Blob([workbook], { type: 'application/vnd.ms-excel;charset=utf-8' }), `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.xls`);
  };
  const pdf = () => download(makePdf(title, selectedForExport, rows), `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pdf`);
  return <>
    <div className="table-tools"><div className="table-export-actions"><button type="button" onClick={excel} title="Download Excel workbook"><FileSpreadsheet size={14}/> Excel</button><button type="button" onClick={pdf} title="Download PDF"><FileDown size={14}/> PDF</button><div className="column-picker" ref={pickerRef}><button type="button" onClick={() => setMenuOpen((open) => !open)} aria-expanded={menuOpen}><Columns3 size={14}/> Columns</button>{menuOpen && <div className="column-menu">{columns.map(({ key, label }) => <label key={key}><input type="checkbox" checked={selectedKeys.includes(key)} onChange={() => setSelectedKeys((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key])}/>{label}</label>)}<button type="button" className="column-reset" onClick={() => setSelectedKeys(columns.map(({ key }) => key))}>Show all columns</button></div>}</div></div><span className="table-row-count">{rows.length.toLocaleString()} rows</span></div>
    {rows.length ? <><div className="table-scroll"><table className={`data-table ${className}`}><thead><tr>{visibleColumns.map((column) => <th key={column.key}>{column.label}</th>)}</tr></thead><tbody>{pageRows.map((row, index) => <tr key={rowKey(row)} onClick={onRowClick ? () => onRowClick(row) : undefined}>{visibleColumns.map((column) => <td key={column.key}>{column.render ? column.render(row, index) : column.exportValue(row)}</td>)}</tr>)}</tbody></table></div><div className="table-pagination"><span>Showing {rows.length ? ((safePage - 1) * pageSize + 1).toLocaleString() : 0}–{Math.min(safePage * pageSize, rows.length).toLocaleString()} of {rows.length.toLocaleString()}</span><label>Rows per page <select value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }}><option>10</option><option>25</option><option>50</option><option>100</option></select></label><div><button type="button" disabled={safePage <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))} aria-label="Previous page"><ChevronLeft size={15}/></button><b>{safePage} / {pageCount}</b><button type="button" disabled={safePage >= pageCount} onClick={() => setPage((current) => Math.min(pageCount, current + 1))} aria-label="Next page"><ChevronRight size={15}/></button></div></div></> : emptyState || <div className="empty-state"><b>No records</b></div>}
  </>;
}
