// Where downloads of the agent browser land, and how the files are created. Nothing here trusts the folder: every part
// of the path below the project is checked with lstat (a symlink anywhere on the way is refused), and the file is
// created with O_EXCL | O_NOFOLLOW so an existing file or link is never written through.
// Limit: Chromium opens the file again to write it. Between our check and that write a process of the same user could
// still swap a link in; the checks make that need local access to the project, they do not remove it.
const fs = require('fs');
const path = require('path');

// A file name that stays inside `dir` and does not overwrite an earlier download: name, name (1).ext, name (2).ext…
function downloadPath(dir, suggested, exists = fs.existsSync) {
  const { base, ext, stem } = parts(suggested);
  let p = path.join(dir, base);
  for (let i = 1; exists(p); i++) p = path.join(dir, `${stem} (${i})${ext}`);
  return p;
}

function parts(suggested) {
  const base = path.basename(String(suggested || '').replace(/\\/g, '/')).replace(/^\.+/, '').replace(/[\0-\x1f]/g, '') || 'download';
  const ext = path.extname(base);
  return { base, ext, stem: base.slice(0, base.length - ext.length) };
}

// <project>/.codeome/browser/downloads, created if missing; throws if any part is not a real folder.
function safeDownloadDir(project) {
  if (typeof project !== 'string' || !path.isAbsolute(project)) throw new Error('Bad project.');
  let dir = project;
  for (const p of ['.codeome', 'browser', 'downloads']) {
    dir = path.join(dir, p);
    let st;
    try { st = fs.lstatSync(dir); } catch { fs.mkdirSync(dir); st = fs.lstatSync(dir); }
    if (!st.isDirectory()) throw new Error('Not a real folder: ' + path.relative(project, dir));
  }
  return dir;
}

// Creates the (empty) file for a download and returns its path. Never reuses an existing name or follows a link.
function reserveDownload(dir, suggested) {
  const { base, ext, stem } = parts(suggested);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  for (let i = 0; i < 1000; i++) {
    const p = path.join(dir, i === 0 ? base : `${stem} (${i})${ext}`);
    try { fs.closeSync(fs.openSync(p, flags, 0o644)); return p; } catch (e) { if (e.code !== 'EEXIST' && e.code !== 'ELOOP') throw e; }
  }
  throw new Error('Too many files with that name.');
}

module.exports = { downloadPath, safeDownloadDir, reserveDownload };
