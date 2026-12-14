import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkBuild, isolatedSpawn } from './isolate.js';

const python = '/usr/bin/python3';
const helper = fileURLToPath(new URL('./isolate.py', import.meta.url));
const skip = process.platform !== 'linux' || !fs.existsSync(python);

function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'underleaf-isolate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, '.underleaf', 'remote');
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(path.join(root, 'paper.tex'), 'paper');
  fs.writeFileSync(path.join(root, 'private.txt'), 'private');
  return { root, build };
}

function result(child) {
  return new Promise((resolve, reject) => {
    let error = '';
    child.stderr.on('data', d => { error += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, error }));
  });
}

test('remote build accepts a new project and normal outputs but rejects linked files and directories', { skip }, t => {
  const { root, build } = project(t);
  const paper = path.join(root, 'paper.tex');
  const output = path.join(build, 'paper.pdf');
  const parent = path.dirname(build);
  fs.rmdirSync(build);
  fs.rmdirSync(parent);
  checkBuild(root, build);
  fs.symlinkSync(root, parent);
  assert.throws(() => checkBuild(root, build), /Unsafe remote build path/);
  fs.unlinkSync(parent);
  fs.mkdirSync(parent);
  checkBuild(root, build);
  fs.symlinkSync(root, build);
  assert.throws(() => checkBuild(root, build), /Unsafe remote build path/);
  fs.unlinkSync(build);
  fs.mkdirSync(build);
  fs.writeFileSync(output, 'ok');
  checkBuild(root, build);
  fs.unlinkSync(output);
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    link(paper, output);
    assert.throws(() => checkBuild(root, build), /Unsafe remote build path/);
    fs.unlinkSync(output);
  }
  fs.mkdirSync(output);
  assert.throws(() => checkBuild(root, build), /Unsafe remote build path/);
});

test('shared compiler can only read the manifest and write build outputs', { skip }, async t => {
  const { root, build } = project(t);
  // Use a test program in place of a compiler so no TeX downloads are needed.
  const probe = `
import os, socket
assert open('paper.tex').read() == 'paper'
open('.underleaf/remote/paper.pdf', 'w').write('ok')
for operation in [lambda: open('private.txt'), lambda: open('paper.tex', 'w'),
                  lambda: open('other.tex', 'w'), socket.socket,
                  lambda: os.execv('/bin/true', ['true'])]:
    try:
        operation()
    except OSError:
        continue
    raise AssertionError('unexpected permission')
raise SystemExit(42)
`;
  const child = spawn(python, ['-I', '-S', helper, root, build, python, '-I', '-S', '-c', probe],
    { cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
  child.stdio[3].end('["paper.tex"]');
  const { code, error } = await result(child);
  if (/isolation failed: .*?(Landlock|libseccomp|not implemented|not supported)/i.test(error)) {
    return t.skip('remote sandbox unavailable on this kernel');
  }
  assert.equal(code, 42, error);
  assert.equal(fs.readFileSync(path.join(build, 'paper.pdf'), 'utf8'), 'ok');
});

test('stale shared paths fail closed before the compiler starts', { skip }, async t => {
  const { root, build } = project(t);
  fs.symlinkSync('private.txt', path.join(root, 'link.tex'));
  const spawnCompiler = isolatedSpawn(root, build, () => ['link.tex']);
  const { code, error } = await result(spawnCompiler('/bin/true', [], { cwd: root }));
  assert.notEqual(code, 0);
  assert.match(error, /remote build isolation failed/);
});
