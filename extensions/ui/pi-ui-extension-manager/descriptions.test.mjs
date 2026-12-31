import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packageDescription, resourceDescription } from './descriptions.ts';

function fixture(t) {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-manager-descriptions-'));
  const extensions = path.join(agent, 'extensions');
  fs.mkdirSync(extensions);
  t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
  const resource = (file, metadata = {}) => ({ path: file, metadata: { origin: 'top-level', source: 'auto', scope: 'user', ...metadata } });
  return { agent, extensions, resource };
}

test('new loose extension reads its leading documentation without executing code or borrowing shared README', (t) => {
  const f = fixture(t); const file = path.join(f.extensions, 'device.ts');
  fs.writeFileSync(path.join(f.extensions, 'README.md'), '# 全部扩展\n\n整个扩展集合的说明。');
  fs.writeFileSync(file, '/**\n * 查询设备状态并显示温度。\n */\nthrow new Error("must never execute");');
  assert.equal(resourceDescription(f.resource(file), f.agent), '查询设备状态并显示温度。');
  fs.writeFileSync(file, 'export default () => {}');
  assert.equal(resourceDescription(f.resource(file), f.agent), '暂无功能说明。');
});

test('directory extension reads its manifest or README, skipping headings badges and command blocks', (t) => {
  const f = fixture(t); const root = path.join(f.extensions, 'device'); fs.mkdirSync(root);
  const file = path.join(root, 'index.ts'); fs.writeFileSync(file, 'throw new Error("must never execute");');
  fs.writeFileSync(path.join(root, 'README.md'), '# Device\n\n[![badge](badge.svg)](link)\n\n```sh\npi install example\n```\n\n查看 **设备状态**，支持 [温度](https://example.test) 和电压。\n\n## 安装');
  assert.equal(resourceDescription(f.resource(file), f.agent), '查看 设备状态，支持 温度 和电压。');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ description: '显示设备温度与电压。' }));
  assert.equal(resourceDescription(f.resource(file), f.agent), '显示设备温度与电压。');
  assert.equal(packageDescription({ installedPath: root }), '显示设备温度与电压。');
});

test('known OpenPI description is specific to repository and entry; other packages retain their own docs', (t) => {
  const f = fixture(t); const root = path.join(f.agent, 'package');
  const file = path.join(root, 'extensions/bash-timeout/index.ts'); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '/** 另一个包自己的功能。 */\nthrow new Error("must never execute");');
  const metadata = { origin: 'package', source: 'git:github.com/openpi-dev/openpi@v1', packageRoot: root };
  assert.match(resourceDescription(f.resource(file, metadata), f.agent), /120 秒/);
  assert.equal(resourceDescription(f.resource(file, { ...metadata, source: 'git:github.com/other/tools' }), f.agent), '另一个包自己的功能。');
});

test('all rhine-pi-extensions entries in package.json have non-empty descriptions', (t) => {
  const f = fixture(t);
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const metadata = { origin: 'package', source: 'git:github.com/rhine9473/rhine-pi-extensions', packageRoot: repoRoot };
  for (const entry of pkg.pi.extensions) {
    const abs = path.resolve(repoRoot, entry);
    const resolved = fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? path.join(abs, 'index.ts') : abs;
    const desc = resourceDescription(f.resource(resolved, metadata), f.agent);
    assert.notEqual(desc, '暂无功能说明。', `missing Chinese description for ${entry}`);
    assert.ok(desc.length > 0 && desc.length <= 80, `unexpected description length for ${entry}: ${desc}`);
  }
});

test('known third-party, embedded, and local host extensions resolve to Chinese descriptions', (t) => {
  const f = fixture(t);
  for (const name of ['magpie.ts', 'orca-agent-status.ts', 'orca-prefill.ts', 'orca-titlebar-spinner.ts']) {
    const file = path.join(f.extensions, name);
    fs.writeFileSync(file, '// managed\nexport default () => {}');
    assert.match(resourceDescription(f.resource(file), f.agent), /[\u4e00-\u9fff]/);
  }
  const syncRoot = path.join(f.agent, 'npm/pi-sync');
  const syncEntry = path.join(syncRoot, 'dist/index.ts');
  fs.mkdirSync(path.dirname(syncEntry), { recursive: true });
  fs.writeFileSync(syncEntry, 'export default () => {}');
  fs.writeFileSync(path.join(syncRoot, 'package.json'), JSON.stringify({ description: 'English sync description' }));
  assert.match(packageDescription({ source: 'npm:@narumitw/pi-sync', installedPath: syncRoot }), /\/sync/);
  assert.match(
    resourceDescription(f.resource(syncEntry, { origin: 'package', source: 'npm:@narumitw/pi-sync@0.73.3', packageRoot: syncRoot }), f.agent),
    /\/sync/,
  );

  const embeddedRoot = path.join(f.agent, 'git/rhine-pi-embedded');
  for (const rel of ['extensions/pi-tool-c-guard/index.ts', 'extensions/pi-tool-lceda-audit/index.ts']) {
    const file = path.join(embeddedRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '/** English JSDoc */\nexport default () => {}');
    const desc = resourceDescription(
      f.resource(file, { origin: 'package', source: 'git:github.com/rhine9473/rhine-pi-embedded', packageRoot: embeddedRoot }),
      f.agent,
    );
    assert.match(desc, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(desc, /English JSDoc/);
  }
});

test('missing or malformed docs fall back honestly; license headers are not function descriptions', (t) => {
  const f = fixture(t); const root = path.join(f.extensions, 'unknown'); fs.mkdirSync(root);
  const file = path.join(root, 'index.ts');
  fs.writeFileSync(file, '/** Copyright example. @license MIT */\nexport default () => {}');
  fs.writeFileSync(path.join(root, 'package.json'), '{broken');
  assert.equal(resourceDescription(f.resource(file), f.agent), '暂无功能说明。');
  assert.equal(packageDescription({ installedPath: root }), '');
  assert.equal(packageDescription({}), '');
});
