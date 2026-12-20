'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { invalid } = require('./safety');

const EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm'];

function localItem(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return null;
  const ext = path.extname(file);
  if (!EXTENSIONS.includes(ext.slice(1).toLowerCase())) return null;
  return {
    source: 'local', file, id: crypto.createHash('sha256').update(file).digest('hex'),
    title: path.basename(file, ext), credit: path.basename(path.dirname(file))
  };
}

function localFile(item) {
  try {
    if (!item?.id || localItem(item.file)?.id !== item.id) return null;
    const stat = fs.lstatSync(item.file);
    return stat.isFile() && stat.size > 0 ? item.file : null;
  } catch { return null; }
}

// Só o processo principal fornece caminhos escolhidos no diálogo nativo.
// A pasta é importada uma vez, sem seguir links, mover ou apagar originais.
async function collectVideos(paths) {
  const found = new Map();
  const pending = [...paths];
  const errors = [];
  while (pending.length) {
    const file = pending.pop();
    try {
      const stat = await fs.promises.lstat(file);
      if (stat.isDirectory()) {
        const entries = await fs.promises.readdir(file, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
          const target = path.join(file, entry.name);
          if ((entry.isDirectory() && !/\.(app|bundle|photoslibrary)$/i.test(entry.name)) || localItem(target)) {
            pending.push(target);
          }
        }
      } else {
        const item = localItem(file);
        if (item && stat.isFile() && stat.size) found.set(item.id, item);
        else throw invalid('arquivo vazio ou formato não aceito');
      }
    } catch (error) {
      errors.push(`${path.basename(file)}: ${error.message}`);
    }
  }
  const items = [...found.values()].sort((a, b) => a.title.localeCompare(b.title, 'pt-BR', { numeric: true }));
  return { items, errors };
}

module.exports = { EXTENSIONS, localItem, localFile, collectVideos };
