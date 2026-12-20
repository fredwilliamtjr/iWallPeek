'use strict';

const { safeGet } = require('./http');
const { MAX_METADATA_BYTES, invalid } = require('./safety');
const { MAX_VIDEO_BYTES } = require('./store');

const PAGE_SIZE = 12;
const ASSETS = 'https://images-assets.nasa.gov';
const WIKI = 'https://upload.wikimedia.org';
const API = 'https://commons.wikimedia.org/w/api.php';

function checkedURL(address, origin, prefix) {
  const url = new URL(address);
  if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith(prefix)) {
    throw invalid('Endereço de vídeo não autorizado.');
  }
  return url;
}

function nasaAsset(address) {
  return checkedURL(address, ASSETS, '/video/');
}

function posterURL(address) {
  const url = new URL(address);
  const prefixes = {
    [ASSETS]: '/video/',
    'https://assets.science.nasa.gov': '/content/dam/science/',
    [WIKI]: '/wikipedia/commons/thumb/',
    'https://thumb.wikimedia.org': '/wikipedia/commons/thumb/'
  };
  const prefix = prefixes[url.origin];
  if (!prefix || !/\.(jpe?g|png)$/i.test(url.pathname)) throw invalid('Miniatura não autorizada.');
  return checkedURL(url, url.origin, prefix);
}

function criteria(input = {}) {
  const text = typeof input.text === 'string' ? input.text.trim().slice(0, 120) : '';
  const height = [720, 1080, 2160].includes(input.height) ? input.height : 0;
  const duration = ['short', 'minute', 'long'].includes(input.duration) ? input.duration : '';
  const page = Number.isInteger(input.page) && input.page > 0 && input.page <= 1000 ? input.page : 1;
  return { text, height, duration, page };
}

function matches(item, filter) {
  if (item.height < filter.height) return false;
  if (filter.duration === 'short') return item.duration <= 15;
  if (filter.duration === 'minute') return item.duration > 15 && item.duration <= 60;
  if (filter.duration === 'long') return item.duration > 60;
  return true;
}

// O catálogo geral da NASA não informa duração nem resolução da versão MP4.
// Lê só o início do arquivo (fast start), usando os campos mvhd e tkhd do MP4.
function movieInfo(bytes) {
  const mvhd = bytes.indexOf('mvhd');
  if (mvhd < 4 || mvhd + 36 > bytes.length) return null;
  const wide = bytes[mvhd + 4] === 1;
  const scale = bytes.readUInt32BE(mvhd + (wide ? 24 : 16));
  const ticks = wide ? Number(bytes.readBigUInt64BE(mvhd + 28)) : bytes.readUInt32BE(mvhd + 20);
  if (!scale || !ticks) return null;
  for (let i = bytes.indexOf('tkhd'); i >= 4; i = bytes.indexOf('tkhd', i + 4)) {
    const offset = i + (bytes[i + 4] === 1 ? 92 : 80);
    if (offset + 8 > bytes.length) break;
    const width = bytes.readUInt16BE(offset);
    const height = bytes.readUInt16BE(offset + 4);
    if (width && height) return { width, height, duration: ticks / scale };
  }
  return null;
}

async function json(url, network, validate) {
  const data = await safeGet(url, MAX_METADATA_BYTES, { ...network, validate, timeout: 12000 });
  return JSON.parse(data.toString('utf8'));
}

async function nasaItem(row, network) {
  const entry = row.data?.[0];
  if (!entry?.title || !row.href) return null;
  const files = await json(nasaAsset(row.href.replace(/^http:/, 'https:')), network, nasaAsset);
  const poster = row.links?.find((link) => link.render === 'image' && link.rel === 'preview')?.href;
  for (const suffix of ['orig', 'large', 'medium', 'small', 'mobile', 'preview']) {
    const file = files.find((value) => value.endsWith('~' + suffix + '.mp4'));
    if (!file) continue;
    const url = nasaAsset(file.replace(/^http:/, 'https:'));
    const header = await safeGet(url, 96 * 1024, { ...network, validate: nasaAsset, headerOnly: true, timeout: 8000 });
    if (header.size > MAX_VIDEO_BYTES) continue;
    const info = movieInfo(header.bytes);
    if (!info || info.width > 3840 || info.height > 2160) continue;
    return { ...info, url: url.href, title: entry.title, credit: entry.secondary_creator || entry.center || 'NASA', poster };
  }
  return null;
}

