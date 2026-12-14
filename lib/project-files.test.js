import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectFiles } from './project-files.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underleaf-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function add(file) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  const index = opts => projectFiles(root, {
    hidden: file => file.split('/').some(s => s.startsWith('.')),
    include: () => true, ...opts,
  });
  return { root, add, index };
}

test('small projects keep unrestricted watching and pick up new files', async (t) => {
  const { add, index } = fixture(t);
  add('main.tex');
  add('.underleaf/compiled.pdf');
  assert.deepEqual(await index(), { files: ['main.tex'], watched: null });
  add('sections/results.tex');
  assert.deepEqual(await index(), { files: ['main.tex', 'sections/results.tex'], watched: null });
});

test('large trees retain the selected main and shallow paper files with a bounded watch list', async (t) => {
  const { add, index } = fixture(t);
  for (let n = 0; n < 25; n++) add('dataset/batch' + n + '/image.png');
  add('README.md');
  add('main.tex');
  add('figures/plot.pdf');
  const main = 'submission/journal/article.tex';
  add(main);
  const { files, watched } = await index({ maxFiles: 3, maxDirs: 2, main });
  assert.deepEqual(files, ['main.tex', 'README.md', main]);
  assert.deepEqual(watched, new Set([...files, 'submission', 'submission/journal']));
});

test('a single flat folder cannot overflow the index or pull in hidden paths', async (t) => {
  const { add, index } = fixture(t);
  for (let n = 0; n < 30; n++) add('data/' + n + '.png');
  add('README.md');
  add('.private/main.tex');
  const { files, watched } = await index({ maxFiles: 5, main: '.private/main.tex' });
  assert.equal(files.length, 5);
  assert.ok(files.includes('README.md'));
  assert.ok(!files.includes('.private/main.tex'));
  assert.ok(watched.has('data'));
});
