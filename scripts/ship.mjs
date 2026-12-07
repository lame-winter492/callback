// `npm run ship`: test, build both .exe files and put them in dist/ and dist-test/ under fixed names,
// even while an older copy is running (a running .exe can be renamed, just not overwritten).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A short path: electron-builder's installer step breaks on very long Windows paths.
const work = path.join(tmpdir(), 'cb-build');
const run = (cmd, args, cwd) =>
  execFileSync(process.platform === 'win32' && cmd === 'npm' ? 'npm.cmd' : cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

if (!process.argv.includes('--skip-tests')) run('npm', ['test'], root);

mkdirSync(work, { recursive: true });
for (const dir of ['desktop', 'lib', 'public', 'test', 'build']) {
  const from = path.join(root, dir);
  if (!existsSync(from)) continue;
  rmSync(path.join(work, dir), { recursive: true, force: true });
  cpSync(from, path.join(work, dir), { recursive: true });
}
for (const file of ['server.js', 'package.json', 'package-lock.json', 'electron-builder.test.json']) {
  copyFileSync(path.join(root, file), path.join(work, file));
}
// Reinstall whenever the dependencies changed since the last build.
const stamp = path.join(work, '.deps-hash');
const hash = createHash('sha256').update(readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
if (!existsSync(path.join(work, 'node_modules')) || !existsSync(stamp) || readFileSync(stamp, 'utf8') !== hash) {
  run('npm', ['ci'], work);
  writeFileSync(stamp, hash);
}

rmSync(path.join(work, 'dist'), { recursive: true, force: true });
rmSync(path.join(work, 'dist-test'), { recursive: true, force: true });
run('npm', ['run', 'dist'], work);
run('npm', ['run', 'dist:test'], work);

// Standing instruction from the user: if Callback is open, force close it so the new build takes its place.
if (process.platform === 'win32') {
  for (const image of ['Callback.exe', 'Callback Test.exe']) {
    spawnSync('taskkill', ['/F', '/IM', image], { stdio: 'ignore' });
  }
}

function install(from, to) {
  mkdirSync(path.dirname(to), { recursive: true });
  try {
    copyFileSync(from, to);
    rmSync(to.replace(/\.exe$/, '.new.exe'), { force: true });
  } catch {
    try {
      // In use by a running copy: move it aside so the new one takes its place.
      renameSync(to, `${to}.old-${Date.now()}`);
      copyFileSync(from, to);
    } catch {
      // Windows will not even rename it: leave the new build next to it, to swap in once it is closed.
      const waiting = to.replace(/\.exe$/, '.new.exe');
      copyFileSync(from, waiting);
      console.log(`LOCKED ${to}: close it, then rename ${path.basename(waiting)} over it`);
      return;
    }
  }
  console.log(`updated ${to}`);
}
install(path.join(work, 'dist', 'Callback.exe'), path.join(root, 'dist', 'Callback.exe'));
install(path.join(work, 'dist', 'Callback-Setup.exe'), path.join(root, 'dist', 'Callback-Setup.exe'));
install(path.join(work, 'dist-test', 'Callback-Test.exe'), path.join(root, 'dist-test', 'Callback-Test.exe'));

// Tidy up the moved-aside copies once their programs have been closed.
for (const dir of [path.join(root, 'dist'), path.join(root, 'dist-test')]) {
  for (const name of readdirSync(dir).filter((n) => n.includes('.old-'))) {
    try {
      unlinkSync(path.join(dir, name));
    } catch {
      /* still running; removed on a later ship */
    }
  }
}
