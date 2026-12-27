const IS_LOCAL = /^(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(location.hostname);
const API = IS_LOCAL ? `${location.origin}/api` : 'https://api.github.com';
const PHOTO_DIR = 'photos';
const META_PATH = `${PHOTO_DIR}/albums.json`;
const MAX_SIDE = 2560;
const QUALITY = 0.86;
// Previews live on their own branch, so they do not count towards the GitHub Pages size limit.
const THUMB_BRANCH = 'thumbs';
const THUMB_SIDE = 400;
const THUMB_QUALITY = 0.7;
const THUMB_BATCH = 40;
const SLIDE_MS = 4500;
const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif)$/i;
const IMG_CACHE = 'lg-images';
const SHARE_CACHE = 'lg-share';
const HOME_PICKS = 4;
const FEED_BATCH = 6;
const GREETINGS = [
  'Bugün hangi anılara dönmek istersin?',
  'Bir fincan çay al, anılara dalalım.',
  'Küçük anılar, büyük gülümsemeler.',
  'Her fotoğrafın küçük bir hikâyesi var.',
];

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => s.toLocaleLowerCase('tr').trim();
const byTr = (a, b) => a.localeCompare(b, 'tr');
const isMobile = () => matchMedia('(max-width: 860px)').matches;
const dateFmt = new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' });
const fullDateFmt = new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const todayFmt = new Intl.DateTimeFormat('tr-TR', { weekday: 'long', day: 'numeric', month: 'long' });

const state = {
  photos: readCache('lg-photos', []),
  meta: readCache('lg-meta', {}),
  photoMeta: readCache('lg-photo-meta', {}), // path -> { fav, note }
  thumbs: new Set(readCache('lg-thumbs', [])), // blob shas that have a preview
  route: 'home', // home | albums | explore | album | favorites
  favOnly: false,
  lbDirty: false, // something changed while the lightbox was open; re-render on close
  album: null, // album name on the album route, '' = photos without an album
  albumMap: new Map(),
  filter: { q: '', category: null, tags: new Set() },
  groupBy: readCache('lg-group', 'none'), // none | theme
  picks: null,
  heroPaths: null,
  feed: [],
  feedKey: null,
  feedShown: 0,
  view: [],
  index: -1,
  showInfo: false,
  uploading: false,
  busy: false, // a delete/move/rename commit is running
  selecting: false,
  selected: new Set(),
};
let config = loadConfig();
let uploadChain = Promise.resolve();

/* ---------- Config & storage ---------- */

function guessRepo() {
  if (IS_LOCAL) return { owner: 'local', repo: 'lara-gallery', token: 'dev' };
  const host = location.hostname;
  if (!host.endsWith('.github.io')) return { owner: '', repo: '' };
  const segment = location.pathname.split('/').filter(Boolean)[0];
  return { owner: host.split('.')[0], repo: segment || host };
}

function loadConfig() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('lg-config')) || {}; } catch {}
  return { branch: 'main', token: '', ...guessRepo(), ...saved };
}

function readCache(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}

function saveCache() {
  try {
    localStorage.setItem('lg-photos', JSON.stringify(state.photos));
    localStorage.setItem('lg-meta', JSON.stringify(state.meta));
    localStorage.setItem('lg-photo-meta', JSON.stringify(state.photoMeta));
    localStorage.setItem('lg-thumbs', JSON.stringify([...state.thumbs]));
  } catch {}
}

/* ---------- GitHub API ---------- */

async function gh(path, opts = {}) {
  const headers = { Accept: 'application/vnd.github+json', ...opts.headers };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  const res = await fetch(`${API}/repos/${config.owner}/${config.repo}${path}`, { ...opts, headers, cache: 'no-store' });
  if (!res.ok) {
    const err = new Error((await res.json().catch(() => ({}))).message || res.statusText);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

const utf8ToB64 = (text) => {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
};
const b64ToUtf8 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));

function photoUrl(path) {
  return IS_LOCAL
    ? `${location.origin}/${encodePath(path)}`
    : `https://raw.githubusercontent.com/${config.owner}/${config.repo}/${encodeURIComponent(config.branch)}/${encodePath(path)}`;
}

// Named after the photo's content, so moving or renaming a photo keeps its preview.
function thumbUrl(photo) {
  if (!state.thumbs.has(photo.sha)) return photo.url;
  return IS_LOCAL
    ? `${location.origin}/thumbs/${photo.sha}.svg`
    : `https://raw.githubusercontent.com/${config.owner}/${config.repo}/${THUMB_BRANCH}/${photo.sha}.svg`;
}

// photos/<name> has no album, photos/<album>/<name> belongs to <album>.
function toPhoto({ path, sha, size }) {
  const parts = path.split('/');
  return { path, sha, size, name: parts.at(-1), album: parts.length > 2 ? parts[1] : '', url: photoUrl(path) };
}

const stamp = (p) => {
  const ts = Number(p.name.split('-')[0]);
  return ts > 1e12 ? ts : 0;
};
const byNewest = (a, b) => stamp(b) - stamp(a) || a.path.localeCompare(b.path);

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const formatSize = (bytes) => {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(bytes ? 1 : 0, Math.round(bytes / 1024))} KB`;
};
const PAGES_LIMIT = 1073741824; // GitHub Pages: published site max 1 GB
const sizeOf = (photos) => photos.reduce((sum, p) => sum + (p.size || 0), 0);

async function fetchMeta(ref = config.branch) {
  try {
    const res = await gh(`/contents/${META_PATH}?ref=${encodeURIComponent(ref)}`);
    return { data: JSON.parse(b64ToUtf8(res.content)), sha: res.sha };
  } catch (e) {
    if (e.status === 404) return { data: {}, sha: null };
    throw e;
  }
}

// albums.json: { albums: { name: { category, tags, cover } }, photos: { path: { fav, note } } }
const metaQueue = [];
let metaTimer = null;
let metaWrite = Promise.resolve();

function setAlbumMeta(data, name, patch) {
  data.albums ||= {};
  const info = { category: '', tags: [], ...data.albums[name], ...patch };
  for (const k of Object.keys(info)) if (info[k] === undefined) delete info[k];
  data.albums[name] = info;
}

function setPhotoMeta(data, path, patch) {
  data.photos ||= {};
  const info = { ...data.photos[path], ...patch };
  for (const k of Object.keys(info)) if (info[k] === undefined || info[k] === false || info[k] === '') delete info[k];
  if (Object.keys(info).length) data.photos[path] = info;
  else delete data.photos[path];
}

function applyMetaData(data) {
  const view = structuredClone(data);
  for (const q of metaQueue) q.mutator(view); // keep not-yet-saved local edits visible
  state.meta = view.albums || {};
  state.photoMeta = view.photos || {};
  saveCache();
}

// Applies a change locally right away, then saves it to albums.json.
// Quick successive changes (e.g. several hearts) are batched into one commit.
function updateMeta(mutator, { delay = 1200 } = {}) {
  const local = { albums: structuredClone(state.meta), photos: structuredClone(state.photoMeta) };
  mutator(local);
  state.meta = local.albums;
  state.photoMeta = local.photos;
  saveCache();
  return new Promise((resolve, reject) => {
    metaQueue.push({ mutator, resolve, reject });
    clearTimeout(metaTimer);
    metaTimer = setTimeout(flushMeta, delay);
  });
}

function flushMeta() {
  clearTimeout(metaTimer);
  metaTimer = null;
  if (!metaQueue.length) return metaWrite;
  const batch = metaQueue.splice(0);
  metaWrite = metaWrite.then(() => writeMeta(batch));
  return metaWrite;
}

// Re-reads albums.json right before writing so edits from another device are kept.
async function writeMeta(batch) {
  try {
    for (let attempt = 0; ; attempt++) {
      const { data, sha } = await fetchMeta();
      for (const b of batch) b.mutator(data);
      try {
        await gh(`/contents/${META_PATH}`, {
          method: 'PUT',
          body: JSON.stringify({
            message: 'Update albums.json',
            content: utf8ToB64(`${JSON.stringify(data, null, 2)}\n`),
            branch: config.branch,
            ...(sha && { sha }),
          }),
        });
        applyMetaData(data);
        batch.forEach((b) => b.resolve());
        return;
      } catch (e) {
        if (![409, 422].includes(e.status) || attempt >= 2) throw e;
        await sleep(600);
      }
    }
  } catch (e) {
    batch.forEach((b) => b.reject(e));
  }
}

function metaFailed(e) {
  toast(errorText(e));
  loadPhotos();
}

// Resolves to null when the list could not be read, so the known previews are kept.
const fetchThumbs = () => gh(`/git/trees/${THUMB_BRANCH}?recursive=1`)
  .then(({ tree }) => new Set(tree.map((i) => i.path.replace(/\.svg$/, ''))))
  .catch((e) => (e.status === 404 ? new Set() : null));

async function loadPhotos() {
  if (!config.owner || !config.repo) return openSettings();
  const btn = $('#refreshBtn');
  btn.classList.add('spinning');
  try {
    const [{ tree }, meta, thumbs] = await Promise.all([
      gh(`/git/trees/${encodeURIComponent(config.branch)}?recursive=1`),
      fetchMeta(),
      fetchThumbs(),
    ]);
    if (thumbs) state.thumbs = thumbs;
    state.photos = tree
      .filter((i) => i.type === 'blob' && i.path.startsWith(`${PHOTO_DIR}/`)
        && IMAGE_RE.test(i.path) && i.path.split('/').length <= 3)
      .map(toPhoto)
      .sort(byNewest);
    applyMetaData(meta.data);
  } catch (e) {
    // 404: branch missing, 409: repository has no commits yet.
    if (e.status === 404 || e.status === 409) state.photos = [];
    else toast(navigator.onLine ? errorText(e) : 'Çevrimdışısın — kayıtlı fotoğraflar gösteriliyor');
  } finally {
    btn.classList.remove('spinning');
  }
  render();
}

async function putPhoto(path, content) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gh(`/contents/${encodePath(path)}`, {
        method: 'PUT',
        body: JSON.stringify({ message: `Add ${path}`, content, branch: config.branch }),
      });
    } catch (e) {
      if (e.status !== 409 || attempt >= 3) throw e;
      await sleep(800 * (attempt + 1));
    }
  }
}

function errorText(e) {
  switch (e.status) {
    case 401: return 'Token geçersiz ya da süresi dolmuş';
    case 403: return 'Yetki yok veya istek limiti doldu';
    case 404: return 'Repo bulunamadı';
    case 409: return 'Çakışma oldu, tekrar dene';
    case 422: return 'GitHub isteği reddetti';
    default: return navigator.onLine ? (e.message || 'Bir şeyler ters gitti') : 'İnternet bağlantısı yok';
  }
}

/* ---------- Albums, filters & routes ---------- */

function albumList() {
  const map = new Map(Object.keys(state.meta).map((n) => [n, []]));
  for (const p of state.photos) {
    if (!p.album) continue;
    if (!map.has(p.album)) map.set(p.album, []);
    map.get(p.album).push(p);
  }
  return [...map].sort(([a], [b]) => byTr(a, b)).map(([name, photos]) => {
    const info = state.meta[name] || {};
    return {
      name,
      photos,
      category: info.category || '',
      tags: info.tags || [],
      cover: photos.find((p) => p.path === info.cover) || photos[0],
    };
  });
}

const isFav = (photo) => !!state.photoMeta[photo.path]?.fav;
const noteOf = (photo) => state.photoMeta[photo.path]?.note || '';
const favPhotos = () => state.photos.filter(isFav);

const filterActive = () => !!state.filter.q || state.filter.category !== null || state.filter.tags.size > 0;

function matchesFilter(a) {
  const { q, category, tags } = state.filter;
  if (category !== null && a.category !== category) return false;
  for (const t of tags) if (!a.tags.includes(t)) return false;
  const hay = norm([a.name, a.category, ...a.tags, ...a.photos.map(noteOf)].join(' '));
  return norm(q).split(/\s+/).every((w) => hay.includes(w.replace(/^#/, '')));
}

function setFilter(patch) {
  Object.assign(state.filter, patch);
  if (state.route !== 'albums') location.hash = '#/albums';
  else render();
}

function toggleTag(tag) {
  const tags = new Set(state.filter.tags);
  tags.has(tag) ? tags.delete(tag) : tags.add(tag);
  setFilter({ tags });
}

const parseTags = (text) => [...new Set(text.split(',').map((t) => t.trim().replace(/^#+/, '')).filter(Boolean))].slice(0, 20);
const cleanName = (text) => text.trim().replace(/[\\/:*?"<>|#%]+/g, '').replace(/^\.+/, '').slice(0, 40);
const albumHref = (name) => `#/album/${encodeURIComponent(name)}`;

