'use strict';

const fs = require('fs');
const path = require('path');
const { SOURCES, SOURCE_TITLES, day } = require('./service');
const { isVideo } = require('./videos');
const { exportImage } = require('./store');
const { validateImage, invalid } = require('./safety');

// Porta de WallModel (Library.swift). Sem Electron: tudo que é de plataforma
// chega por injeção (aplicar fundo, miniatura, decodificador).

const NO_FOLDER = 'Nenhuma pasta selecionada';
const errorText = (error) => (error && error.message) || String(error);

class WallModel {
  constructor({ prefs, service, store, platform, videos, player, thumbnail, decode, onChange }) {
    this.prefs = prefs;
    this.service = service;
    this.store = store;
    this.platform = platform; // { apply(file,{allSpaces}) -> {status,fallback}, reapply(file), supportsSpaces, needsReapply() }
    this.thumbnail = thumbnail || (() => null);
    this.decode = decode;
    this.onChange = onChange || (() => {});

    this.videos = videos;
    this.player = player;
    this.currentVideo = null;
    this.localDaily = prefs.bool('videos.localDaily');
    this.gallery = { page: 1, more: false };
    this.source = this.supports(prefs.string('source')) ? prefs.string('source') : 'bing';
    this.region = prefs.string('bingRegion', 'auto');
    this.allSpaces = prefs.has('allSpaces') ? prefs.bool('allSpaces') : true;
    const days = prefs.get('retention');
    this.retention = [7, 30, 90].includes(days) ? days : 30;
    this.autoBing = prefs.bool('auto.bing');
    this.autoSpotlight = prefs.bool('auto.spotlight');
    this.catalog = [];
    this.catalogSource = null;
    this.selectedID = null;
    this.preview = null;
    this.busy = false;
    this.status = 'Pronto';
    this.currentTitle = prefs.string('imageTitle', 'Nenhuma imagem aplicada');
    this.currentSource = null;
    this.currentPreview = null;
    this.spaceStatus = prefs.string('spaceStatus.v2', 'Aguardando aplicação');
    this.currentPath = null;

    const saved = prefs.get('library.v2');
    this.records = Array.isArray(saved)
      ? saved.filter((entry) => entry && entry.image && this.store.validFile(entry.filename))
      : [];

    const currentPath = prefs.string('currentPath');
    if (currentPath) {
      const file = this.store.validFile(path.basename(currentPath));
      if (file && file === path.resolve(currentPath)) {
        this.currentPath = file;
        this.currentPreview = this.safeThumbnail(file);
        this.currentSource = this.records.find((entry) => entry.filename === path.basename(file))?.image.source || null;
      }
    }
  }

  // ---------- estado ----------

  supports(source) {
    return SOURCES.includes(source) || Boolean(this.player && (isVideo(source) || source === 'alternate'));
  }

  get videoMode() {
    return isVideo(this.source) || this.source === 'alternate';
  }

  get activeFile() {
    return this.currentVideo ? this.videos.file(this.currentVideo) : this.currentPath;
  }

  folder(source) {
    return this.prefs.string(`folder.${source}`, '');
  }

  get selected() {
    return this.catalog.find((image) => image.id === this.selectedID) || null;
  }

  snapshot() {
    return {
      source: this.source,
      region: this.region,
      allSpaces: this.allSpaces,
      retention: this.retention,
      autoBing: this.autoBing,
      autoSpotlight: this.autoSpotlight,
      folderBing: this.folder('bing') || NO_FOLDER,
      folderSpotlight: this.folder('spotlight') || NO_FOLDER,
      hasFolderBing: Boolean(this.folder('bing')),
      hasFolderSpotlight: Boolean(this.folder('spotlight')),
      gallery: this.gallery,
      localDaily: this.localDaily,
      catalog: this.catalog.map(({ id, title, date, source, duration, credit, width, height }) =>
        ({ id, title, date, source, duration, credit, width, height })),
      favoriteIDs: this.videos?.favorites.map((item) => item.id) || [],
      catalogSource: this.catalogSource,
      selectedID: this.selectedID,
      selectedTitle: this.selected?.title || null,
      preview: this.preview,
      busy: this.busy,
      status: this.status,
      supportsVideo: Boolean(this.player),
      currentVideo: this.currentVideo && this.videos.preview(this.currentVideo),
      currentTitle: this.currentVideo?.title || this.currentTitle,
      currentSource: this.currentVideo?.source || this.currentSource,
      currentPreview: this.currentPreview,
      spaceStatus: this.currentVideo ? 'Vídeo sem som em todas as mesas e monitores.' : this.spaceStatus
    };
  }

