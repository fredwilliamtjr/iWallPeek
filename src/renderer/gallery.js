'use strict';

const gallery = (() => {
  let featured = true;
  let pageOptions = { featured: true };
  let signature = '';
  const posters = new Map();
  const heartIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21 4 13C-2 6 7 0 12 6c5-6 14 0 8 7Z"/></svg>';

  function reset() {
    featured = true;
    pageOptions = { featured: true };
    signature = '';
    $('query').value = '';
    $('height').value = '0';
    $('duration').value = '';
  }

  function search(page) {
    if (state.busy) return;
    if (page === undefined) pageOptions = {
      text: $('query').value, height: Number($('height').value), duration: $('duration').value, featured
    };
    document.querySelector('.content').scrollTop = 0;
    api.browse(panel, { ...pageOptions, page: page || 1 });
  }

  function bind() {
    $('search').onsubmit = (e) => { e.preventDefault(); featured = false; search(); };
    $('featured').onclick = () => { reset(); api.loadCatalog(panel, true); };
    $('explore').onclick = () => { reset(); featured = false; search(); };
    for (const id of ['height', 'duration']) $(id).onchange = () => {
      if ($('query').value.trim()) featured = false;
      search();
    };
    $('back').onclick = () => search(state.gallery.page - 1);
    $('forward').onclick = () => search(state.gallery.page + 1);
    $('add-files').onclick = () => api.addVideos(false);
    $('add-dir').onclick = () => api.addVideos(true);
    $('local-daily').onchange = () => api.localDaily($('local-daily').checked);
    $('clip-next').onclick = () => api.move(1);
    $('clip-prev').onclick = () => api.move(-1);
    $('apply-video').onclick = () => api.applySelected();
    $('clip-heart').onclick = () => api.favorite(state.selectedID);
  }

  function duration(seconds) {
    const time = Math.round(seconds);
    return Math.floor(time / 60) + ':' + String(time % 60).padStart(2, '0');
  }

  function heart(button, yes) {
    button.innerHTML = heartIcon;
    button.title = yes ? 'Retirar dos favoritos' : 'Adicionar aos favoritos';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(yes));
  }

  async function thumbnail(item, box, meta) {
    let cached = posters.get(item.id);
    if (!cached) {
      const result = await api.poster(item.id);
      if (!box.isConnected || !result) {
        if (item.source === 'local') meta.textContent = 'Arquivo indisponível';
        return;
      }
      cached = result;
      if (result.file) {
        // Uma imagem estática por cartão, sem manter um decodificador por vídeo.
        const video = document.createElement('video');
        try {
          video.muted = true;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(reject, 8000);
            video.onloadedmetadata = () => {
              video.currentTime = Math.min(3, video.duration / 4);
            };
            video.onseeked = () => { clearTimeout(timer); resolve(); };
            video.onerror = () => { clearTimeout(timer); reject(); };
            video.src = result.file;
          });
          const canvas = document.createElement('canvas');
          canvas.width = 400;
          canvas.height = Math.max(1, Math.min(600, Math.round(400 * video.videoHeight / video.videoWidth)));
          canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
          cached = { image: canvas.toDataURL('image/jpeg', 0.8), duration: video.duration, height: video.videoHeight };
        } catch {
          meta.textContent = 'Prévia indisponível';
          return;
        } finally {
          video.removeAttribute('src');
          video.load();
        }
      }
      if (posters.size >= 60) posters.delete(posters.keys().next().value);
      posters.set(item.id, cached);
    }
    if (!box.isConnected) return;
    const img = document.createElement('img');
    img.alt = '';
    img.src = cached.image;
    box.prepend(img);
    if (cached.duration) meta.textContent = `${duration(cached.duration)} · ${cached.height}p`;
    if (panel === 'favorites') meta.textContent = SOURCE_TITLES[item.source] + ' · ' + meta.textContent;
  }

  function card(item) {
    const div = document.createElement('div');
    div.className = 'card';
    div.dataset.id = item.id;
    div.innerHTML = '<button class="pick" type="button"><span class="cover"><span class="clip-meta"></span></span><span class="clip-name"></span></button><button type="button" class="heart"></button>';
    const pick = div.querySelector('.pick');
    const box = div.querySelector('.cover');
    const meta = div.querySelector('.clip-meta');
    pick.querySelector('.clip-name').textContent = item.title;
    pick.title = item.title;
    if (item.duration) meta.textContent = [duration(item.duration), item.height && item.height + 'p'].filter(Boolean).join(' · ');
    pick.onclick = () => { document.querySelector('.content').scrollTop = 0; api.select(item.id); };
    div.querySelector('.heart').onclick = () => api.favorite(item.id);
    if (panel === 'local') {
      const remove = document.createElement('button');
      remove.className = 'remove';
      remove.title = 'Retirar da lista sem apagar o arquivo';
      remove.setAttribute('aria-label', remove.title);
      remove.textContent = '×';
      remove.onclick = () => api.removeLocal(item.id);
      div.append(remove);
    }
    return { div, load: () => thumbnail(item, box, meta) };
  }

  function loaded(player) {
    if (!player.isConnected || state.busy || player.src !== state.preview) return;
    const ok = player.videoWidth > 0 && player.videoHeight > 0 && player.videoWidth <= 3840
      && player.videoHeight <= 2160 && Number.isFinite(player.duration) && player.duration > 0;
    $('apply-video').disabled = !ok;
    if (!ok) $('status').textContent = 'Formato incompatível. Use um vídeo de até 3840 × 2160.';
  }

  function render(source, s) {
    if (!source) {
      $('cards').replaceChildren();
      const old = $('clip-preview').querySelector('video');
      if (old) {
        old.pause();
        old.removeAttribute('src');
        old.load();
      }
      $('clip-preview').replaceChildren();
      signature = '';
      return;
    }
    const items = s.catalogSource === source ? s.catalog : [];
    const index = items.findIndex((item) => item.id === s.selectedID);
    const selected = items[index];
    const local = source === 'local';
    const favorites = source === 'favorites';
    const { page, more } = s.gallery;
    $('search').hidden = local || favorites;
    $('imports').hidden = !local;
    $('local-daily').checked = s.localDaily;
    $('query').placeholder = source === 'nasa' ? 'Pesquisar na NASA, por exemplo, aurora' : 'Pesquisar no Wikimedia Commons';
    $('featured').setAttribute('aria-pressed', String(featured));
    $('explore').setAttribute('aria-pressed', String(!featured));
    $('watch').hidden = !selected;
    renderPhoto($('clip-preview'), selected && s.preview, true);
    if (selected) {
      $('clip-title').textContent = selected.title;
      $('clip-credit').textContent = [selected.source === 'nasa' && String(selected.credit).startsWith('NASA') ? null : SOURCE_TITLES[selected.source], selected.credit,
        selected.width && `${selected.width} × ${selected.height}`].filter(Boolean).join(' · ');
      $('clip-mode').textContent = selected.source === 'local' && !s.localDaily
        ? 'O vídeo ficará fixo até você trocar.' : 'Ao aplicar, o vídeo fica até a próxima troca diária.';
      heart($('clip-heart'), s.favoriteIDs.includes(selected.id));
      $('clip-prev').disabled = s.busy || index === 0;
      $('clip-next').disabled = s.busy || index >= items.length - 1;
      $('apply-video').disabled = true;
      const player = $('clip-preview').querySelector('video');
      if (player?.readyState >= 2) loaded(player);
    }
    $('page-title').textContent = [page > 1 || more ? `Página ${page}` : '', `${items.length} vídeo${items.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
    $('back').hidden = $('forward').hidden = page === 1 && !more;
    $('back').disabled = s.busy || page <= 1;
    $('forward').disabled = s.busy || !more;
    $('empty').hidden = Boolean(items.length);
    $('empty').textContent = s.busy ? s.status : local ? 'Adicione arquivos ou uma pasta para começar.'
      : favorites ? 'Marque o coração em um vídeo para encontrá-lo aqui.'
        : more ? 'Nenhum vídeo compatível nesta página. Tente a próxima.' : 'Nenhum resultado. Tente outro termo ou filtro.';
    const key = source + ':' + items.map((v) => v.id).join(',');
    if (signature !== key) {
      signature = key;
      const cards = items.map(card);
      $('cards').replaceChildren(...cards.map((c) => c.div));
      let cursor = 0;
      async function load() {
        while (signature === key && cursor < cards.length) {
          try { await cards[cursor++].load(); } catch (error) { console.warn('Miniatura:', error.message); }
        }
      }
      for (let i = 0; i < 3; i++) load();
    }
    for (const entry of $('cards').children) {
      const id = entry.dataset.id;
      entry.classList.toggle('selected', id === s.selectedID);
      heart(entry.querySelector('.heart'), s.favoriteIDs.includes(id));
      for (const button of entry.querySelectorAll('button')) button.disabled = s.busy;
    }
  }

  return { reset, bind, render, loaded };
})();
