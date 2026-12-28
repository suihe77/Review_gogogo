import fs from 'node:fs';
import path from 'node:path';
const dir = path.dirname(new URL(import.meta.url).pathname);
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
let html = read('template.html');
const css = read('style.css');
const parsers = read('parsers.js');
const app = read('app.js');
const seed = read('seed.json').trim().replace(/</g, '\\u003c');
html = html
  .replace('/*__CSS__*/', () => css)
  .replace('/*__SEED__*/', () => seed)
  .replace('/*__PARSERS__*/', () => parsers)
  .replace('/*__APP__*/', () => app);
const out = process.argv[2] || path.join(dir, 'index.html');
fs.writeFileSync(out, html);
console.log('built', out, html.length, 'bytes');