  changed() {
    this.onChange(this.snapshot());
  }

  safeThumbnail(fileOrData) {
    try {
      const data = Buffer.isBuffer(fileOrData) ? fileOrData : fs.readFileSync(fileOrData);
      return this.thumbnail(data);
    } catch {
      return null;
    }
  }

  // Executa uma operação exclusiva (equivalente ao busy + Task do Swift).
  async run(work) {
    if (this.busy) return false;
    this.busy = true;
    this.changed();
    try {
      await work();
    } finally {
      this.busy = false;
      this.changed();
    }
    return true;
  }

  // ---------- preferências ----------

  setSource(source) {
    if (!this.supports(source) || this.busy) return;
    this.source = source;
    this.prefs.set('source', source);
    this.changed();
  }

  setRegion(region) {
    if (typeof region !== 'string' || this.busy) return;
    this.region = region;
    this.prefs.set('bingRegion', region);
    this.changed();
  }

  setAllSpaces(enabled) {
    this.allSpaces = Boolean(enabled);
    this.prefs.set('allSpaces', this.allSpaces);
    this.changed();
  }

  setRetention(days) {
    if (![7, 30, 90].includes(days)) return;
    this.retention = days;
    this.prefs.set('retention', days);
    this.changed();
  }

  setAuto(source, enabled) {
    if (source === 'bing') { this.autoBing = Boolean(enabled); this.prefs.set('auto.bing', this.autoBing); }
    if (source === 'spotlight') { this.autoSpotlight = Boolean(enabled); this.prefs.set('auto.spotlight', this.autoSpotlight); }
    this.changed();
  }

  setFolder(source, folder) {
    if (!SOURCES.includes(source) || typeof folder !== 'string' || !folder) return;
    this.prefs.set(`folder.${source}`, folder);
    this.changed();
  }

  requireFolder(source) {
    const folder = this.folder(source);
    if (!folder) throw invalid(`Escolha a pasta de autossalvamento de ${SOURCE_TITLES[source]}.`);
    return folder;
  }

  // ---------- cache ----------

  async cached(image) {
    const entry = this.records.find((record) => record.image.id === image.id);
    const file = entry && this.store.validFile(entry.filename);
    if (file) {
      const data = fs.readFileSync(file);
      validateImage(data, this.decode);
      return { file, data };
    }
    const data = await this.service.download(image);
    const saved = this.store.save(data);
    this.records = this.records.filter((record) => record.image.id !== image.id);
    this.records.unshift({ image, filename: path.basename(saved) });
    this.prune(saved);
    this.persistLibrary();
    return { file: saved, data };
  }

  prune(extra) {
    this.store.prune(this.currentPath, this.retention, [this.activeFile, extra]);
  }

  persistLibrary() {
    this.records = this.records.filter((record) => this.store.validFile(record.filename)).slice(0, 1000);
    this.prefs.set('library.v2', this.records);
  }

  localImages(source) {
    const market = this.service.market(this.region);
    return this.records
      .filter((record) => record.image.source === source && (source !== 'bing' || record.image.market === market))
      .map((record) => record.image);
  }

  // ---------- histórico ----------

  async previewVideo(item) {
    this.status = `Carregando ${item.title}…`;
    this.changed();
    const file = await this.videos.cache(item);
    this.prune(file);
    this.preview = this.videos.preview(item);
    this.status = 'Prévia sem som. O plano de fundo só muda ao aplicar.';
  }

  loadVideoCatalog(source, force) {
    return this.browse(source, { featured: true, force }, true);
  }

