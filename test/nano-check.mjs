// Frozen-behavior check for the userscript's pure logic (nanolize-style
// design-tests: written against the original, rerun after the rewrite).
// Usage: node test/nano-check.mjs <path-to-booru-pool-downloader.user.js>
import { readFileSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const srcPath = process.argv[2];
if (!srcPath) {
  console.error('usage: node test/nano-check.mjs <userscript path>');
  process.exit(2);
}

const src = readFileSync(srcPath, 'utf8');
// Inject an export hook inside the IIFE so node can reach the pure functions
// without changing the file on disk.
const hook =
  '  globalThis.__bpd = { buildZip, sanitizeName, updateCrc, postFileUrl, postFileExt, filenameFor };';
if (!/\}\)\(\);\s*$/.test(src)) {
  console.error('FAIL: no trailing IIFE close found to hook into');
  process.exit(2);
}
const hooked = src.replace(/\}\)\(\);\s*$/, hook + '\n})();');

// Fixed clock so ZIP bytes are deterministic across versions.
class FixedDate extends Date {
  static now() { return 1750000000000; }
  constructor(...a) { a.length ? super(...a) : super(1750000000000); }
  getHours() { return 12; }
  getMinutes() { return 34; }
  getSeconds() { return 56; }
  getFullYear() { return 2025; }
  getMonth() { return 5; }
  getDate() { return 15; }
}

const el = () => ({ style: {}, innerHTML: '', appendChild() {}, remove() {}, click() {}, addEventListener() {}, querySelector: el, setAttribute() {} });
const sandbox = {
  console,
  setTimeout,
  Date: FixedDate,
  TextEncoder,
  Blob,
  Uint8Array,
  Int32Array,
  DataView,
  FileReader: class { readAsDataURL() { /* not exercised here */ } },
  process: { env: {} },
  location: {
    hostname: 'danbooru.donmai.us',
    pathname: '/pools/12345',
    origin: 'https://danbooru.donmai.us',
  },
  document: { createElement: el, getElementById: () => null, documentElement: el() },
  GM_getValue: (_k, def) => def,
  GM_setValue: () => {},
};
vm.createContext(sandbox);
vm.runInNewContext(hooked, sandbox, { filename: path.basename(srcPath) });
const bpd = sandbox.__bpd;
if (!bpd) { console.error('FAIL: export hook did not run'); process.exit(2); }

let failures = 0;
const eq = (label, got, want) => {
  const ok = got === want;
  if (!ok) { console.error(`FAIL ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); failures++; }
};

// sanitizeName
eq('sanitize empty', bpd.sanitizeName(''), 'pool');
eq('sanitize null', bpd.sanitizeName(null), 'pool');
eq('sanitize punct', bpd.sanitizeName('My Comic: Ch. 1/2'), 'My Comic_ Ch_ 1_2');
eq('sanitize trim', bpd.sanitizeName('  spaced  '), 'spaced');
eq('sanitize long', bpd.sanitizeName('x'.repeat(80)), 'x'.repeat(60));
eq('sanitize dash+space kept', bpd.sanitizeName('a-b c'), 'a-b c');

// post URL/ext
eq('url protocol-relative', bpd.postFileUrl({ file_url: '//cdn.x/y.png' }), 'https://cdn.x/y.png');
eq('url root-relative', bpd.postFileUrl({ file_url: '/data/y.png' }), 'https://danbooru.donmai.us/data/y.png');
eq('url absolute', bpd.postFileUrl({ file_url: 'https://a/z.png' }), 'https://a/z.png');
eq('url nested file.url', bpd.postFileUrl({ file: { url: '//cdn.x/n.jpg' } }), 'https://cdn.x/n.jpg');
eq('url missing', bpd.postFileUrl({}), '');
eq('ext direct', bpd.postFileExt({ file_ext: 'png' }), 'png');
eq('ext nested', bpd.postFileExt({ file: { ext: 'jpg' } }), 'jpg');
eq('ext fallback', bpd.postFileExt({}), 'bin');
eq('filename', bpd.filenameFor(0, { file_ext: 'png' }), '12345_0001.png');
eq('filename 10', bpd.filenameFor(9, { file_ext: 'webm' }), '12345_0010.webm');

// CRC32 vs the standard polynomial check value: crc32("a") = 0xE8B7BE43
const crcA = (bpd.updateCrc(-1, new TextEncoder().encode('a')) ^ -1) >>> 0;
eq('crc32 "a"', crcA, 0xe8b7be43);
eq('crc32 empty', (bpd.updateCrc(-1, new Uint8Array(0)) ^ -1) >>> 0, 0);

// buildZip: 2 entries, deterministic clock
const enc = new TextEncoder();
const entries = [
  { name: '12345_0001.png', blob: new Blob([enc.encode('alpha')]) },
  { name: '12345_0002.jpg', blob: new Blob([enc.encode('beta-gamma')]) },
];
const blob = await bpd.buildZip(entries);
const u8 = new Uint8Array(await blob.arrayBuffer());
const dv = new DataView(u8.buffer);

const u32 = (o) => dv.getUint32(o, true);
const u16 = (o) => dv.getUint16(o, true);
eq('zip type', blob.type, 'application/zip');
eq('zip lfh sig', u32(0), 0x04034b50);
eq('zip store method', u16(8), 0);
const name1 = enc.encode('12345_0001.png');
eq('zip name len', u16(26), name1.length);
const crc1 = (bpd.updateCrc(-1, enc.encode('alpha')) ^ -1) >>> 0;
eq('zip crc1', u32(14), crc1);
eq('zip size1', u32(18), 5);
// second local header sits right after entry 1
const off2 = 30 + name1.length + 5;
eq('zip lfh2 sig', u32(off2), 0x04034b50);
// central directory starts after entry 2
const cdStart = off2 + 30 + enc.encode('12345_0002.jpg').length + 10;
eq('zip cd sig', u32(cdStart), 0x02014b50);
// EOCD is the last 22 bytes
const eo = u8.length - 22;
eq('zip eocd sig', u32(eo), 0x06054b50);
eq('zip eocd count', u16(eo + 8), 2);
eq('zip eocd cd size', u32(eo + 12), u8.length - 22 - cdStart);
eq('zip eocd cd offset', u32(eo + 16), cdStart);
eq('zip entry bytes', enc.encode('alpha').every((b, i) => u8[30 + name1.length + i] === b), true);

// structural: unzip agrees when the tool exists
let unzipOk = null;
try {
  const tmp = '/tmp/opencode/nano-check-out.zip';
  writeFileSync(tmp, u8);
  execFileSync('unzip', ['-t', tmp], { stdio: 'pipe' });
  unzipOk = true;
} catch (e) {
  unzipOk = e.code === 'ENOENT' ? 'skipped (no unzip)' : false;
}
if (unzipOk === false) { console.error('FAIL unzip -t rejected the zip'); failures++; }

console.log(
  `${failures ? 'FAIL' : 'PASS'} ${srcPath}: ${failures} failures` +
    (typeof unzipOk === 'string' ? ` (unzip: ${unzipOk})` : ' (unzip: ok)')
);
process.exit(failures ? 1 : 0);