function readRoute() {
  const hash = location.hash;
  const m = hash.match(/^#\/album\/(.*)$/);
  state.album = m ? decodeURIComponent(m[1]) : null;
  state.route = m ? 'album' : ({ '#/albums': 'albums', '#/explore': 'explore', '#/favorites': 'favorites' })[hash] || 'home';
}

/* ---------- Rendering ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeImg(url, alt = '') {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.className = 'fade';
  img.alt = alt;
  img.onload = () => img.classList.add('loaded');
  img.src = url;
  return img;
}

function thumbImg(photo, alt = '') {
  const img = makeImg(thumbUrl(photo), alt);
  img.onerror = () => { img.onerror = null; img.src = photo.url; };
  return img;
}

function tagButton(tag) {
  const b = el('button', `tag${state.filter.tags.has(tag) ? ' active' : ''}`, `#${tag}`);
  b.type = 'button';
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleTag(tag);
  });
  return b;
}

const caption = (photo) => (stamp(photo) ? dateFmt.format(stamp(photo)) : '');

const HEART = '<svg class="i" viewBox="0 0 24 24"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/></svg>';

const TRASH = '<svg class="i" viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/></svg>';

const DOWNLOAD = '<svg class="i" viewBox="0 0 24 24"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';

function roundButton(className, icon, label, onClick) {
  const b = el('button', `round-btn ${className}`);
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = icon;
  b.addEventListener('click', onClick);
  return b;
}

function heartButton(photo) {
  const b = el('button', `fav-btn${isFav(photo) ? ' on' : ''}`);
  b.type = 'button';
  b.dataset.favPath = photo.path;
  b.setAttribute('aria-label', 'Favorilere ekle');
  b.innerHTML = HEART;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    setFav(photo, !isFav(photo));
  });
  return b;
}

function burst(container) {
  const heart = el('span', 'burst');
  heart.innerHTML = HEART;
  heart.addEventListener('animationend', () => heart.remove());
  container.append(heart);
}

// A single tap waits briefly so that a double tap can take over.
function onTaps(node, single, double) {
  let timer = null;
  node.addEventListener('click', (e) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      double(e);
    } else {
      timer = setTimeout(() => { timer = null; single(e); }, 250);
    }
  });
}

function setFav(photo, on) {
  if (!config.token) return toast('Favorilere eklemek için ayarlardan token gir');
  if (isFav(photo) === on) return;
  updateMeta((d) => setPhotoMeta(d, photo.path, { fav: on })).catch(metaFailed);
  if (on) navigator.vibrate?.(15);
  refreshFavs(photo);
}

function refreshFavs(photo) {
  const on = isFav(photo);
  document.querySelectorAll(`[data-fav-path="${CSS.escape(photo.path)}"]`).forEach((n) => n.classList.toggle('on', on));
  $('#favCount').textContent = favPhotos().length;
  if (!$('#lightbox').hidden) state.lbDirty = true;
  else if (state.route === 'home' || state.route === 'favorites' || state.favOnly) render();
  else if (state.route === 'album') {
    const album = state.albumMap.get(state.album);
    const all = state.album === '' ? state.photos.filter((p) => !p.album) : album?.photos || [];
    renderAlbumMeta(all, album, all.filter(isFav).length);
  }
}

function refreshAlbumMap() {
  const albums = albumList();
  state.albumMap = new Map(albums.map((a) => [a.name, a]));
  return albums;
}

function render() {
  const albums = refreshAlbumMap();
  document.body.dataset.view = state.route;
  for (const [id, routes] of [['homeView', ['home']], ['albumsView', ['albums']], ['exploreView', ['explore']], ['albumView', ['album', 'favorites']]]) {
    $(`#${id}`).hidden = !routes.includes(state.route);
  }
  const navKey = ({ album: 'albums', favorites: 'home' })[state.route] || state.route;
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === navKey));
  $('#fabLabel').textContent = state.route === 'album' ? 'Fotoğraf ekle' : 'Yeni albüm';

  renderSidebar(albums);
  ({ home: renderHome, albums: renderAlbums, explore: renderExplore, album: renderAlbum, favorites: renderAlbum })[state.route](albums);

  $('#count').textContent = state.photos.length || albums.length
    ? `${state.photos.length} anı · ${albums.length} albüm`
    : 'Küçük anılar için sıcak bir köşe';
}

function renderSidebar(albums) {
  const cats = new Map();
  const tagCounts = new Map();
  let uncategorized = 0;
  for (const a of albums) {
    if (a.category) cats.set(a.category, (cats.get(a.category) || 0) + 1);
    else uncategorized++;
    for (const t of a.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }

  const item = (label, value, count) => {
    const b = el('button', `side-item${state.filter.category === value ? ' active' : ''}`);
    b.type = 'button';
    b.append(el('span', '', label), el('span', 'side-count', count));
    b.addEventListener('click', () => {
      setFilter({ category: value });
      if (isMobile()) closeDrawer();
    });
    return b;
  };
  const catNames = [...cats.keys()].sort(byTr);
  $('#categoryList').replaceChildren(
    item('Tüm albümler', null, albums.length),
    ...catNames.map((c) => {
      const row = el('div', 'side-row');
      row.append(
        item(c, c, cats.get(c)),
        roundButton('get-btn', DOWNLOAD, `“${c}” temasını indir`, () => {
          if (isMobile()) closeDrawer();
          downloadZip(c, albums.filter((a) => a.category === c).flatMap((a) => a.photos));
        }),
        roundButton('del-btn', TRASH, `“${c}” temasını sil`, () => deleteCategory(c)),
      );
      return row;
    }),
    ...(uncategorized && cats.size ? [item('Temasız', '', uncategorized)] : []),
  );
  $('#categoryOptions').replaceChildren(...catNames.map((c) => Object.assign(el('option'), { value: c })));

  const tags = [...tagCounts].sort(([a, x], [b, y]) => y - x || byTr(a, b)).map(([t]) => t);
  $('#tagList').replaceChildren(...(tags.length
    ? tags.map(tagButton)
    : [el('p', 'hint', 'Henüz etiket yok. Bir albümü düzenleyip ekleyebilirsin.')]));
  $('#clearFilters').hidden = !filterActive();
  $('#favCount').textContent = favPhotos().length;
  document.querySelector('.fav-link').classList.toggle('active', state.route === 'favorites');
  renderStorage();
}

function setMeter(meter, bytes) {
  const ratio = bytes / PAGES_LIMIT;
  meter.firstElementChild.style.width = `${Math.min(100, Math.max(ratio > 0 ? 1 : 0, ratio * 100))}%`;
  meter.classList.toggle('warn', ratio >= 0.8);
}

function renderStorage() {
  const used = sizeOf(state.photos);
  $('#storageUsed').textContent = formatSize(used);
  setMeter($('#storageBar').parentElement, used);
}

async function renderStorageDetail() {
  const used = sizeOf(state.photos);
  const avg = state.photos.length ? used / state.photos.length : 0;
  const missing = missingThumbs().length;
  $('#stThumbs').textContent = missing ? `${missing} eksik` : 'Hepsi hazır';
  $('#thumbBtn').hidden = !missing;
  $('#thumbBtn').textContent = `Eksik ${missing} önizlemeyi oluştur`;
  setMeter($('#stBar').parentElement, used);
  $('#stPhotos').textContent = `${formatSize(used)} · ${state.photos.length} fotoğraf (%${((used / PAGES_LIMIT) * 100).toFixed(1)})`;
  $('#stLeft').textContent = avg
    ? `${formatSize(Math.max(0, PAGES_LIMIT - used))} · ~${Math.floor(Math.max(0, PAGES_LIMIT - used) / avg).toLocaleString('tr-TR')} fotoğraf`
    : formatSize(PAGES_LIMIT);
  $('#stHint').textContent = used / PAGES_LIMIT >= 0.8
    ? 'Yer dolmak üzere! Fotoğrafları ayrı bir repoya taşımayı düşünebilirsin.'
    : 'GitHub Pages sitesi en fazla 1 GB olabilir. Silinen fotoğraflar repo geçmişinde yer kaplamaya devam eder.';

  try {
    const { usage } = await navigator.storage.estimate();
    $('#stDevice').textContent = formatSize(usage || 0);
  } catch {
    $('#stDevice').textContent = '—';
  }
  try {
    const info = await gh(''); // GitHub reports repo size in KB, including history
    $('#stRepo').textContent = info.size != null ? formatSize(info.size * 1024) : '—';
  } catch {
    $('#stRepo').textContent = '—';
  }
}

function albumCard(a) {
  const link = el('a', 'album-card');
  link.href = albumHref(a.name);
  const cover = el('div', 'album-cover');
  if (a.cover) cover.append(thumbImg(a.cover, a.label || a.name));
  else {
    const blank = el('div', 'cover-blank');
    blank.append(Object.assign(new Image(), { src: 'sakura.svg', alt: '' }));
    cover.append(blank);
  }
  const info = el('div', 'album-info');
  info.append(
    el('h3', '', a.label || a.name),
    el('p', 'album-sub', [`${a.photos.length} fotoğraf`, a.category].filter(Boolean).join(' · ')),
  );
  if (a.tags.length) {
    const row = el('div', 'tags');
    row.append(...a.tags.map(tagButton));
    info.append(row);
  }
  link.append(cover, info);
  return link;
}

function renderHome(albums) {
  const names = albums.map((a) => a.name);
  const wanted = Math.min(HOME_PICKS, names.length);
  if (!state.picks || state.picks.length !== wanted || state.picks.some((n) => !state.albumMap.has(n))) {
    state.picks = shuffle(names).slice(0, wanted);
  }
  const paths = new Set(state.photos.map((p) => p.path));
  const albumPhotos = state.photos.filter((p) => p.album);
  if (!state.heroPaths || state.heroPaths.length !== Math.min(3, albumPhotos.length)
    || state.heroPaths.some((p) => !paths.has(p))) {
    state.heroPaths = shuffle(albumPhotos).slice(0, 3).map((p) => p.path);
  }

  $('#heroDate').textContent = todayFmt.format(new Date());
  $('#heroText').textContent ||= GREETINGS[Math.floor(Math.random() * GREETINGS.length)];
  $('#heroStats').textContent = albums.length
    ? `${albums.length} albüm ve ${state.photos.length} anı seni bekliyor.`
    : 'İlk albümünü oluşturarak başla.';
  $('#heroCollage').replaceChildren(...state.heroPaths.map((path) => thumbImg(state.photos.find((p) => p.path === path))));
  $('#heroCollage').hidden = state.heroPaths.length === 0;
  $('#shuffleBtn').hidden = albums.length < 2;
  $('#memoryBtn').hidden = albumPhotos.length === 0;

  const favs = favPhotos();
  $('#favSection').hidden = favs.length === 0;
  $('#favStrip').replaceChildren(...favs.slice(0, 12).map((p, i) => {
    const b = el('button', 'fav-thumb');
    b.type = 'button';
    b.append(thumbImg(p, p.album));
    b.addEventListener('click', () => openLightbox(i, false, favs));
    return b;
  }));

  $('#randomGrid').replaceChildren(...state.picks.map((n) => albumCard(state.albumMap.get(n))));
  $('#randomGrid').previousElementSibling.hidden = albums.length === 0;
  $('#homeEmpty').hidden = albums.length > 0;
}

function albumGrid(list) {
  const grid = el('div', 'album-grid');
  grid.append(...list.map(albumCard));
  return grid;
}

function themeSection(title, list) {
  const section = el('section', 'theme-section');
  const head = el('div', 'theme-head');
  head.append(el('h3', '', title), el('span', '', `${list.length} albüm`));
  const photos = list.flatMap((a) => a.photos);
  if (photos.length) {
    head.append(roundButton('get-btn', DOWNLOAD, `“${title}” albümlerini indir`, () => downloadZip(title, photos)));
  }
  section.append(head, albumGrid(list));
  return section;
}

function renderAlbums(albums) {
  const list = albums.filter(matchesFilter);
  // Photos outside any album (e.g. added straight to the repo) stay visible until moved.
  const unsorted = state.photos.filter((p) => !p.album);
  const loose = unsorted.length && !filterActive()
    ? [{ name: '', label: 'Albümsüz', photos: unsorted, category: '', tags: [] }]
    : [];

  let body;
  if (state.groupBy === 'theme') {
    const groups = new Map();
    for (const a of list) {
      if (!groups.has(a.category)) groups.set(a.category, []);
      groups.get(a.category).push(a);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || byTr(a, b));
    body = keys.map((k) => themeSection(k || 'Temasız', groups.get(k)));
    if (loose.length) body.push(themeSection('Albüme taşınmayı bekleyenler', loose));
  } else {
    body = list.length + loose.length ? [albumGrid([...list, ...loose])] : [];
  }
  $('#albumsBody').replaceChildren(...body);
  document.querySelectorAll('[data-group]').forEach((b) => b.classList.toggle('active', b.dataset.group === state.groupBy));
  $('#albumsEmpty').hidden = list.length + loose.length > 0;
  $('#albumsEmptyTitle').textContent = filterActive() ? 'Aramana uyan albüm yok' : 'Henüz albüm yok';
  $('#albumsEmptyText').textContent = filterActive()
    ? 'Başka bir kelime dene ya da filtreleri temizle.'
    : 'Sağ alttaki butonla ilk albümünü oluştur.';
  $('#filterSummary').textContent = filterActive() ? `${list.length} albüm bulundu` : `${albums.length} albüm`;
}

/* ---------- Explore feed ---------- */

const feedKeyOf = () => state.photos.map((p) => p.path).join('|');

function ensureFeed(force = false) {
  const key = feedKeyOf();
  if (!force && key === state.feedKey) return;
  state.feedKey = key;
  state.feed = shuffle(state.photos.filter((p) => p.album));
  state.feedShown = Math.min(FEED_BATCH, state.feed.length);
}

function postEl(photo, i) {
  const album = state.albumMap.get(photo.album);
  const post = el('article', 'post');

  const head = el('button', 'post-head');
  head.type = 'button';
  const avatar = thumbImg(album?.cover || photo);
  avatar.classList.add('avatar');
  const who = el('span', 'post-who');
  who.append(el('b', '', photo.album), el('small', '', album?.category || `${album?.photos.length || 1} fotoğraf`));
  head.append(avatar, who);
  head.addEventListener('click', () => { location.hash = albumHref(photo.album); });

  const media = el('button', 'post-media');
  media.type = 'button';
  media.setAttribute('aria-label', `${photo.album} fotoğrafını aç`);
  media.append(makeImg(photo.url, photo.album));
  onTaps(media, () => openLightbox(i, true), () => {
    burst(media);
    setFav(photo, true);
  });

  const body = el('div', 'post-body');
  const actions = el('div', 'post-actions');
  const go = el('a', 'link-btn', 'Albüme git →');
  go.href = albumHref(photo.album);
  actions.append(heartButton(photo), el('time', '', caption(photo)), go);
  body.append(actions);
  if (noteOf(photo)) body.append(el('p', 'note-text', noteOf(photo)));
  if (album?.tags.length) {
    const row = el('div', 'tags');
    row.append(...album.tags.map(tagButton));
    body.append(row);
  }

  post.append(head, media, body);
  return post;
}

function renderExplore() {
  ensureFeed();
  state.view = state.feed;
  $('#feed').replaceChildren(...state.feed.slice(0, state.feedShown).map(postEl));
  $('#exploreEmpty').hidden = state.feed.length > 0;
  $('#reshuffleBtn').hidden = state.feed.length < 2;
  updateFeedEnd();
}

function updateFeedEnd() {
  $('#feedEnd').hidden = !state.feed.length || state.feedShown < state.feed.length;
  feedObserver.unobserve($('#feedSentinel'));
  if (state.feedShown < state.feed.length) feedObserver.observe($('#feedSentinel'));
}

// Observing again after each batch re-checks the sentinel, so short feeds keep filling the screen.
const feedObserver = new IntersectionObserver((entries) => {
  if (state.route !== 'explore' || !entries.some((e) => e.isIntersecting)) return;
  const from = state.feedShown;
  state.feedShown = Math.min(state.feed.length, from + FEED_BATCH);
  $('#feed').append(...state.feed.slice(from, state.feedShown).map((p, k) => postEl(p, from + k)));
  updateFeedEnd();
}, { rootMargin: '600px 0px' });

function reshuffleFeed() {
  ensureFeed(true);
  render();
  scrollTo({ top: 0, behavior: 'smooth' });
}

/* ---------- Album page ---------- */

// Renders an album page, or "Favorilerim" on the favorites route.
function renderAlbum(albums) {
  const favRoute = state.route === 'favorites';
  const name = state.album;
  const unsorted = name === '';
  const album = favRoute ? null : albums.find((a) => a.name === name);
  const all = favRoute ? favPhotos() : unsorted ? state.photos.filter((p) => !p.album) : album?.photos || [];
  const favCount = favRoute ? 0 : all.filter(isFav).length;
  if (!favCount) state.favOnly = false;
  state.view = state.favOnly ? all.filter(isFav) : all;

  $('#albumTitle').textContent = favRoute ? 'Favorilerim' : unsorted ? 'Albümsüz' : name;
  $('#editAlbumBtn').hidden = favRoute || unsorted;
  $('#deleteAlbumBtn').hidden = favRoute || !album;
  $('#slideBtn').hidden = state.view.length < 2;
  $('#selectBtn').hidden = !state.view.length;
  $('#downloadAlbumBtn').hidden = !state.view.length;
  $('#backLink').href = favRoute ? '#/' : '#/albums';
  $('#backText').textContent = favRoute ? 'Ana sayfa' : 'Albümler';
  $('#emptyTitle').textContent = favRoute ? 'Henüz favorin yok' : 'Bu albüm henüz boş';
  $('#emptyText').textContent = favRoute
    ? 'Keşfet\'te ya da bir albümde fotoğrafa çift dokunarak favorilere ekle.'
    : 'Sağ alttaki butonla fotoğraf ekle. Bilgisayardaysan sürükleyip bırakabilir ya da yapıştırabilirsin.';
  renderAlbumMeta(all, album, favCount);

  $('#grid').replaceChildren(...state.view.map((photo, i) => {
    const card = el('button', `card${isFav(photo) ? ' on' : ''}`);
    card.type = 'button';
    card.dataset.favPath = photo.path;
    card.style.animationDelay = `${Math.min(i, 12) * 35}ms`;
    const mark = el('span', 'card-fav');
    mark.innerHTML = HEART;
    card.append(thumbImg(photo, caption(photo) || photo.album), mark);
    if (caption(photo)) card.append(el('time', '', caption(photo)));
    if (noteOf(photo)) card.append(el('p', 'card-note', noteOf(photo)));
    // While selecting, a tap picks the photo instead of opening it.
    card.addEventListener('click', (e) => {
      if (!state.selecting) return;
      e.stopImmediatePropagation();
      toggleSelected(photo.path);
    }, { capture: true });
    onTaps(card, () => openLightbox(i), () => {
      burst(card);
      setFav(photo, true);
    });
    const wrap = el('div', 'card-wrap');
    wrap.dataset.path = photo.path;
    const check = el('span', 'card-check');
    check.innerHTML = '<svg class="i" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
    wrap.append(card, check);
    return wrap;
  }));
  $('#empty').hidden = state.view.length > 0;
  updateSelection();
}

/* ---------- Multi-select ---------- */

function setSelecting(on) {
  state.selecting = on;
  state.selected.clear();
  updateSelection();
}

function toggleSelected(path) {
  if (!state.selected.delete(path)) state.selected.add(path);
  updateSelection();
}

const selectedPhotos = () => state.view.filter((p) => state.selected.has(p.path));

function updateSelection() {
  if (state.selecting && !state.view.length) state.selecting = false;
  const visible = new Set(state.view.map((p) => p.path));
  for (const path of state.selected) if (!visible.has(path)) state.selected.delete(path);
  document.body.classList.toggle('selecting', state.selecting);
  document.querySelectorAll('.card-wrap').forEach((w) => {
    const on = state.selected.has(w.dataset.path);
    w.classList.toggle('selected', on);
    if (state.selecting) w.firstElementChild.setAttribute('aria-pressed', on);
    else w.firstElementChild.removeAttribute('aria-pressed');
  });
  const n = state.selected.size;
  $('#selectBar').hidden = !state.selecting;
  $('#selectCount').textContent = n ? `${n} seçildi` : 'Fotoğraf seç';
  $('#selAll').classList.toggle('active', n > 0 && n === state.view.length);
  for (const id of ['#selMove', '#selDownload', '#selDelete']) $(id).disabled = !n;
}

$('#selectBtn').addEventListener('click', () => setSelecting(!state.selecting));
$('#selClose').addEventListener('click', () => setSelecting(false));
$('#selAll').addEventListener('click', () => {
  if (state.selected.size === state.view.length) state.selected.clear();
  else state.view.forEach((p) => state.selected.add(p.path));
  updateSelection();
});
$('#selMove').addEventListener('click', async () => { if (await movePhotos(selectedPhotos())) setSelecting(false); });
$('#selDelete').addEventListener('click', async () => { if (await deletePhotos(selectedPhotos())) setSelecting(false); });
$('#selDownload').addEventListener('click', () => downloadPhotos(selectedPhotos()));

// The line under the album title; refreshed on its own after a heart so the grid is not rebuilt.
function renderAlbumMeta(all, album, favCount) {
  const meta = [el('span', '', `${all.length} fotoğraf · ${formatSize(sizeOf(all))}`)];
  if (favCount) {
    const chip = el('button', `badge fav-filter${state.favOnly ? ' active' : ''}`);
    chip.type = 'button';
    chip.innerHTML = HEART;
    chip.append(` Favoriler (${favCount})`);
    chip.addEventListener('click', () => {
      state.favOnly = !state.favOnly;
      render();
    });
    meta.push(chip);
  }
  if (album?.category) {
    const badge = el('button', 'badge', album.category);
    badge.type = 'button';
    badge.addEventListener('click', () => setFilter({ category: album.category }));
    meta.push(badge);
  }
  if (album?.tags.length) {
    const row = el('div', 'tags');
    row.append(...album.tags.map(tagButton));
    meta.push(row);
  }
  $('#albumMeta').replaceChildren(...meta);
}

/* ---------- Album dialog ---------- */

let editing = null;
let onAlbumCreated = null;

function openAlbumDialog(name = null, onCreated = null) {
  onAlbumCreated = onCreated;
  if (!config.token) {
    toast('Albüm oluşturmak için önce ayarlardan token gir');
    return openSettings();
  }
  editing = name;
  const f = $('#albumForm').elements;
  const info = (name && state.meta[name]) || {};
  $('#albumDialogTitle').textContent = name ? 'Albümü düzenle' : 'Yeni albüm';
  f.name.value = name || '';
  f.category.value = info.category || '';
  f.tags.value = (info.tags || []).join(', ');
  renderTagSuggest();
  $('#albumDialog').showModal();
  f.name.focus();
}

function renderTagSuggest() {
  const input = $('#albumForm').elements.tags;
  const current = parseTags(input.value);
  const all = [...new Set(albumList().flatMap((a) => a.tags))].filter((t) => !current.includes(t)).sort(byTr);
  $('#tagSuggest').replaceChildren(...all.map((t) => {
    const b = el('button', 'tag', `#${t}`);
    b.type = 'button';
    b.addEventListener('click', () => {
      input.value = [...parseTags(input.value), t].join(', ');
      renderTagSuggest();
    });
    return b;
  }));
  $('#tagSuggest').previousElementSibling.hidden = all.length === 0;
}

$('#albumForm').elements.tags.addEventListener('input', renderTagSuggest);
$('#albumCancel').addEventListener('click', () => $('#albumDialog').close());
$('#albumDialog').addEventListener('close', () => {
  const done = onAlbumCreated;
  onAlbumCreated = null;
  done?.(null);
});
$('#editAlbumBtn').addEventListener('click', () => openAlbumDialog(state.album));
$('#deleteAlbumBtn').addEventListener('click', () => deleteAlbum(state.album));
$('#downloadAlbumBtn').addEventListener('click', () => downloadZip($('#albumTitle').textContent, state.view));

$('#albumForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const from = editing;
  const name = f.name.value === from ? from : cleanName(f.name.value);
  if (!name) return toast('Geçerli bir albüm adı yaz');
  if (albumList().some((a) => a.name !== from && norm(a.name) === norm(name))) return toast('Bu isimde bir albüm zaten var');
  const info = { category: f.category.value.trim().slice(0, 30), tags: parseTags(f.tags.value) };
  const submit = e.target.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    if (from && from !== name) {
      if (!await renameAlbum(from, name, info)) return;
      $('#albumDialog').close();
      location.replace(albumHref(name));
      toast(`Albümün adı “${name}” oldu`);
      return;
    }
    await updateMeta((d) => setAlbumMeta(d, name, info), { delay: 0 });
    const done = onAlbumCreated;
    onAlbumCreated = null;
    $('#albumDialog').close();
    toast(editing ? 'Albüm güncellendi' : `“${name}” oluşturuldu`);
    if (done) {
      render();
      done(name);
    } else if (editing) render();
    else location.hash = albumHref(name);
  } catch (err) {
    metaFailed(err);
  } finally {
    submit.disabled = false;
  }
});