  browse(source, options = {}, previewFirst = false) {
    if (!this.player || !(isVideo(source) || source === 'favorites')) return Promise.resolve(false);
    return this.run(async () => {
      this.catalogSource = source;
      this.catalog = [];
      this.selectedID = null;
      this.preview = null;
      this.gallery = { page: options.page || 1, more: false };
      this.status = 'Buscando vídeos…';
      this.changed();
      let warning;
      try {
        const results = await this.videos.browse(source, options);
        this.catalog = results.items;
        this.gallery = { page: results.page, more: results.more };
        if (results.failed) warning = `Falha ao consultar ${results.failed} vídeo(s) nesta página.`;
      } catch (error) {
        warning = errorText(error);
        if (options.featured) this.catalog = this.videos.list(source).filter((item) => this.videos.file(item));
      }
      this.status = this.catalog.length ? 'Selecione um vídeo para visualizar.' : 'Nenhum vídeo nesta página.';
      const remembered = this.prefs.string(`videos.last.${source}`);
      if (previewFirst && this.catalog.length && isVideo(source)) {
        const selected = this.catalog.find((item) => item.id === remembered) || this.catalog[0];
        this.selectedID = selected.id;
        try { await this.previewVideo(selected); }
        catch (error) { this.status = `Erro na prévia: ${errorText(error)}`; }
      }
      if (warning) this.status = warning;
    });
  }

  async addVideos(paths) {
    if (!this.player || !paths.length) return;
    let result;
    await this.run(async () => {
      try { result = await this.videos.add(paths); }
      catch (error) { this.status = errorText(error); }
    });
    if (!result) return;
    await this.browse('local', {});
    this.status = [result.added ? `${result.added} vídeo(s) adicionado(s).` : 'Nenhum vídeo novo encontrado.',
      ...result.errors].join('\n');
    this.changed();
  }

  toggleFavorite(id) {
    if (!this.player || this.busy) return;
    const item = this.catalog.find((v) => v.id === id && isVideo(v.source));
    if (!item) return;
    this.videos.favorite(item);
    if (this.catalogSource === 'favorites') return this.browse('favorites', { page: this.gallery.page });
    this.changed();
  }

  removeLocal(id) {
    if (!this.player || this.busy) return;
    const item = this.catalog.find((v) => v.id === id && v.source === 'local');
    if (!item) return;
    if (this.currentVideo?.id === id) {
      this.status = 'Escolha outro plano de fundo antes de retirar o vídeo em uso.';
      this.changed();
      return;
    }
    this.videos.remove(item);
    return this.browse('local', { page: this.gallery.page });
  }

  setLocalDaily(value) {
    if (!this.player || this.busy) return;
    this.localDaily = Boolean(value);
    this.prefs.set('videos.localDaily', this.localDaily);
    this.changed();
  }

  loadCatalog(source, force = false) {
    if (this.player && (isVideo(source) || source === 'favorites')) return this.loadVideoCatalog(source, force);
    if (!SOURCES.includes(source)) return Promise.resolve(false);
    return this.run(async () => {
      this.status = `Buscando histórico de ${SOURCE_TITLES[source]}…`;
      this.preview = null;
      this.catalogSource = source;
      this.changed();
      try {
        const fetched = await this.service.catalog(source, this.region, true);
        const seen = new Set();
        this.catalog = [...fetched, ...this.localImages(source)]
          .filter((image) => !seen.has(image.id) && seen.add(image.id))
          .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
        this.selectedID = this.catalog[0]?.id || null;
        if (this.selected) {
          const { data } = await this.cached(this.selected);
          this.preview = this.safeThumbnail(data);
        }
        this.status = source === 'bing'
          ? 'Histórico do Bing: imagens recentes da região escolhida e imagens já baixadas.'
          : 'Spotlight: imagem atual e histórico local das imagens obtidas pelo iWallPeek.';
      } catch (error) {
        this.catalog = this.localImages(source);
        this.selectedID = this.catalog[0]?.id || null;
        if (this.selected) {
          try { this.preview = this.safeThumbnail((await this.cached(this.selected)).data); } catch { /* sem prévia */ }
        }
        this.status = `Não foi possível atualizar o histórico: ${errorText(error)}`;
      }
    });
  }

  select(id) {
    const image = this.catalog.find((item) => item.id === id);
    if (!image || this.busy) return Promise.resolve(false);
    this.selectedID = id;
    this.preview = null;
    return this.run(async () => {
      try {
        if (isVideo(image.source)) return await this.previewVideo(image);
        const { data } = await this.cached(image);
        this.preview = this.safeThumbnail(data);
        this.status = image.title;
      } catch (error) {
        this.status = `Erro ao visualizar: ${errorText(error)}`;
      }
    });
  }

