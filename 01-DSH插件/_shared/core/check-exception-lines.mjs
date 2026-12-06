import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const fi = args.indexOf('--file');
const file = fi >= 0 ? args[fi + 1] : join(HERE, 'exceptions.json');
const data = JSON.parse(readFileSync(file, 'utf8'));
const rows = (data.exceptions ?? []).filter((e) => typeof e.lines === 'number' && typeof e.threshold === 'number');
let red = 0;
for (const e of rows) {
  if (!existsSync(e.path)) { red++; console.log('RED ' + e.id + ' missing'); continue; }
  const text = readFileSync(e.path, 'utf8');
  const n = text.split(String.fromCharCode(10)).length - (text.endsWith(String.fromCharCode(10)) ? 1 : 0);
  if (n > e.threshold) { red++; console.log('RED ' + e.id + ' ' + n + ' > ' + e.threshold); }
  else console.log('ok  ' + e.id + ' ' + n + '/' + e.threshold);
}
console.log('exception-lines: ' + rows.length + ' red ' + red);
process.exit(red ? 1 : 0);