/* ---------- Upload ---------- */

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Görsel okunamadı')); };
    img.src = url;
  });
}

async function prepare(file) {
  if (file.type === 'image/gif') return { blob: file, ext: 'gif' };
  const img = await loadImage(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', QUALITY));
  if (!blob) throw new Error('Görsel sıkıştırılamadı');
  return { blob, ext: 'jpg' };
}

const toBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/* ---------- Previews ---------- */

// An SVG wrapper is plain text, so many previews fit into a single commit.
async function makeThumb(blob) {
  const img = await loadImage(blob);
  const scale = Math.min(1, THUMB_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const encode = (type) => new Promise((r) => canvas.toBlob(r, type, THUMB_QUALITY));
  let small = await encode('image/webp');
  if (small?.type !== 'image/webp') small = await encode('image/jpeg'); // Safari cannot write WebP
  if (!small) throw new Error('Önizleme oluşturulamadı');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<image width="${w}" height="${h}" href="data:${small.type};base64,${await toBase64(small)}"/></svg>`;
}

// thumbs: [[sha, svg], ...]
async function saveThumbs(thumbs) {
  if (!thumbs.length) return;
  await commitFiles(`Add ${thumbs.length} previews`, (files) => [...new Map(thumbs)]
    .filter(([sha]) => !files.has(`${sha}.svg`))
    .map(([sha, content]) => ({ path: `${sha}.svg`, mode: '100644', type: 'blob', content })), THUMB_BRANCH);
  for (const [sha] of thumbs) state.thumbs.add(sha);
  saveCache();
}

const missingThumbs = () => [...new Map(state.photos.filter((p) => !state.thumbs.has(p.sha)).map((p) => [p.sha, p])).values()];

// Reads a photo without filling the device cache; the site's own copy avoids raw.githubusercontent limits.
async function readPhoto(photo) {
  const cached = 'caches' in window && await (await caches.open(IMG_CACHE)).match(photo.url, { ignoreVary: true });
  if (cached) return cached.blob();
  for (const url of [new URL(encodePath(photo.path), location.origin + location.pathname).href, photo.url]) {
    const res = await fetch(url, { cache: 'no-store' }).catch(() => null);
    if (res?.ok) return res.blob();
  }
  throw new Error('Fotoğraf okunamadı');
}

const keepAwake = () => navigator.wakeLock?.request('screen').catch(() => null);

function buildThumbs() {
  if (!config.token) return toast('Önizleme oluşturmak için token gir');
  if (isBusy()) return;
  $('#settings').close();
  uploadChain = uploadChain.then(runThumbs);
}

// Saves after every batch, so an interrupted run continues where it stopped.
async function runThumbs() {
  const todo = missingThumbs();
  let done = 0;
  let failed = 0;
  state.uploading = true;
  $('#queue').hidden = false;
  const progress = () => {
    $('#queueText').textContent = `Önizlemeler hazırlanıyor… ${done} / ${todo.length} (sayfayı kapatma)`;
    $('#queueBar').style.width = `${(done / todo.length) * 100}%`;
  };
  progress();
  const lock = await keepAwake();
  try {
    for (let i = 0; i < todo.length; i += THUMB_BATCH) {
      const batch = todo.slice(i, i + THUMB_BATCH);
      const thumbs = [];
      const worker = async () => {
        for (let p = batch.shift(); p; p = batch.shift()) {
          try {
            thumbs.push([p.sha, await makeThumb(await readPhoto(p))]);
          } catch (e) {
            console.error(p.path, e);
            failed++;
          }
          done++;
          progress();
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      await saveThumbs(thumbs);
    }
    toast(failed ? `Bitti, ${failed} fotoğrafın önizlemesi oluşturulamadı` : 'Önizlemeler hazır');
  } catch (e) {
    toast(`Önizlemeler yarıda kaldı: ${errorText(e)}`);
  } finally {
    lock?.release().catch(() => {});
    $('#queue').hidden = true;
    state.uploading = false;
    render();
  }
}

/* ---------- Album picker ---------- */

let pickResolve = null;

function finishPick(value) {
  const resolve = pickResolve;
  pickResolve = null;
  if ($('#pickDialog').open) $('#pickDialog').close();
  resolve?.(value);
}

// Resolves with the chosen album name, or null when cancelled.
function pickAlbum(title, exclude = null) {
  finishPick(null);
  return new Promise((resolve) => {
    pickResolve = resolve;
    $('#pickTitle').textContent = title;
    const items = albumList().filter((a) => a.name !== exclude).map((a) => {
      const b = el('button', 'pick-item');
      b.type = 'button';
      if (a.cover) b.append(Object.assign(thumbImg(a.cover), { loading: 'eager' }));
      else b.append(el('span', 'pick-blank', '·'));
      const text = el('span');
      text.append(el('b', '', a.name), el('small', '', [`${a.photos.length} fotoğraf`, a.category].filter(Boolean).join(' · ')));
      b.append(text);
      b.addEventListener('click', () => finishPick(a.name));
      return b;
    });
    const add = el('button', 'pick-item new');
    add.type = 'button';
    add.append(el('span', 'pick-blank', '+'), el('span', '', 'Yeni albüm oluştur'));
    add.addEventListener('click', () => {
      const resolveNew = pickResolve;
      pickResolve = null;
      $('#pickDialog').close();
      openAlbumDialog(null, resolveNew);
    });
    $('#pickList').replaceChildren(...items, add);
    $('#pickDialog').showModal();
  });
}

$('#pickCancel').addEventListener('click', () => finishPick(null));
$('#pickDialog').addEventListener('close', () => finishPick(null));

async function uploadFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('image/') || IMAGE_RE.test(f.name));
  if (!files.length) return;
  if (state.busy) return toast('Önce süren işlemin bitmesini bekle');
  if (!config.token) {
    toast('Yüklemek için önce ayarlardan token gir');
    return openSettings();
  }
  // Every photo belongs to an album: outside an album page, ask which one.
  let album = state.route === 'album' && state.album ? state.album : null;
  if (!album) {
    album = await pickAlbum(`${files.length} fotoğraf hangi albüme eklensin?`);
    if (!album) return;
    if (location.hash !== albumHref(album)) location.hash = albumHref(album);
  }
  uploadChain = uploadChain.then(() => runUpload(files, album));
}

async function runUpload(files, album) {
  state.uploading = true;
  $('#queue').hidden = false;
  const dir = `${PHOTO_DIR}/${album}`;
  let ok = 0;
  const thumbs = [];
  for (const [i, file] of files.entries()) {
    $('#queueText').textContent = `${album} · Yükleniyor… ${i + 1} / ${files.length}`;
    $('#queueBar').style.width = `${(i / files.length) * 100}%`;
    try {
      const { blob, ext } = await prepare(file);
      const name = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
      const res = await putPhoto(`${dir}/${name}`, await toBase64(blob));
      state.photos.unshift(toPhoto(res.content));
      await makeThumb(blob).then((svg) => thumbs.push([res.content.sha, svg]), console.error);
      saveCache();
      render();
      ok++;
    } catch (e) {
      console.error(e);
      toast(`${file.name}: ${errorText(e)}`);
    }
  }
  $('#queueBar').style.width = '100%';
  // A missing preview is harmless (the full photo is shown) and can be created later from the settings.
  $('#queueText').textContent = 'Önizlemeler kaydediliyor…';
  for (let i = 0; i < thumbs.length; i += THUMB_BATCH) await saveThumbs(thumbs.slice(i, i + THUMB_BATCH)).catch(console.error);
  $('#queue').hidden = true;
  state.uploading = false;
  if (ok) toast(`${ok} fotoğraf eklendi`);
}

async function consumeShared() {
  if (!new URLSearchParams(location.search).has('shared') || !('caches' in window)) return;
  history.replaceState(null, '', location.pathname + location.hash);
  const cache = await caches.open(SHARE_CACHE);
  const files = await Promise.all((await cache.keys()).map(async (req) => {
    const res = await cache.match(req);
    const blob = await res.blob();
    return new File([blob], decodeURIComponent(res.headers.get('x-name') || 'photo'), { type: blob.type });
  }));
  await caches.delete(SHARE_CACHE);
  uploadFiles(files);
}

/* ---------- Lightbox ---------- */

// `list` replaces the photos to browse (e.g. favorites on the home page).
function openLightbox(i, showInfo = state.showInfo, list = null) {
  if (list) state.view = list;
  state.index = i;
  state.showInfo = showInfo;
  showCurrent();
  $('#lightbox').hidden = false;
  document.body.classList.add('no-scroll');
  history.pushState({ lightbox: true }, '');
}

function hideLightbox() {
  $('#lightbox').hidden = true;
  $('#lightbox').classList.remove('memory');
  document.body.classList.remove('no-scroll');
  state.index = -1;
  resetZoom();
  if (state.lbDirty) {
    state.lbDirty = false;
    render();
  }
}

function showMemory() {
  const pool = shuffle(state.photos.filter((p) => p.album));
  if (!pool.length) return;
  openLightbox(0, true, pool);
  const lb = $('#lightbox');
  lb.classList.remove('memory');
  void lb.offsetWidth; // restart the animation
  lb.classList.add('memory');
  toast(`✨ ${pool[0].album} albümünden bir anı`);
}

function closeLightbox(fromPop = false) {
  if ($('#lightbox').hidden) return;
  hideLightbox();
  if (!fromPop && history.state?.lightbox) history.back();
}

// Navigates from the open lightbox, replacing its history entry so Back skips it.
function leaveLightboxTo(hash) {
  hideLightbox();
  if (history.state?.lightbox) history.replaceState(null, '', hash);
  else history.pushState(null, '', hash);
  readRoute();
  render();
  scrollTo(0, 0);
}

function showCurrent() {
  const p = state.view[state.index];
  const img = $('#lbImg');
  const setDims = () => {
    if (img.src === p.url && img.naturalWidth) $('#lbDims').textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
  };
  $('#lbDims').textContent = '—';
  resetZoom();
  img.onload = setDims;
  img.src = p.url;
  img.alt = caption(p) || p.album;
  if (img.complete) setDims();
  $('#lbCaption').textContent = [caption(p), `${state.index + 1} / ${state.view.length}`].filter(Boolean).join(' · ');

  const album = state.albumMap.get(p.album);
  $('#lbAlbumName').textContent = p.album || 'Albümsüz';
  $('#lbAlbumCover').src = thumbUrl(album?.cover || p);
  $('#lbFav').dataset.favPath = p.path;
  $('#lbFav').classList.toggle('on', isFav(p));
  const isCover = album?.cover?.path === p.path;
  $('#lbCover').hidden = !p.album;
  $('#lbCover').disabled = isCover;
  $('#lbCover').textContent = isCover ? '✓ Albüm kapağı' : 'Kapak yap';
  renderNote(p);
  $('#lbCategory').textContent = album?.category || '—';
  $('#lbDate').textContent = stamp(p) ? fullDateFmt.format(stamp(p)) : 'Bilinmiyor';
  $('#lbSize').textContent = p.size ? formatSize(p.size) : '—';
  $('#lbFile').textContent = p.name;
  $('#lbTags').replaceChildren(...(album?.tags || []).map((t) => {
    const b = el('button', 'tag', `#${t}`);
    b.type = 'button';
    b.addEventListener('click', () => {
      state.filter = { q: '', category: null, tags: new Set([t]) };
      $('#search').value = '';
      leaveLightboxTo('#/albums');
    });
    return b;
  }));
  $('#lbGoAlbum').hidden = state.route === 'album';
  applyInfo();
}

