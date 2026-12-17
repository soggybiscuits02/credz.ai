#!/usr/bin/env node
/**
 * Package the MV3 Chrome extension into an uploadable zip.
 *
 *   node scripts/pack-extension.mjs         → packages/extension/dist/credz-seller-node-<version>.zip
 *
 * Copies only the runtime files (manifest, service worker, connector, offscreen,
 * popup, icons) into dist/unpacked/ and zips it with the system `zip` binary
 * (or falls back to a minimal store-only zip writer when `zip` is unavailable).
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = resolve(HERE, '../packages/extension');
const RUNTIME = ['manifest.json', 'service-worker.js', 'connector.js', 'offscreen.html', 'offscreen.js', 'popup.html', 'popup.js', 'icons'];
const DIST = join(EXT, 'dist');
const UNPACKED = join(DIST, 'unpacked');

const manifest = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
const outName = `credz-seller-node-${manifest.version}.zip`;
const outPath = join(DIST, outName);

rmSync(UNPACKED, { recursive: true, force: true });
mkdirSync(UNPACKED, { recursive: true });
for (const item of RUNTIME) {
  const src = join(EXT, item);
  if (!existsSync(src)) continue;
  cpSync(src, join(UNPACKED, item), { recursive: true });
}

let zipped = false;
try {
  rmSync(outPath, { force: true });
  execFileSync('zip', ['-r', '-q', outPath, '.'], { cwd: UNPACKED, stdio: 'inherit' });
  zipped = true;
} catch {
  zipped = false;
}

if (!zipped) {
  // Fallback: store-only zip (PKZIP method 0) — valid for Chrome "Load unpacked"/zip upload.
  const files = [];
  const walk = (dir, rel = '') => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(full).isDirectory()) walk(full, r);
      else files.push({ name: r, data: readFileSync(full) });
    }
  };
  walk(UNPACKED);
  const chunks = [];
  const central = [];
  let offset = 0;
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, f.data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(f.data.length, 20);
    cd.writeUInt32LE(f.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + f.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  writeFileSync(outPath, Buffer.concat([...chunks, centralBuf, end]));
}

console.log(`extension packed: ${outPath} (${statSync(outPath).size} bytes, unpacked: ${UNPACKED})`);
