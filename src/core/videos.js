'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { safeGet } = require('./http');
const { invalid, MAX_METADATA_BYTES } = require('./safety');
const { MAX_VIDEO_BYTES } = require('./store');
const { day } = require('./service');

const VIDEO_SOURCES = ['nasa', 'wikimedia'];
const isVideo = (source) => VIDEO_SOURCES.includes(source);

// Os vídeos de divulgação da busca geral costumam ter cartelas, entrevistas
// e créditos. Selecionamos versões horizontais do acervo científico e Hubble.
const NASA_ROOT = 'https://assets.science.nasa.gov/content/dam/science/';
const NASA = [
  ['Aurora austral vista da Estação Espacial', 49.56, 'NASA / ISS',
    'cds/svs/a030000/a031200/a031281/ISS067_20220817_aurora_1080p25.mp4'],
  ['Júpiter em rotação', 24.02, 'Hubble · G. Bacon (STScI) e equipe',
    'missions/hubble/solar-system/jupiter/STScI-01EVSPS2BQY1XRFBWKCKSDA0JE.mp4'],
  ['Buraco negro · Disco de acreção', 5.51, 'NASA Goddard / Jeremy Schnittman',
    'cds/svs/a010000/a013300/a013326/BH_AccretionDisk_Sim_Stationary_1080.mp4'],
  ['Sobrevoo da Lua · Apollo 11', 47, 'NASA Goddard / SVS',
    'cds/svs/a000000/a004100/a004185/apollo11_flyover_1080p30.mp4'],
  ['Buraco negro · Órbita de 360°', 15.22, 'NASA Goddard / Jeremy Schnittman',
    'cds/svs/a010000/a013300/a013326/BH_AccretionDisk_Sim_360_Center_16x9_1080.mp4']
].map(([title, duration, credit, file]) => clip('nasa', NASA_ROOT + file, title, duration, credit));

const FEATURED = new Map([
  ['File:Sunset timelapse on the beach in Libreville, Gabon.webm', 'Pôr do sol na praia de Libreville, Gabão'],
  ['File:Timelapse Joshua Tree Clouds and Sunset Near West Entrance.webm', 'Nuvens e pôr do sol em Joshua Tree'],
  ['File:Sunset Near Hidden Valley timelapse (40734114682).webm', 'Entardecer em Hidden Valley']
]);
const TOPICS = ['clouds timelapse', 'waterfall', 'ocean waves', 'mountains timelapse', 'sunset timelapse', 'aurora', 'forest stream'];

function clip(source, url, title, duration, credit) {
  const id = crypto.createHash('sha256').update(url).digest('hex');
  return { id, source, url, title, duration, credit };
}

function checkedURL(address, origin, prefix) {
  const url = new URL(address);
  if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith(prefix)) {
    throw invalid('Endereço de vídeo não autorizado.');
  }
  return url;
}

function videoURL(source, address) {
  if (source === 'wikimedia') {
    const url = checkedURL(address, 'https://upload.wikimedia.org', '/wikipedia/commons/');
    if (/\.webm$/i.test(url.pathname)) return url;
  } else if (source === 'nasa' && NASA.some((item) => item.url === String(address))) {
    return new URL(address);
  }
  throw invalid('Endereço de vídeo não autorizado.');
}

function parseCommons(data) {
  const pages = data?.query?.pages;
  if (!Array.isArray(pages)) throw invalid('Resposta inválida do Wikimedia Commons.');
  const items = [];
  for (const page of pages) {
    const v = page?.videoinfo?.[0];
    const license = v?.extmetadata?.LicenseShortName?.value;
    if (!['CC0', 'Public domain'].includes(license) || typeof page.title !== 'string'
      || !(v.width >= 1920 && v.height >= 1080 && v.width <= 3840 && v.height <= 2160 && v.width > v.height)
      || !(v.duration >= 5 && v.duration <= 60 && v.size > 0 && v.size <= MAX_VIDEO_BYTES)) continue;
    let url;
    try { url = videoURL('wikimedia', v.url); } catch { continue; }
    url.search = '';
    url.hash = '';
    const title = FEATURED.get(page.title) || page.title.replace(/^File:|\.webm$/gi, '');
    items.push(clip('wikimedia', url.href, title, v.duration, license === 'CC0' ? 'CC0' : 'Domínio público'));
  }
  return items;
}