function renderNote(p) {
  const note = noteOf(p);
  $('#lbNoteText').textContent = note || 'Henüz not yok.';
  $('#lbNoteText').classList.toggle('empty', !note);
  $('#lbNoteEdit').textContent = note ? 'Notu düzenle' : 'Not ekle';
  setNoteEditing(false);
}

function setNoteEditing(on) {
  for (const id of ['#lbNoteInput', '#lbNoteSave', '#lbNoteCancel']) $(id).hidden = !on;
  $('#lbNoteText').hidden = on;
  $('#lbNoteEdit').hidden = on;
  if (on) {
    $('#lbNoteInput').value = noteOf(state.view[state.index]);
    $('#lbNoteInput').focus();
  }
}

function saveNote() {
  const p = state.view[state.index];
  const note = $('#lbNoteInput').value.trim().slice(0, 300);
  updateMeta((d) => setPhotoMeta(d, p.path, { note })).catch(metaFailed);
  state.lbDirty = true;
  renderNote(p);
  toast(note ? 'Not kaydedildi' : 'Not silindi');
}

function makeCover() {
  const p = state.view[state.index];
  updateMeta((d) => setAlbumMeta(d, p.album, { cover: p.path })).catch(metaFailed);
  state.lbDirty = true;
  refreshAlbumMap();
  showCurrent();
  toast(`“${p.album}” albümünün kapağı güncellendi`);
}