  move(offset) {
    const index = this.catalog.findIndex((image) => image.id === this.selectedID);
    const next = this.catalog[index + offset];
    if (index < 0 || !next) return Promise.resolve(false);
    return this.select(next.id);
  }

  saveSelected(folder) {
    const image = this.selected;
    if (!image || isVideo(image.source) || !folder) return Promise.resolve(false);
    return this.run(async () => {
      try {
        const { data } = await this.cached(image);
        const file = exportImage(data, image, folder, this.decode);
        this.status = `Imagem salva em ${file}`;
      } catch (error) {
        this.status = `Erro ao salvar: ${errorText(error)}`;
      }
    });
  }

  // ---------- aplicar ----------

  dailyKey(source) {
    return `${day()}:${source}:${source === 'bing' ? this.service.market(this.region) : 'auto'}`;
  }

  async apply(image, file, data) {
    const result = await this.platform.apply(file, { allSpaces: this.allSpaces });
    this.player?.stop();
    this.currentVideo = null;
    this.currentPath = file;
    this.currentTitle = image.title;
    this.currentPreview = this.safeThumbnail(data);
    this.currentSource = image.source;
    this.source = image.source;
    this.prefs.set('source', image.source);
    this.prefs.set('currentPath', file);
    this.prefs.set('imageTitle', image.title);
    this.spaceStatus = result.status;
    this.prefs.set('needsSpaceFallback', Boolean(result.fallback));
    this.prefs.set('spaceStatus.v2', this.spaceStatus);
    this.store.prune(file, this.retention);
    this.persistLibrary();
  }

  async playVideo(item, mode) {
    const file = await this.videos.cache(item);
    this.prune(file);
    await this.player.play(file);
    this.currentVideo = item;
    this.videos.remember(item);
    this.source = mode;
    this.prefs.set('source', mode);
    this.prefs.set('videos.active', item.source);
    this.prefs.set(`videos.last.${item.source}`, item.id);
    this.prefs.set('applied.v2', this.dailyKey(mode));
    this.status = 'Vídeo aplicado como plano de fundo.';
  }

  async refreshVideo(force) {
    const mode = this.source;
    const sameDay = this.prefs.string('applied.v2') === this.dailyKey(mode);
    const last = this.prefs.string('videos.active');
    const fixed = mode === 'local' && !this.localDaily;
    const restore = fixed || (sameDay && !force);
    if (restore && this.currentVideo && this.player.active() && this.activeFile
        && (mode === this.currentVideo.source || mode === 'alternate')) return;
    const remoteLast = last === 'wikimedia' || last === 'nasa';
    const source = mode === 'alternate'
      ? (restore && remoteLast ? last : last === 'nasa' ? 'wikimedia' : 'nasa')
      : mode;
    this.status = 'Carregando vídeo do dia…';
    this.changed();
    const lastId = this.prefs.string(`videos.last.${source}`);
    const previous = this.videos.previous(source);
    try {
      if (restore && previous && (fixed || source !== 'local' || this.videos.file(previous))) {
        await this.playVideo(previous, mode);
        return;
      }
      const items = await this.videos.catalog(source);
      if (!items.length) throw invalid('Adicione um vídeo em Meus vídeos.');
      const index = items.findIndex((item) => item.id === lastId);
      const start = restore && index >= 0 ? index : (index + 1) % items.length;
      // Não dispare o download do catálogo inteiro se a rede estiver indisponível.
      const errors = [];
      const order = [...items.slice(start), ...items.slice(0, start)];
      const candidates = order.filter((item) => restore || item.id !== lastId || items.length === 1);
      for (const item of source === 'local' ? candidates : candidates.slice(0, 2)) {
        try {
          await this.playVideo(item, mode);
          return errors.join('\n');
        } catch (error) {
          errors.push(`${item.title}: ${errorText(error)}`);
        }
      }
      throw invalid(errors.join('\n') || 'Nenhum vídeo disponível.');
    } catch (error) {
      // Na inicialização offline, retoma o último vídeo sem marcar o dia como atualizado.
      if (!this.player.active() && (mode === last || (mode === 'alternate' && remoteLast))) {
        const saved = this.videos.previous(last);
        const file = this.videos.file(saved);
        if (file) {
          await this.player.play(file);
          this.currentVideo = saved;
        }
      }
      throw error;
    }
  }

