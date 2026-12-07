// Copies the app's screens into website/app/ so the website runs the real interface on made-up data
// (website/demo-api.js). Run it again after changing public/; the website workflow runs it on deploy.
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'website', 'app');

rmSync(out, { recursive: true, force: true });
cpSync(path.join(root, 'public'), out, { recursive: true });
cpSync(path.join(root, 'lib', 'filters.js'), path.join(out, 'filters.js'));

const page = path.join(out, 'index.html');
let html = readFileSync(page, 'utf8');
const swap = (from, to) => {
  if (!html.includes(from)) throw new Error(`build-demo: public/index.html no longer has ${from}`);
  html = html.replace(from, to);
};
swap('__SESSION_KEY__', 'demo');
swap('href="/styles.css">', 'href="styles.css">\n  <link rel="stylesheet" href="../demo-app.css">');
// The stand-in server must load before the app asks it anything.
swap('<script type="module" src="/app.js">', '<script type="module" src="../demo-api.js"></script>\n  <script type="module" src="app.js">');
writeFileSync(page, html);