function applyInfo() {
  $('#lbInfo').hidden = !state.showInfo;
  $('#lightbox').classList.toggle('info-open', state.showInfo);
  $('#lbInfoBtn').classList.toggle('active', state.showInfo);
}

function goToCurrentAlbum() {
  const p = state.view[state.index];
  leaveLightboxTo(albumHref(p.album));
}

function step(delta) {
  const n = state.view.length;
  if (n < 2 || state.index < 0) return;
  state.index = (state.index + delta + n) % n;
  showCurrent();
}

function save(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Builds an uncompressed zip (photos are already compressed). No zip64: a gallery stays under 1 GB.
function zipWriter() {
  const parts = [];
  const central = [];
  let offset = 0;
  const record = (signature, fields, name) => {
    const bytes = new Uint8Array(4 + fields.reduce((n, [size]) => n + size, 0) + name.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, signature, true);
    let at = 4;
    for (const [size, value] of fields) {
      if (size === 2) view.setUint16(at, value, true);
      else view.setUint32(at, value, true);
      at += size;
    }
    bytes.set(name, at);
    return bytes;
  };
  return {
    async add(path, blob, date) {
      const name = new TextEncoder().encode(path);
      const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
      const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
      const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
      // version, UTF-8 names, stored, time, date, crc, sizes, name length, extra length
      const common = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, day], [4, crc], [4, blob.size], [4, blob.size], [2, name.length], [2, 0]];
      const header = record(0x04034b50, common, name);
      central.push(record(0x02014b50, [[2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]], name));
      parts.push(header, blob);
      offset += header.length + blob.size;
    },
    finish() {
      const size = central.reduce((n, c) => n + c.length, 0);
      const end = record(0x06054b50, [[2, 0], [2, 0], [2, central.length], [2, central.length], [4, size], [4, offset], [2, 0]], []);
      return new Blob([...parts, ...central, end], { type: 'application/zip' });
    },
  };
}

