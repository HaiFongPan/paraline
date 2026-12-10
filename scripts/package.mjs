import { readdirSync, readFileSync, mkdirSync, copyFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const source = join(root, 'extension');
const output = join(root, 'paraline');
const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));

function listFiles(dir, prefix = '') {
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...listFiles(join(dir, entry.name), rel));
    else if (entry.isFile()) result.push(rel);
  }
  return result;
}

const files = listFiles(source);
const required = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.options_ui?.page,
  manifest.default_locale ? `_locales/${manifest.default_locale}/messages.json` : null,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...(manifest.web_accessible_resources || []).flatMap(group => group.resources)
].filter(Boolean);

for (const name of required) {
  if (!existsSync(join(source, name))) throw new Error(`扩展文件缺失：${name}`);
}

rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
for (const name of files) {
  const dest = join(output, name);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(source, name), dest);
}

const temp = mkdtempSync(join(tmpdir(), 'paraline-'));
try {
  const archive = join(temp, 'paraline.zip');
  execFileSync('zip', ['-q', archive, ...files], { cwd: source });
  copyFileSync(archive, join(root, 'paraline.zip'));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log(`已生成 Paraline ${manifest.version}：paraline/ 和 paraline.zip（manifest.json 位于顶层，可直接上传 Chrome Web Store）。`);
