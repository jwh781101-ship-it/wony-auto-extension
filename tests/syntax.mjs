/**
 * 문법 검사: 확장 패키지의 모든 JS/JSON 파일이 브라우저에서 파싱 가능한지 확인한다.
 * (ESM 파일은 .mjs 사본으로 만들어 `node --check` 로 검사)
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const skip = new Set(['node_modules', '.git', 'tests', 'downloads', 'dist']);

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name) || name.startsWith('.')) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

const files = walk(root);
const jsFiles = files.filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
const jsonFiles = files.filter((f) => f.endsWith('.json'));

let failed = 0;

const tmp = mkdtempSync(join(tmpdir(), 'wat-check-'));
for (const file of jsFiles) {
  const target = join(tmp, relative(root, file).replace(/[\\/]/g, '_') + '.mjs');
  copyFileSync(file, target);
  try {
    execFileSync(process.execPath, ['--check', target], { stdio: 'pipe' });
    console.log('✔ JS  ', relative(root, file));
  } catch (error) {
    failed += 1;
    console.log('✘ JS  ', relative(root, file), '\n', String(error.stderr || error.message).slice(0, 400));
  }
}
rmSync(tmp, { recursive: true, force: true });

for (const file of jsonFiles) {
  try {
    JSON.parse(readFileSync(file, 'utf8'));
    console.log('✔ JSON', relative(root, file));
  } catch (error) {
    failed += 1;
    console.log('✘ JSON', relative(root, file), String(error.message));
  }
}

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const required = ['manifest_version', 'name', 'version', 'background', 'action', 'permissions', 'host_permissions'];
for (const key of required) {
  if (!(key in manifest)) {
    failed += 1;
    console.log('✘ manifest 키 누락:', key);
  }
}
if (manifest.manifest_version !== 3) {
  failed += 1;
  console.log('✘ manifest_version 은 3 이어야 합니다');
}
for (const name of ['background.js', 'popup.html', 'options.html', 'offscreen.html', 'offscreen.js', 'icons/icon128.png', 'content/recorder.js']) {
  try {
    statSync(join(root, name));
  } catch {
    failed += 1;
    console.log('✘ 필수 파일 없음:', name);
  }
}

// v2: 북마크·오프스크린 권한과 브리지 스크립트
for (const permission of ['bookmarks', 'offscreen']) {
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes(permission)) {
    failed += 1;
    console.log('✘ manifest 권한 누락:', permission);
  }
}
if (String(manifest.version) !== JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version) {
  failed += 1;
  console.log('✘ manifest.json 과 package.json 의 version 이 다릅니다');
}

// HTML 이 참조하는 스크립트/스타일이 실제로 있는지
for (const html of files.filter((f) => f.endsWith('.html'))) {
  const body = readFileSync(html, 'utf8');
  for (const match of body.matchAll(/(?:src|href)="([^"#:]+)"/g)) {
    const ref = match[1];
    if (ref.startsWith('http')) continue;
    try {
      statSync(join(root, ref));
    } catch {
      failed += 1;
      console.log('✘', relative(root, html), '가 참조하는 파일 없음:', ref);
    }
  }
}

if (failed) {
  console.log(`\n${failed}개 문제 발견`);
  process.exit(1);
}
console.log(`\n모두 통과 (JS ${jsFiles.length}개, JSON ${jsonFiles.length}개)`);
