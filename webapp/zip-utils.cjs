// Zip helpers shared by server.cjs (validation) and worker.cjs (processing).
const path = require('path');

const IMAGE_EXT = /\.(jpe?g|png|bmp|gif)$/i;

// Keep only image files; skip folders, macOS metadata and dotfiles.
function imageEntries(zip) {
  return zip.getEntries().filter((e) => {
    if (e.isDirectory) return false;
    const name = e.entryName.replace(/\\/g, '/');
    if (name.startsWith('__MACOSX/')) return false;
    if (path.posix.basename(name).startsWith('.')) return false;
    return IMAGE_EXT.test(name);
  });
}

// Output path inside the result zip: keep sub-folders, drop anything unsafe,
// make names unique.
function outputEntryName(entryName, used) {
  const parts = entryName
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..');
  const file = parts.pop();
  const base = `${path.posix.parse(file).name}_4x`;
  let name = [...parts, `${base}.png`].join('/');
  for (let n = 2; used.has(name); n++) name = [...parts, `${base}_${n}.png`].join('/');
  used.add(name);
  return name;
}

module.exports = { imageEntries, outputEntryName };