const ZIP_CONFIRM = 100 * 1048576; // ask before downloads larger than this

function downloadZip(title, photos) {
  if (!photos.length) return toast('İndirilecek fotoğraf yok');
  if (isBusy()) return;
  const size = sizeOf(photos);
  if (size > ZIP_CONFIRM && !confirm(`“${title}”: ${photos.length} fotoğraf, ${formatSize(size)} indirilsin mi?`)) return;
  toast(`${photos.length} fotoğraf hazırlanıyor…`);
  uploadChain = uploadChain.then(() => runZip(title, [...photos]));
}

// Photos from several albums are put in one folder per album.
async function runZip(title, photos) {
  const safe = (name) => name.replace(/[<>:"/\\|?*]/g, '_');
  const folders = new Set(photos.map((p) => p.album)).size > 1;
  const zip = zipWriter();
  const taken = new Set();
  const queue = [...photos];
  let done = 0;
  let failed = 0;
  state.uploading = true;
  $('#queue').hidden = false;
  const progress = () => {
    $('#queueText').textContent = `${title} · İndiriliyor… ${done} / ${photos.length} (sayfayı kapatma)`;
    $('#queueBar').style.width = `${(done / photos.length) * 100}%`;
  };
  progress();
  const lock = await keepAwake();
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      try {
        const blob = await readPhoto(p);
        const path = freePath(`${folders ? `${safe(p.album || 'Albümsüz')}/` : ''}${safe(p.name)}`, taken);
        taken.add(path);
        await zip.add(path, blob, new Date(stamp(p) || Date.now()));
      } catch (e) {
        console.error(p.path, e);
        failed++;
      }
      done++;
      progress();
    }
  };
  try {
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (failed === photos.length) return toast('İndirilemedi');
    save(new File([zip.finish()], `${safe(title)}.zip`, { type: 'application/zip' }));
    toast(failed ? `İndirildi, ${failed} fotoğraf alınamadı` : `“${title}” indirildi`);
  } catch (e) {
    console.error(e);
    toast('İndirilemedi');
  } finally {
    lock?.release().catch(() => {});
    $('#queue').hidden = true;
    state.uploading = false;
  }
}

// Phones get the share sheet (save to gallery), computers get plain downloads.
async function downloadPhotos(photos) {
  const read = async (p) => {
    const blob = await (await fetch(p.url)).blob();
    return new File([blob], p.name, { type: blob.type });
  };
  try {
    if (photos.length > 1) toast(`${photos.length} fotoğraf hazırlanıyor…`);
    if (matchMedia('(hover: none)').matches && navigator.canShare) {
      const files = [];
      for (const p of photos) files.push(await read(p));
      if (navigator.canShare({ files })) {
        try {
          return await navigator.share({ files });
        } catch (e) {
          if (e.name === 'AbortError') return;
        }
      }
      for (const file of files) { save(file); await sleep(300); }
      return;
    }
    for (const p of photos) { save(await read(p)); await sleep(300); }
  } catch {
    toast('İndirilemedi');
  }
}

function dropCachedImages(photos) {
  if (!('caches' in window)) return;
  caches.open(IMG_CACHE).then((c) => Promise.all(photos.map((p) => c.delete(p.url)))).catch(() => {});
}

function isBusy() {
  if (!state.uploading && !state.busy) return false;
  toast('Önce süren işlemin bitmesini bekle');
  return true;
}

// Resolves to true when the change was saved.
async function runExclusive(action) {
  if (isBusy()) return false;
  state.busy = true;
  try {
    await action();
    return true;
  } catch (e) {
    console.error(e);
    toast(errorText(e));
    return false;
  } finally {
    state.busy = false;
  }
}

// Commits many file changes at once; one request per file would hit GitHub's rate limits.
// build(files, head) gets the current files (path -> { sha }) and returns the tree entries to change.
async function commitFiles(message, build, branch = config.branch) {
  const ref = `heads/${encodePath(branch)}`;
  const send = (method, path, body) => gh(path, { method, body: JSON.stringify(body) });
  for (let attempt = 0; ; attempt++) {
    try {
      const head = await gh(`/git/ref/${ref}`).then((r) => r.object.sha, (e) => {
        if (e.status === 404 && branch === THUMB_BRANCH) return null; // created by the first preview
        throw e;
      });
      const base = head && (await gh(`/git/commits/${head}`)).tree.sha;
      const files = base ? (await gh(`/git/trees/${base}?recursive=1`)).tree.filter((i) => i.type === 'blob') : [];
      const entries = await build(new Map(files.map((i) => [i.path, i])), head);
      if (!entries.length) return;
      const tree = await send('POST', '/git/trees', { ...(base && { base_tree: base }), tree: entries });
      const commit = await send('POST', '/git/commits', { message, tree: tree.sha, parents: head ? [head] : [] });
      if (head) await send('PATCH', `/git/refs/${ref}`, { sha: commit.sha });
      else await send('POST', '/git/refs', { ref: `refs/${ref}`, sha: commit.sha });
      return;
    } catch (e) {
      // The branch moved in the meantime: start over from the new head.
      if (![409, 422].includes(e.status) || attempt >= 2) throw e;
      await sleep(600);
    }
  }
}

function freePath(path, taken) {
  const [, stem, ext] = path.match(/^(.*?)(\.[^./]*)?$/);
  let free = path;
  for (let n = 2; taken.has(free); n++) free = `${stem}-${n}${ext || ''}`;
  return free;
}

// Moves or deletes photos and updates albums.json in the same commit, so they can never disagree.
// pick(files) lists the paths, targetOf(path) gives the new path (null deletes), editMeta changes albums.json.
async function relocate(message, pick, targetOf, editMeta) {
  await flushMeta();
  let moves;
  let data;
  await commitFiles(message, async (files, head) => {
    moves = new Map();
    const taken = new Set(files.keys());
    const entries = [];
    const put = (path, rest) => entries.push({ path, mode: '100644', type: 'blob', ...rest });
    for (const path of pick(files)) {
      const file = files.get(path);
      const wanted = file && targetOf(path);
      const to = wanted ? freePath(wanted, taken) : null;
      moves.set(path, to);
      if (!file) continue; // already gone, e.g. deleted on another device
      if (to) {
        taken.add(to);
        put(to, { sha: file.sha });
      }
      put(path, { sha: null });
    }
    ({ data } = await fetchMeta(head));
    const before = JSON.stringify(data);
    editMeta?.(data);
    for (const [from, to] of moves) {
      if (!data.photos?.[from]) continue;
      if (to) data.photos[to] = data.photos[from];
      delete data.photos[from];
    }
    for (const [name, info] of Object.entries(data.albums || {})) {
      if (!moves.has(info.cover)) continue;
      const to = moves.get(info.cover);
      if (to?.startsWith(`${PHOTO_DIR}/${name}/`)) info.cover = to;
      else delete info.cover;
    }
    if (JSON.stringify(data) !== before) put(META_PATH, { content: `${JSON.stringify(data, null, 2)}\n` });
    return entries;
  });
  applyMoves(moves);
  applyMetaData(data);
}

