'use strict';

const path = require('path');
const { pathToFileURL } = require('url');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { BrowserWindow, screen, powerMonitor } = require('electron');

async function desktopLevel() {
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
    'ObjC.import("CoreGraphics"); $.CGWindowLevelForKey($.kCGDesktopWindowLevelKey) + 1'], { timeout: 5000 });
  const level = Number(stdout.trim());
  if (!Number.isInteger(level) || level >= 0) throw new Error('Nível da mesa indisponível.');
  return level;
}

// Cada monitor tem uma janela sem moldura. O fundo estático e a tela de
// bloqueio do macOS ficam intactos, inclusive se o processo for encerrado.
class DesktopPlayer {
  constructor(onError) {
    this.windows = [];
    this.onError = onError;
    this.paused = new Set();
    this.generation = 0;
    this.simulate = process.env.IWALLPEEK_DRY_RUN === '1';
    for (const [pause, resume] of [['lock-screen', 'unlock-screen'], ['suspend', 'resume']]) {
      powerMonitor.on(pause, () => this.setPaused(pause, true));
      powerMonitor.on(resume, () => this.setPaused(pause, false));
    }
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
      screen.on(event, () => {
        clearTimeout(this.resizeTimer);
        this.resizeTimer = setTimeout(() => {
          if (this.file) this.play(this.file).catch(this.onError);
        }, 400);
      });
    }
  }

  active() {
    return this.windows.length > 0 && this.windows.every((w) => !w.isDestroyed());
  }

  setPaused(reason, paused) {
    if (paused) this.paused.add(reason);
    else this.paused.delete(reason);
    this.syncPlayback();
  }

  syncPlayback() {
    for (const w of this.windows) {
      if (!w.isDestroyed()) w.webContents.executeJavaScript(this.paused.size
        ? 'document.querySelector("video").pause()'
        : 'document.querySelector("video").play().then(() => true)').catch(this.onError);
    }
  }

  create(bounds, level) {
    const win = new BrowserWindow({
      ...bounds, type: 'desktop', frame: false, show: false, focusable: false,
      hasShadow: false, skipTaskbar: true, enableLargerThanScreen: true,
      backgroundColor: '#000000',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
    });
    // No Electron 33, "desktop" usa o nível da mesa - 1. Posiciona entre a
    // imagem do sistema e os ícones do Finder, relativo ao nível normal (0).
    win.setAlwaysOnTop(true, 'normal', level);
    win.setIgnoreMouseEvents(true);
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('render-process-gone', () => {
      if (this.windows.includes(win)) {
        this.stop();
        this.onError(new Error('Reprodução interrompida. O vídeo será retomado na próxima atualização.'));
      }
    });
    return win;
  }

  async play(file) {
    const generation = ++this.generation;
    if (!this.level) this.level = await desktopLevel();
    const next = [];
    try {
      for (const { bounds } of screen.getAllDisplays()) next.push(this.create(bounds, this.level));
      if (!next.length) throw new Error('Nenhum monitor disponível.');
      // Só troca as janelas depois que o primeiro quadro decodificar em todas.
      await Promise.all(next.map(async (win) => {
        await win.loadFile(path.join(__dirname, '../renderer/desktop.html'), {
          query: { file: pathToFileURL(file).href }
        });
        const ready = await win.webContents.executeJavaScript('window.ready');
        if (!ready) throw new Error('Não foi possível reproduzir o vídeo neste Mac.');
      }));
      if (generation !== this.generation) throw new Error('A configuração de monitores mudou.');
      if (!this.simulate) for (const win of next) win.showInactive();
      const previous = this.windows;
      this.windows = next;
      this.file = file;
      if (this.paused.size) this.syncPlayback();
      for (const win of previous) if (!win.isDestroyed()) win.destroy();
    } catch (error) {
      for (const win of next) if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }

  stop() {
    ++this.generation;
    clearTimeout(this.resizeTimer);
    const previous = this.windows;
    this.file = null;
    this.windows = [];
    for (const win of previous) if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = { DesktopPlayer };