  applySelected() {
    const image = this.selected;
    if (!image) return Promise.resolve(false);
    return this.run(async () => {
      try {
        if (isVideo(image.source)) {
          await this.playVideo(image, image.source);
          return;
        }
        const { file, data } = await this.cached(image);
        await this.apply(image, file, data);
        // Mantém esta imagem do histórico até amanhã; navegar sozinho nunca troca o fundo.
        this.prefs.set('applied.v2', this.dailyKey(image.source));
        this.status = `Imagem aplicada como plano de fundo.${this.spaceStatus.includes('reaplicada') ? ` ${this.spaceStatus}` : ''}`;
      } catch (error) {
        this.status = `Erro ao aplicar: ${errorText(error)}`;
      }
    });
  }

  async autoExport(data, image) {
    if (!(image.source === 'bing' ? this.autoBing : this.autoSpotlight)) return;
    exportImage(data, image, this.requireFolder(image.source), this.decode);
  }

  refreshDaily({ force = false, exportOnly = null } = {}) {
    return this.run(async () => {
      const failures = [];
      const wallpaperSource = this.source;
      if (this.videoMode && !exportOnly) {
        try {
          const warning = await this.refreshVideo(force);
          if (warning) failures.push(warning);
        } catch (error) {
          failures.push(`Vídeo: ${errorText(error)}`);
        }
      }
      for (const source of SOURCES) {
        if (exportOnly && source !== exportOnly) continue;
        const autosave = source === 'bing' ? this.autoBing : this.autoSpotlight;
        const mustApply = !exportOnly && source === wallpaperSource
          && (force || !this.currentPath || this.prefs.string('applied.v2') !== this.dailyKey(source));
        const exportKey = `${this.dailyKey(source)}:${this.folder(source) || NO_FOLDER}`;
        const mustExport = autosave && (force || this.prefs.string(`exported.${source}`) !== exportKey);
        if (!mustApply && !mustExport) continue;
        try {
          this.status = `Buscando imagem de ${SOURCE_TITLES[source]}…`;
          this.changed();
          const image = await this.service.fetch(source, this.region);
          const { file, data } = await this.cached(image);
          // Falha ao exportar não esconde o outro serviço nem impede aplicar o fundo.
          if (mustApply) {
            try {
              await this.apply(image, file, data);
              this.prefs.set('applied.v2', this.dailyKey(source));
            } catch (error) {
              failures.push(`Plano de fundo: ${errorText(error)}`);
            }
          }
          if (mustExport) {
            try {
              await this.autoExport(data, image);
              this.prefs.set(`exported.${source}`, exportKey);
            } catch (error) {
              failures.push(`Autossalvar ${SOURCE_TITLES[source]}: ${errorText(error)}`);
            }
          }
        } catch (error) {
          failures.push(`${SOURCE_TITLES[source]}: ${errorText(error)}`);
        }
      }
      this.status = failures.length ? failures.join('\n') : 'Atualização concluída.';
    });
  }

  // Reaplica na mesa ativa quando a configuração global não pôde ser usada (macOS).
  async reapplyToActiveSpace() {
    if (this.currentVideo || !this.allSpaces || this.busy || !this.currentPath || !this.platform.supportsSpaces) return;
    if (!(this.prefs.bool('needsSpaceFallback') || this.platform.needsReapply())) return;
    try {
      validateImage(fs.readFileSync(this.currentPath), this.decode);
      await this.platform.reapply(this.currentPath);
    } catch (error) {
      this.spaceStatus = `Falha ao reaplicar nesta mesa: ${errorText(error)}`;
      this.changed();
    }
  }

  applyCurrentToSpaces() {
    if (this.currentVideo || !this.currentPath) return Promise.resolve(false);
    return this.run(async () => {
      try {
        const result = await this.platform.apply(this.currentPath, { allSpaces: this.allSpaces });
        this.spaceStatus = result.status;
        this.prefs.set('needsSpaceFallback', Boolean(result.fallback));
        this.prefs.set('spaceStatus.v2', this.spaceStatus);
      } catch (error) {
        this.spaceStatus = errorText(error);
      }
    });
  }
}

module.exports = { WallModel, NO_FOLDER };
