'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Prefs } = require('../src/core/prefs');
const { ImageStore, MAX_VIDEO_BYTES } = require('../src/core/store');
const { VideoLibrary, parseCommons, videoURL } = require('../src/core/videos');
const { WallpaperService, day } = require('../src/core/service');
const { WallModel } = require('../src/core/model');

const url = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Sunset.webm';
const info = {
  width: 1920, height: 1080, size: 1024, duration: 15, url,
  extmetadata: { LicenseShortName: { value: 'CC0' } }
};
const pages = (...rows) => ({ query: { pages: rows.map((v) => ({ title: 'File:Sunset.webm', videoinfo: [v] })) } });
const mp4 = Buffer.from('000000186674797069736f6d', 'hex');
const webm = Buffer.from('1a45dfa30100000000000000', 'hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iWallPeek-video-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new ImageStore(path.join(root, 'Wallpapers'));
  const prefs = new Prefs(path.join(root, 'prefs.json'));
  const played = [];
  const player = {
    async play(file) { played.push(file); },
    active() { return played.length > 0; },
    stop() { played.length = 0; }
  };
  const calls = [];
  const fetchImpl = async (address) => {
    calls.push(address);
    if (new URL(address).hostname === 'commons.wikimedia.org') return Response.json(pages(info));
    return new Response(address === url ? webm : mp4);
  };
  const videos = new VideoLibrary({ store, prefs, fetchImpl, version: 'test' });
  const options = { store, prefs, videos, player, platform: {}, service: new WallpaperService() };
  return { ...options, options, calls, played, model: new WallModel(options) };
}

test('Wikimedia aceita apenas WebM horizontais curtos com licença e tamanho válidos', () => {
  const unsuitable = [
    { width: 720 }, { width: 2160, height: 3840 }, { duration: 62 }, { duration: 1 },
    { size: MAX_VIDEO_BYTES + 1 }, { url: 'https://evil.test/video.webm' },
    { url: url + '.html' }, { extmetadata: { LicenseShortName: { value: 'CC BY' } } }
  ];
  const clips = parseCommons(pages(...unsuitable.map((x) => ({ ...info, ...x })), info));
  assert.equal(clips.length, 1);
  assert.equal(clips[0].url, url);
  assert.equal(clips[0].title, 'Sunset');
  assert.throws(() => videoURL('wikimedia', url.replace('https:', 'http:')));
  assert.throws(() => videoURL('nasa', 'https://assets.science.nasa.gov/other.mp4'));
});

test('Valida redirecionamentos, tamanho declarado e formato antes de salvar', async (t) => {
  const { videos, store } = fixture(t);
  const item = videos.list('nasa')[0];
  for (const response of [
    new Response(null, { status: 302, headers: { location: 'https://example.org/file.mp4' } }),
    new Response(mp4, { headers: { 'Content-Length': MAX_VIDEO_BYTES + 1 } }),
    new Response('arquivo inválido')
  ]) {
    let calls = 0;
    videos.network.fetchImpl = async () => { calls++; return response; };
    await assert.rejects(videos.cache(item));
    assert.equal(calls, 1);
    assert.equal(videos.file(item), null);
  }
  assert.equal(store.validFile('../x.webm', true), null);
});

test('Prévia não aplica. Escolha manual persiste offline e só avança no próximo dia', async (t) => {
  const { model, options, prefs, played, calls, store } = fixture(t);
  await model.loadCatalog('nasa');
  assert.match(model.snapshot().selectedTitle, /Aurora/);
  assert.match(model.preview, /^file:.*\.mp4$/);
  await model.move(1);
  assert.match(model.selected.title, /Júpiter/);
  assert.equal(played.length, 0);
  await model.applySelected();
  assert.equal(calls.length, 2);
  assert.equal(played.length, 1);
  const file = played[0];
  assert.equal(store.validFile(path.basename(file)), null);
  await model.refreshDaily();
  assert.equal(played.length, 1);
  await model.refreshDaily({ force: true, exportOnly: 'spotlight' });
  assert.equal(played.length, 1);
  const videos = new VideoLibrary({ prefs, store, fetchImpl: async () => { throw Error('offline'); } });
  const again = new WallModel({ ...options, videos });
  await again.refreshDaily();
  assert.equal(played[1], file);
  assert.match(again.snapshot().currentTitle, /Júpiter/);
  prefs.set('applied.v2', 'ontem');
  await model.refreshDaily();
  assert.match(model.snapshot().currentTitle, /Buraco negro/);
  assert.equal(played.length, 3);
});