function applyMoves(moves) {
  const old = state.photos.filter((p) => moves.has(p.path));
  // Keep an up-to-date explore order stable instead of reshuffling under the open lightbox.
  const feedFresh = state.feedKey === feedKeyOf();
  const swap = (list) => list.flatMap((p) => {
    if (!moves.has(p.path)) return [p];
    const to = moves.get(p.path);
    return to ? [toPhoto({ ...p, path: to })] : [];
  });
  state.feedShown -= state.feed.slice(0, state.feedShown).filter((p) => moves.has(p.path) && !moves.get(p.path)).length;
  state.photos = swap(state.photos);
  state.view = swap(state.view);
  state.feed = swap(state.feed);
  if (feedFresh) state.feedKey = feedKeyOf();
  dropCachedImages(old);

  const used = new Set(state.photos.map((p) => p.sha));
  const orphans = new Set(old.map((p) => p.sha).filter((sha) => !used.has(sha) && state.thumbs.has(sha)));
  if (!orphans.size) return;
  dropCachedImages([...orphans].map((sha) => ({ url: thumbUrl({ sha }) })));
  commitFiles(`Delete ${orphans.size} previews`, (files) => [...orphans].map((sha) => `${sha}.svg`)
    .filter((path) => files.has(path))
    .map((path) => ({ path, mode: '100644', type: 'blob', sha: null })), THUMB_BRANCH)
    .then(() => { orphans.forEach((sha) => state.thumbs.delete(sha)); saveCache(); })
    .catch(console.error);
}

async function deletePhotos(photos) {
  if (!photos.length) return false;
  if (!config.token) return toast('Silmek için ayarlardan token gir');
  if (!confirm(photos.length > 1 ? `${photos.length} fotoğraf kalıcı olarak silinsin mi?` : 'Bu fotoğraf silinsin mi?')) return false;
  const paths = photos.map((p) => p.path);
  toast('Siliniyor…');
  return runExclusive(async () => {
    await relocate(paths.length > 1 ? `Delete ${paths.length} photos` : `Delete ${paths[0]}`, () => paths, () => null);
    render();
    syncLightbox();
    toast(paths.length > 1 ? `${paths.length} fotoğraf silindi` : 'Silindi');
  });
}

async function movePhotos(photos) {
  if (!photos.length) return false;
  if (!config.token) return toast('Taşımak için ayarlardan token gir');
  const many = photos.length > 1;
  const sameAlbum = photos.every((p) => p.album === photos[0].album);
  const target = await pickAlbum(many ? `${photos.length} fotoğraf hangi albüme taşınsın?` : 'Hangi albüme taşınsın?', sameAlbum ? photos[0].album : null);
  if (!target) return false;
  const paths = photos.filter((p) => p.album !== target).map((p) => p.path);
  toast('Taşınıyor…');
  return runExclusive(async () => {
    await relocate(many ? `Move ${paths.length} photos to ${target}` : `Move ${paths[0]} to ${target}`,
      () => paths, (path) => `${PHOTO_DIR}/${target}/${path.split('/').at(-1)}`);
    render();
    syncLightbox();
    toast(many ? `${paths.length} fotoğraf “${target}” albümüne taşındı` : `“${target}” albümüne taşındı`);
  });
}

function renameAlbum(from, to, info) {
  const dir = `${PHOTO_DIR}/${from}/`;
  toast('Albümün adı değiştiriliyor…');
  return runExclusive(() => relocate(`Rename album ${from} to ${to}`,
    (files) => [...files.keys()].filter((path) => path.startsWith(dir)),
    (path) => `${PHOTO_DIR}/${to}/${path.slice(dir.length)}`,
    (d) => {
      setAlbumMeta(d, to, { ...d.albums?.[from], ...info });
      delete d.albums[from];
    }));
}

async function deleteAlbum(name) {
  if (!config.token) return toast('Silmek için ayarlardan token gir');
  const paths = state.photos.filter((p) => p.album === name).map((p) => p.path);
  const what = paths.length ? `“${name}” albümü ve içindeki ${paths.length} fotoğraf` : `“${name}” albümü`;
  if (!confirm(`${what} kalıcı olarak silinsin mi?`)) return;
  toast('Albüm siliniyor…');
  await runExclusive(async () => {
    await relocate(`Delete album ${name}`, () => paths, () => null, (d) => { delete d.albums?.[name]; });
    if (state.route === 'album' && state.album === name) location.replace('#/albums');
    else render();
    toast(`“${name}” silindi`);
  });
}

// Only the theme is removed; its albums and photos stay.
function deleteCategory(category) {
  if (!config.token) return toast('Silmek için ayarlardan token gir');
  const count = albumList().filter((a) => a.category === category).length;
  if (!confirm(`“${category}” teması silinsin mi?\n${count} albüm temasız kalacak, fotoğraflar silinmeyecek.`)) return;
  updateMeta((d) => {
    for (const info of Object.values(d.albums || {})) if (info.category === category) info.category = '';
  }, { delay: 0 }).then(() => toast(`“${category}” teması silindi`), metaFailed);
  if (state.filter.category === category) state.filter.category = null;
  render();
}

function syncLightbox() {
  if ($('#lightbox').hidden) return;
  if (!state.view.length) closeLightbox();
  else {
    state.index = Math.min(state.index, state.view.length - 1);
    showCurrent();
  }
}

/* ---------- Settings ---------- */

function openSettings() {
  const f = $('#settingsForm').elements;
  f.owner.value = config.owner;
  f.repo.value = config.repo;
  f.branch.value = config.branch;
  f.token.value = config.token;
  $('#settings').showModal();
  renderStorageDetail();
}

$('#storageMore').addEventListener('click', openSettings);
$('#thumbBtn').addEventListener('click', buildThumbs);

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  config = {
    owner: f.owner.value.trim(),
    repo: f.repo.value.trim(),
    branch: f.branch.value.trim() || 'main',
    token: f.token.value.trim(),
  };
  localStorage.setItem('lg-config', JSON.stringify(config));
  $('#settings').close();
  try {
    const info = await gh('');
    toast(config.token && !info.permissions?.push ? 'Token bu repoya yazamıyor' : 'Bağlantı tamam');
  } catch (err) {
    toast(errorText(err));
  }
  loadPhotos();
});

/* ---------- UI helpers & events ---------- */

let toastTimer;
function toast(msg) {
  const node = $('#toast');
  node.textContent = msg;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 3200);
}

function openDrawer() {
  if (state.route !== 'albums' && state.route !== 'album') location.hash = '#/albums';
  $('#sidebar').classList.add('open');
  $('#scrim').hidden = false;
}

function closeDrawer() {
  $('#sidebar').classList.remove('open');
  $('#scrim').hidden = true;
}

$('#menuBtn').addEventListener('click', openDrawer);
$('#scrim').addEventListener('click', closeDrawer);
$('#search').addEventListener('input', (e) => setFilter({ q: e.target.value }));
$('#search').addEventListener('keydown', (e) => { if (e.key === 'Enter' && isMobile()) closeDrawer(); });
$('#clearFilters').addEventListener('click', () => {
  $('#search').value = '';
  setFilter({ q: '', category: null, tags: new Set() });
});

$('#memoryBtn').addEventListener('click', showMemory);
$('#lbImg').addEventListener('animationend', () => $('#lightbox').classList.remove('memory'));
$('#shuffleBtn').addEventListener('click', () => {
  state.picks = null;
  state.heroPaths = null;
  render();
});
$('#reshuffleBtn').addEventListener('click', reshuffleFeed);
$('#feedAgain').addEventListener('click', reshuffleFeed);

window.addEventListener('hashchange', () => {
  readRoute();
  state.favOnly = false;
  state.selecting = false;
  closeLightbox(true);
  closeSlideshow(true);
  updateSelection();
  render();
  scrollTo(0, 0);
});

$('#addBtn').addEventListener('click', () => (state.route === 'album' ? $('#fileInput').click() : openAlbumDialog()));
$('#fileInput').addEventListener('change', (e) => {
  uploadFiles(e.target.files);
  e.target.value = '';
});
$('#refreshBtn').addEventListener('click', loadPhotos);
$('#settingsBtn').addEventListener('click', openSettings);
$('#settingsCancel').addEventListener('click', () => $('#settings').close());

$('#lbClose').addEventListener('click', () => closeLightbox());
$('#lbPrev').addEventListener('click', () => step(-1));
$('#lbNext').addEventListener('click', () => step(1));
$('#lbDownload').addEventListener('click', () => downloadPhotos([state.view[state.index]]));
$('#lbDelete').addEventListener('click', () => deletePhotos([state.view[state.index]]));
$('#lbMove').addEventListener('click', () => movePhotos([state.view[state.index]]));
document.querySelectorAll('[data-group]').forEach((b) => b.addEventListener('click', () => {
  state.groupBy = b.dataset.group;
  try { localStorage.setItem('lg-group', JSON.stringify(state.groupBy)); } catch {}
  render();
}));
$('#lbInfoBtn').addEventListener('click', () => {
  state.showInfo = !state.showInfo;
  applyInfo();
});
$('#lbGoAlbum').addEventListener('click', goToCurrentAlbum);
$('#lbAlbumLink').addEventListener('click', goToCurrentAlbum);
$('#lbFav').addEventListener('click', () => {
  const p = state.view[state.index];
  setFav(p, !isFav(p));
});
$('#lbNoteEdit').addEventListener('click', () => (config.token ? setNoteEditing(true) : toast('Not eklemek için ayarlardan token gir')));
$('#lbNoteCancel').addEventListener('click', () => setNoteEditing(false));
$('#lbNoteSave').addEventListener('click', saveNote);
$('#lbCover').addEventListener('click', () => (config.token ? makeCover() : toast('Kapak seçmek için ayarlardan token gir')));
window.addEventListener('popstate', () => { closeLightbox(true); closeSlideshow(true); });
// Save pending hearts/notes before the app goes to the background.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushMeta(); });

/* ---------- Lightbox gestures: pinch / double-tap zoom, pan, swipe ---------- */