async function searchNASA(filter, network) {
  const url = new URL('https://images-api.nasa.gov/search');
  url.search = new URLSearchParams({ media_type: 'video', page: filter.page, page_size: PAGE_SIZE });
  if (filter.text) url.searchParams.set('q', filter.text);
  const { collection } = await json(url, network, (value) => checkedURL(value, url.origin, '/search'));
  if (!Array.isArray(collection?.items)) throw invalid('Resposta inválida da NASA.');
  const rows = collection.items.slice(0, PAGE_SIZE);
  const items = [];
  let failed = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < rows.length) {
      const i = cursor++;
      try {
        items[i] = await nasaItem(rows[i], network);
      } catch (error) {
        failed++;
        console.warn('NASA:', rows[i].data?.[0]?.nasa_id, error.message);
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return { items: items.filter(Boolean), failed, more: filter.page * PAGE_SIZE < collection.metadata?.total_hits };
}

async function commonsQuery(params, network) {
  const endpoint = new URL(API);
  endpoint.search = new URLSearchParams({
    action: 'query', format: 'json', formatversion: 2, prop: 'videoinfo',
    viprop: 'url|size|extmetadata', viurlwidth: 360, ...params
  });
  const response = await json(endpoint, network, (url) => checkedURL(url, endpoint.origin, endpoint.pathname));
  if (response.error?.code === 'cirrussearch-too-busy-error') {
    throw invalid('Busca do Wikimedia ocupada. Tente novamente mais tarde.');
  }
  if (response.error) throw invalid('O Wikimedia não conseguiu realizar a busca.');
  return response;
}

async function searchCommons(filter, network) {
  const term = filter.text.replace(/[|:"<>]/g, ' ');
  const query = ['filetype:video', term, 'haswbstatement:P275=Q6938433|P6216=Q19652'];
  if (filter.height) query.push('fileheight:>' + (filter.height - 1));
  const response = await commonsQuery({
    generator: 'search', gsrnamespace: 6, gsrlimit: PAGE_SIZE, gsroffset: (filter.page - 1) * PAGE_SIZE,
    gsrsearch: query.join(' '), viprop: 'url|size|extmetadata|derivatives'
  }, network);
  const pages = response.query?.pages || [];
  const items = [];
  for (const page of pages.sort((a, b) => a.index - b.index)) {
    const v = page.videoinfo?.[0];
    const license = v?.extmetadata?.LicenseShortName?.value;
    if (!['Public domain', 'CC0'].includes(license) || !(v.duration > 0)) continue;
    const variants = [{ ...v, src: v.url }, ...(v.derivatives || [])].sort((a, b) => b.height - a.height);
    for (const variant of variants) {
      const { width, height, src } = variant;
      const size = variant.size || variant.bandwidth * v.duration / 8;
      if (!(width > 0 && height > 0 && width <= 3840 && height <= 2160 && size > 0 && size <= MAX_VIDEO_BYTES)) continue;
      if (height < filter.height) continue;
      let url;
      try { url = checkedURL(src, WIKI, '/wikipedia/commons/'); } catch { continue; }
      if (!/\.webm$/i.test(url.pathname)) continue;
      const title = page.title.replace(/^File:|\.[^.]+$/gi, '');
      items.push({ title, url: url.origin + url.pathname, width, height, duration: v.duration,
        credit: license === 'CC0' ? 'CC0' : 'Domínio público', poster: v.thumburl });
      break;
    }
  }
  return { items, more: Boolean(response.continue?.gsroffset), failed: 0 };
}

module.exports = { searchNASA, searchCommons, commonsQuery, criteria, matches, movieInfo, checkedURL, nasaAsset, posterURL, PAGE_SIZE };
