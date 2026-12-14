// Remote builds must never fall back to an unrestricted local compiler. Keep
// the subprocess interface so existing timeouts, stdin and diagnostics work.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./isolate.py', import.meta.url));

// The host also writes Markdown inputs and reads build results. Check those
// files before opening them outside the restricted compiler process.
export function checkBuild(root, buildDir) {
  const parent = path.join(root, '.underleaf');
  if (fs.realpathSync.native(root) !== root || buildDir !== path.join(parent, 'remote')) {
    throw new Error('Remote builds require a dedicated .underleaf/remote directory inside the project.');
  }
  function check(file, directory = false) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Unsafe remote build path "${path.relative(root, file)}". Expected ${directory ? 'a real directory' : 'a regular file without links'}.`);
    }
    return true;
  }
  if (!check(parent, true)) return;
  for (const name of ['state.json', '.gitignore']) check(path.join(parent, name));
  if (!check(buildDir, true)) return;
  for (const name of fs.readdirSync(buildDir)) check(path.join(buildDir, name));
}

export function isolatedSpawn(root, buildDir, sharedFiles) {
  return (program, args, { cwd }) => {
    if (args[0] === '-X' && args[1] === 'compile') {
      args = [...args.slice(0, -1), '--untrusted', '--only-cached', '--', args.at(-1)];
    } else {
      args = ['--sandbox', ...args]; // pandoc
    }
    const child = spawn('/usr/bin/python3', ['-I', '-S', helper, root, buildDir, program, ...args], {
      cwd, env: { HOME: homedir(), LANG: 'C.UTF-8', TMPDIR: buildDir },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    // A separate pipe avoids command line length limits on large projects.
    // An early exit (e.g. Python unavailable) is reported via child.error/close.
    child.stdio[3].on('error', () => {});
    child.stdio[3].end(JSON.stringify(sharedFiles()));
    return child;
  };
}