const zoom = { s: 1, x: 0, y: 0 };
const pointers = new Map();
let gesture = null;
let lastTap = { t: 0, x: 0, y: 0 };

function applyZoom(animate = false) {
  const img = $('#lbImg');
  img.classList.toggle('animating', animate);
  img.style.transform = zoom.s === 1 && !zoom.x && !zoom.y ? '' : `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
  $('#lightbox').classList.toggle('zoomed', zoom.s > 1);
}

function resetZoom(animate = false) {
  Object.assign(zoom, { s: 1, x: 0, y: 0 });
  $('#lightbox').style.removeProperty('--lb-alpha');
  applyZoom(animate);
}

function imgCenter() {
  const r = $('#lbImg').getBoundingClientRect();
  return { x: r.left + r.width / 2 - zoom.x, y: r.top + r.height / 2 - zoom.y };
}

// Scales to `s` while keeping the screen point (px, py) under the finger.
function zoomTo(s, px, py, base = { ...zoom }, center = imgCenter()) {
  s = Math.max(1, Math.min(4, s));
  zoom.x = s === 1 ? 0 : px - center.x - ((px - center.x - base.x) * s) / base.s;
  zoom.y = s === 1 ? 0 : py - center.y - ((py - center.y - base.y) * s) / base.s;
  zoom.s = s;
}

function clampZoom() {
  const img = $('#lbImg');
  const mx = (img.offsetWidth * (zoom.s - 1)) / 2;
  const my = (img.offsetHeight * (zoom.s - 1)) / 2;
  zoom.x = Math.max(-mx, Math.min(mx, zoom.x));
  zoom.y = Math.max(-my, Math.min(my, zoom.y));
}

const stage = $('#lbStage');

stage.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  try { stage.setPointerCapture(e.pointerId); } catch {}
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const pts = [...pointers.values()];
  if (pts.length === 2) {
    const [a, b] = pts;
    gesture = {
      type: 'pinch',
      dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      base: { ...zoom },
      center: imgCenter(),
    };
  } else if (pts.length === 1) {
    gesture = { type: 'drag', sx: e.clientX, sy: e.clientY, base: { ...zoom }, axis: null, moved: false, onImg: e.target === $('#lbImg') };
  }
});

stage.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId) || !gesture) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture.type === 'pinch') {
    if (pointers.size < 2) return;
    const [a, b] = [...pointers.values()];
    zoomTo(gesture.base.s * (Math.hypot(a.x - b.x, a.y - b.y) / gesture.dist), gesture.mid.x, gesture.mid.y, gesture.base, gesture.center);
    zoom.x += (a.x + b.x) / 2 - gesture.mid.x;
    zoom.y += (a.y + b.y) / 2 - gesture.mid.y;
    applyZoom();
    return;
  }
  const dx = e.clientX - gesture.sx;
  const dy = e.clientY - gesture.sy;
  if (!gesture.moved && Math.hypot(dx, dy) < 8) return;
  gesture.moved = true;
  if (zoom.s > 1) {
    zoom.x = gesture.base.x + dx;
    zoom.y = gesture.base.y + dy;
  } else {
    gesture.axis ||= Math.abs(dy) > Math.abs(dx) ? 'y' : 'x';
    if (gesture.axis === 'y') {
      // Pull down to close: the photo follows the finger and the backdrop fades.
      zoom.y = Math.max(0, dy);
      $('#lightbox').style.setProperty('--lb-alpha', String(Math.max(0.2, 0.96 - zoom.y / 450)));
    } else {
      zoom.x = dx * 0.5;
    }
  }
  applyZoom();
});

function endPointer(e) {
  if (!pointers.delete(e.pointerId) || !gesture) return;
  if (gesture.type === 'pinch') {
    if (zoom.s < 1.05) resetZoom(true);
    else {
      clampZoom();
      applyZoom(true);
    }
    const rest = [...pointers.values()][0];
    gesture = rest ? { type: 'drag', sx: rest.x, sy: rest.y, base: { ...zoom }, axis: null, moved: true } : null;
    return;
  }
  if (pointers.size) return;
  const g = gesture;
  gesture = null;
  const dx = e.clientX - g.sx;
  const dy = e.clientY - g.sy;
  if (!g.moved) return handleTap(e, g);
  if (zoom.s > 1) {
    clampZoom();
    applyZoom(true);
  } else if (g.axis === 'y' && dy > 110) closeLightbox();
  else if (g.axis === 'x' && Math.abs(dx) > 60) step(dx < 0 ? 1 : -1);
  else resetZoom(true);
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

function handleTap(e, g) {
  const now = Date.now();
  const double = now - lastTap.t < 300 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40;
  lastTap = double ? { t: 0, x: 0, y: 0 } : { t: now, x: e.clientX, y: e.clientY };
  if (double && g.onImg) {
    if (zoom.s > 1) resetZoom(true);
    else {
      zoomTo(2.5, e.clientX, e.clientY);
      clampZoom();
      applyZoom(true);
    }
  } else if (!g.onImg && zoom.s === 1) {
    closeLightbox(); // tap on the dark backdrop
  }
}

stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomTo(zoom.s * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX, e.clientY);
  clampZoom();
  applyZoom();
}, { passive: false });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDrawer();
  if (slide.open) return slideKey(e);
  if (e.key === 'Escape' && state.selecting && $('#lightbox').hidden && !document.querySelector('dialog[open]')) return setSelecting(false);
  if ($('#lightbox').hidden || e.target.closest?.('input, textarea')) return;
  if (e.key === 'Escape') (zoom.s > 1 ? resetZoom(true) : closeLightbox());
  else if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === 'i') $('#lbInfoBtn').click();
  else if (e.key === 'f') $('#lbFav').click();
});

/* ---------- Slideshow ---------- */

const PLAY_ICON = '<svg class="i" viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>';
const PAUSE_ICON = '<svg class="i" viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>';
const slide = { open: false, list: [], index: 0, paused: false, timer: null, idle: null, run: 0, lock: null };

function openSlideshow() {
  Object.assign(slide, { open: true, list: [...state.view], index: 0 });
  document.querySelectorAll('.slide').forEach((img) => { img.classList.remove('on'); img.removeAttribute('src'); });
  $('#slideshow').hidden = false;
  document.body.classList.add('no-scroll');
  history.pushState({ slideshow: true }, '');
  $('#slideshow').requestFullscreen?.().catch(() => {});
  keepAwake()?.then((lock) => { if (slide.open) slide.lock = lock; else lock?.release(); });
  setSlidePaused(false);
  showSlide(0);
  wakeSlideBar();
}

function closeSlideshow(fromPop = false) {
  if (!slide.open) return;
  slide.open = false;
  slide.run++;
  clearTimeout(slide.timer);
  clearTimeout(slide.idle);
  slide.lock?.release().catch(() => {});
  slide.lock = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('#slideshow').hidden = true;
  document.body.classList.remove('no-scroll');
  if (!fromPop && history.state?.slideshow) history.back();
}

// Loads into the hidden image first, so the crossfade never shows a half-loaded photo.
async function showSlide(index) {
  const run = ++slide.run;
  clearTimeout(slide.timer);
  const n = slide.list.length;
  slide.index = (index + n) % n;
  const photo = slide.list[slide.index];
  const front = document.querySelector('.slide.on');
  const back = [...document.querySelectorAll('.slide')].find((img) => img !== front);
  back.src = photo.url;
  await back.decode().catch(() => {});
  if (run !== slide.run) return;
  back.classList.add('on');
  front?.classList.remove('on');
  $('#slideCaption').textContent = [noteOf(photo) || caption(photo), `${slide.index + 1} / ${n}`].filter(Boolean).join(' · ');
  makeImg(slide.list[(slide.index + 1) % n].url).loading = 'eager'; // preload
  scheduleSlide();
}

function scheduleSlide() {
  clearTimeout(slide.timer);
  if (slide.open && !slide.paused) slide.timer = setTimeout(() => showSlide(slide.index + 1), SLIDE_MS);
}

function setSlidePaused(paused) {
  slide.paused = paused;
  const label = paused ? 'Oynat' : 'Duraklat';
  $('#slidePause').innerHTML = paused ? PLAY_ICON : PAUSE_ICON;
  $('#slidePause').title = label;
  $('#slidePause').setAttribute('aria-label', label);
  scheduleSlide();
}

function wakeSlideBar() {
  $('#slideshow').classList.remove('idle');
  clearTimeout(slide.idle);
  slide.idle = setTimeout(() => $('#slideshow').classList.add('idle'), 2500);
}

function slideKey(e) {
  wakeSlideBar();
  if (e.key === 'Escape') closeSlideshow();
  else if (e.key === 'ArrowLeft') showSlide(slide.index - 1);
  else if (e.key === 'ArrowRight') showSlide(slide.index + 1);
  else if (e.key === ' ' && !e.target.closest?.('button')) {
    e.preventDefault();
    setSlidePaused(!slide.paused);
  }
}

$('#slideBtn').addEventListener('click', openSlideshow);
$('#slidePrev').addEventListener('click', () => showSlide(slide.index - 1));
$('#slideNext').addEventListener('click', () => showSlide(slide.index + 1));
$('#slidePause').addEventListener('click', () => setSlidePaused(!slide.paused));
$('#slideClose').addEventListener('click', () => closeSlideshow());
$('#slideshow').addEventListener('pointermove', wakeSlideBar);
$('#slideshow').addEventListener('pointerdown', wakeSlideBar);
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) closeSlideshow(); });

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  uploadFiles(e.dataTransfer.files);
});
window.addEventListener('paste', (e) => {
  const files = e.clipboardData?.files;
  if (files?.length) uploadFiles(files);
});

/* ---------- Service worker ---------- */

if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !state.uploading && !state.busy) location.reload();
  });
  navigator.serviceWorker.register('./sw.js');
}

/* ---------- Init ---------- */

readRoute();
render();
setTimeout(() => $('#grid').classList.remove('intro'), 1200);
if (!localStorage.getItem('lg-config') && !IS_LOCAL) openSettings();
loadPhotos();
consumeShared();
