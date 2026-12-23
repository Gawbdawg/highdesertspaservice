// Minimal CSV serializer — no dependency needed for something this small.
// columns: [{ key: 'name', header: 'Name' }, ...] — key can be a dotted path like 'equipment.brand'.

function getPath(obj, path) {
  return path.split('.').reduce((val, key) => (val && typeof val === 'object' ? val[key] : undefined), obj);
}

function escapeCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  // Customer-typed text starting with = + - @ would run as a formula in Excel/Sheets
  // (e.g. a name of =HYPERLINK(...)). Prefix it with a quote; plain numbers are left alone.
  if (/^[=+\-@\t\r]/.test(str) && !/^-?\d+(\.\d+)?$/.test(str)) str = `'${str}`;
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(rows, columns) {
  const header = columns.map((c) => escapeCell(c.header)).join(',');
  const lines = rows.map((row) =>
    columns.map((c) => escapeCell(getPath(row, c.key))).join(',')
  );
  return [header, ...lines].join('\r\n') + '\r\n';
}

module.exports = { toCsv };
