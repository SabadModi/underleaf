import fs from 'node:fs/promises';
import path from 'node:path';

// A paper may live beside much larger experiments. Scan breadth-first and
// bound the work even when one dataset directory alone has millions of files.
export async function projectFiles(root, {
  hidden, include, main, maxFiles = 3000, maxDirs = 128,
}) {
  const dirs = [''];
  const candidates = new Set();
  let remaining = maxFiles * 4;
  let capped = false;
  for (const dir of dirs) {
    const depth = dir ? dir.split('/').length : 0;
    let count = 0;
    try {
      const entries = await fs.opendir(path.join(root, dir));
      for await (const entry of entries) {
        if (!remaining || ++count > maxFiles * 2) { capped = true; break; }
        remaining--;
        const file = dir ? dir + '/' + entry.name : entry.name;
        if (hidden(file)) continue;
        if (entry.isDirectory() && depth < 8) {
          if (dirs.length < maxDirs) dirs.push(file);
          else capped = true;
        } else if (entry.isFile()) candidates.add(file);
      }
    } catch { /* an unreadable directory or a concurrent rename */ }
    if (!remaining) { capped = true; break; }
  }

  // A selected main can lie beyond either scan budget. Never introduce a
  // symlink or an untrusted path from state.json through this shortcut.
  if (capped) {
    for (const name of [main, 'main.tex', 'main.md', 'index.md', 'README.md']) {
      if (typeof name !== 'string' || !name || hidden(name) || candidates.has(name)) continue;
      const abs = path.resolve(root, name);
      if (path.relative(root, abs).split(path.sep).join('/') !== name) continue;
      try {
        if ((await fs.realpath(abs)) === abs && (await fs.stat(abs)).isFile()) candidates.add(name);
      } catch {}
    }
  }

  const priority = file => file === main ? -2 : file === 'main.tex' ? -1 :
    (/\.(tex|ltx|md|markdown|bib|sty|cls|bst)$/i.test(file) ? 0 : 100) + file.split('/').length;
  const files = [];
  for (const file of [...candidates].sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))) {
    if (files.length >= maxFiles) { capped = true; break; }
    if (include(file)) files.push(file);
  }
  files.sort((a, b) => a.localeCompare(b));

  // Ordinary projects remain open to newly added files and directories.
  // At the cap Chokidar must skip everything outside the selected index.
  const watched = capped ? new Set(files) : null;
  if (watched) {
    for (const file of files) {
      for (let p = path.posix.dirname(file); p !== '.'; p = path.posix.dirname(p)) watched.add(p);
    }
  }
  return { files, watched };
}
