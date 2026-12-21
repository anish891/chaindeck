// Rebuilds public/vendor/html2pdf.bundle.min.js (the PDF export) and its licence file from the npm packages.
//
// Why not html2pdf.js's own bundle: its latest release (0.14.0) ships jsPDF 4.0.0 and DOMPurify 3.3.1, both with published
// advisories. This builds the same html2pdf.js source with the versions below. To update: change them, run
//   node scripts/build-html2pdf.mjs
// then try the PDF export and put the printed hash into test/verify-security.js.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'vite';

const VERSIONS = { 'html2pdf.js': '0.14.0', html2canvas: '1.4.1', jspdf: '4.2.1', dompurify: '3.5.2', canvg: '3.0.11', 'core-js': '3.52.0' };
const vendor = path.join(import.meta.dirname, '../public/vendor');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'html2pdf-build-')));
try {
  const { 'html2pdf.js': html2pdf, ...overrides } = VERSIONS;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: { 'html2pdf.js': html2pdf }, overrides }));
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit' });
  fs.writeFileSync(path.join(dir, 'entry.js'), "import html2pdf from 'html2pdf.js/src/index.js';\nwindow.html2pdf = html2pdf;\n");
  const used = new Set();
  const out = await build({
    configFile: false,
    root: dir,
    logLevel: 'warn',
    publicDir: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'used-packages', generateBundle(_, bundle) {
      for (const c of Object.values(bundle)) for (const id of Object.keys(c.modules || {})) {
        const m = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id);
        if (m) used.add(m[1]);
      }
    } }],
    build: { write: false, target: 'es2020', modulePreload: false, rollupOptions: { input: path.join(dir, 'entry.js'), output: { format: 'iife', codeSplitting: false } } }
  });
  const chunks = [out].flat().flatMap(o => o.output).filter(c => c.type === 'chunk');
  if (chunks.length !== 1) throw new Error(`expected one file, got ${chunks.length}`);
  const read = (pkg, f) => fs.readFileSync(path.join(dir, 'node_modules', pkg, f), 'utf8');
  const packages = [...used].sort().map(name => {
    const { version, license } = JSON.parse(read(name, 'package.json'));
    const file = fs.readdirSync(path.join(dir, 'node_modules', name)).find(f => /^licen[cs]e/i.test(f));
    return { name, version, license, text: file ? read(name, file).trim() : `Licence: ${license} (no licence file in the package)` };
  });
  const list = packages.map(p => `${p.name} ${p.version}`).join(', ');
  const code = `/*! Built by scripts/build-html2pdf.mjs from: ${list}. Licences: LICENSE-html2pdf.bundle.txt */\n${chunks[0].code}`;
  fs.writeFileSync(path.join(vendor, 'html2pdf.bundle.min.js'), code);
  fs.writeFileSync(path.join(vendor, 'LICENSE-html2pdf.bundle.txt'), `html2pdf.bundle.min.js contains the packages below.\n\n${packages.map(p => `${'='.repeat(72)}\n${p.name} ${p.version} (${p.license})\n${'='.repeat(72)}\n\n${p.text}\n`).join('\n')}`);
  console.log(`${list}\n${code.length} bytes\nsha512-${createHash('sha512').update(code).digest('base64')}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
