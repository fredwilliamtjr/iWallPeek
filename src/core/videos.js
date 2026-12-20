'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { safeGet } = require('./http');
const { invalid } = require('./safety');
const { MAX_VIDEO_BYTES } = require('./store');
const { day } = require('./service');

const { searchNASA, searchCommons, commonsQuery, criteria, matches, checkedURL, nasaAsset, posterURL, PAGE_SIZE } = require('./search');
const { localItem, localFile, collectVideos } = require('./local-videos');

const VIDEO_SOURCES = ['nasa', 'wikimedia', 'local'];
const isVideo = (source) => VIDEO_SOURCES.includes(source);

// Os vídeos de divulgação da busca geral costumam ter cartelas, entrevistas
// e créditos. Selecionamos versões horizontais do acervo científico e Hubble.
const NASA_ROOT = 'https://assets.science.nasa.gov/content/dam/science/';
const POSTERS = [
  'ISS067_20220817_192407_aurora_print.jpg',
  'STScI-01EY1N78MVBZVG1AN80JMB2EK3.jpg',
  'Black_Hole_Accretion_Disk_Sim_4k_ProRes-00386_print.jpg',
  'G2014-064_print.jpg',
  'BH_AccretionDisk_360_4k-00250_print.jpg'
];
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
].map(([title, duration, credit, file], i) => ({
  ...clip('nasa', NASA_ROOT + file, title, duration, credit),
  width: 1920, height: 1080, poster: new URL(POSTERS[i], NASA_ROOT + file).href
}));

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

function videoURL(source, address) {
  if (source === 'wikimedia') {
    const url = checkedURL(address, 'https://upload.wikimedia.org', '/wikipedia/commons/');
    if (/\.webm$/i.test(url.pathname)) return url;
  } else if (source === 'nasa') {
    if (NASA.some((item) => item.url === String(address))) return new URL(address);
    const url = nasaAsset(address);
    if (/\.mp4$/i.test(url.pathname)) return url;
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
    items.push({ ...clip('wikimedia', url.href, title, v.duration, license === 'CC0' ? 'CC0' : 'Domínio público'),
      width: v.width, height: v.height, poster: v.thumburl });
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
    this.searchPages = new Map();
    for (const entry of [].concat(prefs.get('videos.files', []))) {
      const file = this.store.validFile(entry?.name, true);
      if (file && typeof entry.id === 'string') this.files.set(entry.id, file);
    }
    this.local = [].concat(prefs.get('videos.local', [])).map(localItem).filter(Boolean);
    this.commons = this.restore(prefs.get('videos.commons', []));
    this.favorites = this.restore(prefs.get('videos.favorites', []));
    this.last = this.restore(prefs.get('videos.applied', []));
  }

  restore(records) {
    const valid = [];
    for (const item of [].concat(records)) {
      if (item?.source === 'local') {
        const local = this.local.find((entry) => entry.id === item.id);
        if (local) valid.push(local);
      } else {
        try {
          const url = videoURL(item.source, item.url);
          if (typeof item.title !== 'string') continue;
          valid.push({ ...item, ...clip(item.source, url.href, item.title, item.duration, item.credit) });
        } catch { /* descarta apenas o registro inválido */ }
      }
    }
    return valid;
  }

  list(source) {
    if (source === 'favorites') return this.favorites;
    if (source === 'local') return this.local;
    return source === 'nasa' ? NASA : this.commons;
  }

  remember(item) {
    this.last = [item, ...this.last.filter((other) => other.source !== item.source)];
    this.prefs.set('videos.applied', this.last);
  }

  previous(source) {
    const id = this.prefs.string(`videos.last.${source}`);
    return [...this.list(source), ...this.last].find((item) => item.id === id && item.source === source);
  }

  favorite(item) {
    if (this.favorites.some((other) => other.id === item.id)) {
      this.favorites = this.favorites.filter((other) => other.id !== item.id);
    } else {
      this.favorites.unshift(item);
    }
    this.prefs.set('videos.favorites', this.favorites);
  }

  async add(paths) {
    const { items, errors } = await collectVideos(paths);
    const known = new Set(this.local.map((item) => item.id));
    const added = items.filter((item) => !known.has(item.id));
    this.local = [...added, ...this.local];
    this.prefs.set('videos.local', this.local.map((item) => item.file));
    return { added: added.length, errors };
  }

  remove(item) {
    if (item.source !== 'local') return;
    this.local = this.local.filter((v) => v.id !== item.id);
    this.last = this.last.filter((v) => v.id !== item.id);
    if (this.favorites.some((v) => v.id === item.id)) this.favorite(item);
    this.prefs.set('videos.applied', this.last);
    this.prefs.set('videos.local', this.local.map((v) => v.file));
  }

  async browse(source, input) {
    const filter = criteria(input);
    if (!['wikimedia', 'nasa'].includes(source) || input.featured) {
      const all = await this.catalog(source, input.force === true);
      const items = all.filter((item) => item.source === 'local' || matches(item, filter));
      const page = Math.min(filter.page, Math.max(1, Math.ceil(items.length / PAGE_SIZE)));
      const end = page * PAGE_SIZE;
      return { items: items.slice(end - PAGE_SIZE, end), page, more: items.length > end };
    }
    // A NASA exige várias consultas por resultado. Reaproveita os metadados
    // por alguns minutos ao voltar páginas e trocar filtros, sem gravar a busca.
    const search = source === 'nasa' ? searchNASA : searchCommons;
    const key = JSON.stringify([source, filter.text, filter.page, source === 'wikimedia' ? filter.height : 0]);
    let result = this.searchPages.get(key);
    if (!result || Date.now() - result.time >= 5 * 60 * 1000) {
      const raw = await search({ ...filter, duration: '', height: source === 'wikimedia' ? filter.height : 0 }, this.network);
      result = { ...raw, time: Date.now() };
      if (!raw.failed && raw.items.length) {
        if (this.searchPages.size >= 12) this.searchPages.delete(this.searchPages.keys().next().value);
        this.searchPages.set(key, result);
      }
    }
    const items = result.items.filter((v) => matches(v, filter))
      .map((v) => ({ ...v, ...clip(source, v.url, v.title, v.duration, v.credit) }));
    return { items, more: result.more, failed: result.failed, page: filter.page };
  }

  async poster(item) {
    if (!item.poster) return null;
    return safeGet(item.poster, 3 * 1024 * 1024, { ...this.network, validate: posterURL, timeout: 10000 });
  }

  async query(params) {
    return parseCommons(await commonsQuery(params, this.network));
  }

  async catalog(source, force = false) {
    if (source !== 'wikimedia') return this.list(source);
    if (!force && this.commons.some((v) => v.poster) && this.prefs.string('videos.checked') === day()) return this.commons;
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
    if (item?.source === 'local') return localFile(item);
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
    if (item.source === 'local') throw invalid('Arquivo indisponível. Confira se foi movido ou se o disco está conectado.');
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