test('Alternância diária intercala NASA e Wikimedia. Cache compartilha retenção', async (t) => {
  const { model, prefs, played, calls, store } = fixture(t);
  model.setSource('alternate');
  await model.refreshDaily();
  assert.equal(model.snapshot().currentSource, 'nasa');
  prefs.set('applied.v2', 'ontem');
  await model.refreshDaily();
  assert.equal(model.snapshot().currentSource, 'wikimedia');
  assert.match(played[1], /\.webm$/);
  assert.equal(calls.filter((s) => s === url).length, 1);
  await model.refreshDaily();
  assert.equal(played.length, 2);
  assert.equal(prefs.string('applied.v2'), day() + ':alternate:auto');
  for (const file of played) fs.utimesSync(file, 1, 1);
  model.prune();
  assert.equal(fs.existsSync(played[0]), false);
  assert.equal(fs.existsSync(played[1]), true);
  await model.refreshDaily({ force: true });
  assert.equal(model.snapshot().currentSource, 'nasa');
  assert.match(model.snapshot().currentTitle, /Júpiter/);
  assert.equal(store.validFile(path.basename(played[1]), true), played[1]);
});

test('Falha ao trocar mantém o vídeo anterior e permite nova tentativa', async (t) => {
  const { model, player, prefs } = fixture(t);
  model.setSource('nasa');
  await model.refreshDaily();
  const first = model.currentVideo;
  prefs.set('applied.v2', 'ontem');
  player.play = async () => { throw new Error('erro ao decodificar'); };
  await model.refreshDaily();
  assert.match(model.status, /erro ao decodificar/);
  assert.equal(model.currentVideo, first);
  assert.equal(prefs.string('applied.v2'), 'ontem');
});

test('Sem reprodutor, preserva apenas as fontes de imagem', async (t) => {
  const { prefs, options } = fixture(t);
  prefs.set('source', 'nasa');
  const model = new WallModel({ ...options, player: null });
  model.setSource('alternate');
  assert.equal(model.source, 'bing');
  assert.equal(model.snapshot().supportsVideo, false);
  assert.equal(await model.loadCatalog('wikimedia'), false);
});

test('Meus vídeos importa subpastas, evita duplicatas e não apaga originais', async (t) => {
  const { model, store, videos, played } = fixture(t);
  const dir = path.join(path.dirname(store.root), 'pasta');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const first = path.join(dir, 'A #1.mp4');
  const other = path.join(dir, 'sub', 'B.WEBM');
  fs.writeFileSync(first, mp4);
  fs.writeFileSync(other, webm);
  fs.writeFileSync(path.join(dir, 'nao.txt'), 'ignorar');
  fs.writeFileSync(path.join(dir, 'vazio.mov'), '');
  await model.addVideos([dir, first]);
  assert.equal(videos.local.length, 2);
  assert.match(model.status, /vazio.mov/);
  assert.equal(played.length, 0);
  await model.select(videos.local[0].id);
  assert.match(model.preview, /A%20%231.mp4$/);
  await model.applySelected();
  assert.equal(played[0], first);
  await model.removeLocal(videos.local[0].id);
  assert.equal(videos.local.length, 2);
  await model.toggleFavorite(videos.local[1].id);
  await model.removeLocal(videos.local[1].id);
  assert.equal(videos.local.length, 1);
  assert.equal(videos.favorites.length, 0);
  assert.deepEqual(fs.readFileSync(other), webm);
});

test('Vídeo fixo persiste e a rotação diária pula arquivos ausentes', async (t) => {
  const { model, store, prefs, options, played } = fixture(t);
  const files = ['a.mp4', 'b.mov', 'c.webm'].map((name) => path.join(path.dirname(store.root), name));
  for (const file of files) fs.writeFileSync(file, mp4);
  await model.addVideos(files);
  await model.select(model.catalog[0].id);
  await model.applySelected();
  prefs.set('applied.v2', 'ontem');
  const again = new WallModel({ ...options, videos: new VideoLibrary({ prefs, store }) });
  await again.refreshDaily();
  assert.equal(played.at(-1), files[0]);
  fs.unlinkSync(files[1]);
  again.setLocalDaily(true);
  prefs.set('applied.v2', 'ontem');
  await again.refreshDaily();
  assert.equal(played.at(-1), files[2]);
  assert.match(again.status, /indisponível/);
  await again.refreshDaily();
  assert.equal(played.length, 3);
  assert.equal(prefs.bool('videos.localDaily'), true);
});