function validHeader(data, source) {
  return data.length >= 12 && (source === 'nasa'
    ? data.toString('ascii', 4, 8) === 'ftyp'
    : data.readUInt32BE(0) === 0x1a45dfa3);
}

class VideoLibrary {
  constructor({ prefs, store, fetchImpl, version }) {
    this.prefs = prefs;
    this.store = store;
    this.network = { fetchImpl, userAgent: `iWallPeek/${version} (https://github.com/fredwilliamtjr/iWallPeek)` };
    this.files = new Map();
    for (const entry of [].concat(prefs.get('videos.files', []))) {
      const file = this.store.validFile(entry?.name, true);
      if (file && typeof entry.id === 'string') this.files.set(entry.id, file);
    }
    this.commons = [];
    for (const item of [].concat(prefs.get('videos.commons', []))) {
      try {
        const url = videoURL('wikimedia', item.url);
        this.commons.push(clip('wikimedia', url.href, item.title, item.duration, item.credit));
      } catch { /* metadado local inválido */ }
    }
  }

  list(source) {
    return source === 'nasa' ? NASA : this.commons;
  }

  async query(params) {
    const endpoint = new URL('https://commons.wikimedia.org/w/api.php');
    endpoint.search = new URLSearchParams({
      action: 'query', format: 'json', formatversion: 2, prop: 'videoinfo',
      viprop: 'url|size|extmetadata', ...params
    });
    const data = await safeGet(endpoint, MAX_METADATA_BYTES, {
      ...this.network, validate: (url) => checkedURL(url, endpoint.origin, endpoint.pathname)
    });
    const response = JSON.parse(data.toString('utf8'));
    if (response.error?.code === 'cirrussearch-too-busy-error') {
      throw invalid('Busca do Wikimedia ocupada. Tente novamente mais tarde.');
    }
    return parseCommons(response);
  }

  async catalog(source, force = false) {
    if (source === 'nasa') return NASA;
    if (!force && this.commons.length && this.prefs.string('videos.checked') === day()) return this.commons;
    const topic = TOPICS[new Date().getDay()];
    const results = await Promise.allSettled([
      this.query({ titles: [...FEATURED.keys()].join('|') }),
      this.query({ generator: 'search', gsrnamespace: 6, gsrlimit: 24, gsrsearch: `filetype:video filewidth:>1919 ${topic} haswbstatement:P275=Q6938433` })
    ]);
    const incoming = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
    for (const result of results) {
      if (result.status === 'rejected') console.warn('Wikimedia:', result.reason.message);
    }
    if (!incoming.length) throw invalid('O Wikimedia não retornou vídeos compatíveis.');
    const unique = new Map(incoming.map((item) => [item.id, item]));
    for (const item of this.commons) {
      if (!unique.has(item.id) && this.file(item)) unique.set(item.id, item);
    }
    this.commons = [...unique.values()];
    this.prefs.set('videos.commons', this.commons);
    this.prefs.set('videos.checked', day());
    return this.commons;
  }

  file(item) {
    const saved = this.files.get(item?.id);
    if (!saved) return null;
    const file = this.store.validFile(path.basename(saved), true);
    if (!file || !file.endsWith(item.source === 'nasa' ? '.mp4' : '.webm')) return null;
    return file;
  }

  preview(item) {
    const file = this.file(item);
    return file ? pathToFileURL(file).href : null;
  }

  async cache(item) {
    const existing = this.file(item);
    if (existing) return existing;
    const validate = (address) => videoURL(item.source, address);
    const data = await safeGet(item.url, MAX_VIDEO_BYTES, { ...this.network, validate });
    if (!validHeader(data, item.source)) throw invalid('Arquivo de vídeo inválido.');
    this.store.checkDirectory();
    const name = crypto.randomUUID() + (item.source === 'nasa' ? '.mp4' : '.webm');
    const file = path.join(this.store.root, name);
    const handle = await fs.promises.open(file, 'wx', 0o600);
    try {
      await handle.writeFile(data);
    } catch (error) {
      await fs.promises.unlink(file).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
    this.files.set(item.id, file);
    for (const [id, saved] of this.files) {
      if (!this.store.validFile(path.basename(saved), true)) this.files.delete(id);
    }
    this.prefs.set('videos.files', [...this.files].map(([id, saved]) => ({ id, name: path.basename(saved) })));
    return file;
  }
}

module.exports = { VideoLibrary, VIDEO_SOURCES, isVideo, parseCommons, videoURL };