test('Favoritos das três fontes sobrevivem ao reinício e à limpeza do cache', async (t) => {
  const { model, prefs, store, videos, options } = fixture(t);
  const file = path.join(path.dirname(store.root), 'filme.mp4');
  fs.writeFileSync(file, mp4);
  await model.addVideos([file]);
  for (const source of ['nasa', 'wikimedia', 'local']) {
    await model.loadCatalog(source);
    await model.toggleFavorite(model.selectedID);
  }
  for (const cached of videos.files.values()) fs.unlinkSync(cached);
  const savedPrefs = new Prefs(prefs.file);
  const library = new VideoLibrary({ prefs: savedPrefs, store, fetchImpl: videos.network.fetchImpl });
  const again = new WallModel({ ...options, prefs: savedPrefs, videos: library });
  await again.loadCatalog('favorites');
  assert.deepEqual(again.catalog.map((item) => item.source), ['local', 'wikimedia', 'nasa']);
  await again.select(again.catalog[1].id);
  assert.match(again.preview, /\.webm$/);
  await again.toggleFavorite(again.selectedID);
  assert.equal(again.catalog.length, 2);
  await again.toggleFavorite('id-forjado');
  assert.equal(library.favorites.length, 2);
});

test('Paginação local e de favoritos ajusta a última página após remoção', async (t) => {
  const { model, store, videos } = fixture(t);
  const files = Array.from({ length: 13 }, (_, i) => path.join(path.dirname(store.root), i + '.mp4'));
  for (const name of files) fs.writeFileSync(name, mp4);
  await model.addVideos(files);
  assert.equal(model.catalog.length, 12);
  assert.equal(model.gallery.more, true);
  for (const item of videos.local) videos.favorite(item);
  await model.browse('favorites', { page: 2 });
  assert.equal(model.catalog.length, 1);
  await model.toggleFavorite(model.catalog[0].id);
  assert.equal(model.gallery.page, 1);
  assert.equal(model.catalog.length, 12);
});

test('Busca Wikimedia envia termo e página, filtra duração e resolução e preserva o vídeo aplicado', async (t) => {
  const { model, videos, options, prefs, store, played } = fixture(t);
  const result = { ...info, url: url.replace('Sunset', 'Aurora'), duration: 75 };
  const addresses = [];
  videos.network.fetchImpl = async (address) => {
    addresses.push(address);
    if (address === result.url) return new Response(webm);
    return Response.json({ ...pages(info, result, { ...result, height: 480 }), continue: { gsroffset: 24 } });
  };
  await model.browse('wikimedia', { text: 'aurora', duration: 'long', height: 1080, page: 2 });
  assert.equal(addresses.length, 1);
  const params = new URL(addresses[0]).searchParams;
  assert.match(params.get('gsrsearch'), /aurora/);
  assert.equal(params.get('gsroffset'), '12');
  assert.equal(model.catalog.length, 1);
  assert.equal(model.gallery.more, true);
  assert.equal(model.preview, null);
  await model.select(model.catalog[0].id);
  await model.applySelected();
  const again = new WallModel({ ...options, videos: new VideoLibrary({ prefs, store }) });
  await again.refreshDaily();
  assert.equal(played[1], played[0]);
  assert.equal(again.currentVideo.url, result.url);
});

test('Busca NASA consulta só o cabeçalho, escolhe versão compatível e mantém os cinco destaques', async (t) => {
  const { model, videos } = fixture(t);
  const root = 'https://images-assets.nasa.gov/video/test/';
  const head = Buffer.alloc(256);
  head.write('mvhd', 12);
  head.writeUInt32BE(1000, 28);
  head.writeUInt32BE(32000, 32);
  head.write('tkhd', 128);
  head.writeUInt16BE(1920, 208);
  head.writeUInt16BE(1080, 212);
  const requests = [];
  videos.network.fetchImpl = async (address, init) => {
    requests.push([address, init.headers.Range]);
    if (address.startsWith('https://images-api.nasa.gov/search')) {
      return Response.json({ collection: { metadata: { total_hits: 29 },
        items: [{ href: root + 'collection.json', data: [{ title: 'Aurora' }] }] } });
    }
    if (address.endsWith('collection.json')) return Response.json([root + 'test~orig.mp4', root + 'test~large.mp4']);
    const size = address.includes('orig') ? MAX_VIDEO_BYTES + 1 : 50000;
    return new Response(head, { status: 206, headers: { 'Content-Range': 'bytes 0-255/' + size } });
  };
  await model.browse('nasa', { text: 'aurora', duration: 'minute', height: 1080, page: 2 });
  assert.equal(requests.length, 4);
  assert.equal(requests[3][1], 'bytes=0-98303');
  assert.equal(new URL(requests[0][0]).searchParams.get('page'), '2');
  assert.equal(model.catalog[0].duration, 32);
  assert.equal(model.catalog[0].width, 1920);
  assert.match(model.catalog[0].url, /large.mp4/);
  assert.equal(model.gallery.more, true);
  assert.equal(videos.list('nasa').length, 5);
  await model.browse('nasa', { height: 2160 });
  assert.equal(model.catalog.length, 0);
  assert.throws(() => videoURL('nasa', 'https://images-assets.nasa.gov.evil.test/video/test.mp4'));
  assert.throws(() => videoURL('nasa', 'http://images-assets.nasa.gov/video/test.mp4'));
});
