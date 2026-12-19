import * as db from './db.js';
import * as tmdb from './tmdb.js';

// ---------------------------------------------------------------------------
// 状態
// ---------------------------------------------------------------------------
const STORES = db.STORES;
const S = { titles: new Map(), movieLogs: new Map(), trackings: new Map(), episodeWatches: new Map() };
const pending = new Map();      // 検索から開いたが、まだ保存していない作品
const seasonCache = new Map();  // `${titleId}:${season}` -> エピソード一覧
const UI = {
  q: '', type: 'multi', results: null, error: '',
  libTab: 'want', statsYear: String(new Date().getFullYear()),
  openSeasons: new Set(),
};

const VENUES = { theater: '劇場', streaming: '配信', disc: 'ディスク', tv: 'テレビ放送', other: 'その他' };
const STATUS = { watching: '視聴中', completed: '完走', dropped: '中断' };
const DEFAULT_EP_MIN = 45; // 1話の長さが不明なときの仮の値（統計用）
const BACKUP_REMIND_DAYS = 14;

// ---------------------------------------------------------------------------
// 小物
// ---------------------------------------------------------------------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => ymd(new Date());
const fmtDate = s => { if (!s) return ''; const [y, m, d] = s.split('-').map(Number); return `${y}/${m}/${d}`; };
const fmtDateTime = ms => { const d = new Date(Number(ms)); return `${fmtDate(ymd(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const byDateDesc = (a, b) => (b.watchedOn || '').localeCompare(a.watchedOn || '') || (b.createdAt || 0) - (a.createdAt || 0);
const epLabel = (s, e) => `S${s}E${e}`;

async function save(store, obj) { S[store].set(obj.id, obj); await db.put(store, obj); }
async function saveMany(store, objs) { for (const o of objs) S[store].set(o.id, o); await db.putMany(store, objs); }
async function remove(store, id) { S[store].delete(id); await db.del(store, id); }
async function removeMany(store, ids) { for (const id of ids) S[store].delete(id); await db.delMany(store, ids); }

function setTitle(t) { $('#page-title').textContent = t; document.title = t === '鑑賞ノート' ? t : `${t} - 鑑賞ノート`; }

let toastTimer;
function toast(msg, undo) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button type="button" class="link">取り消す</button>' : ''}`;
  el.classList.add('show');
  if (undo) $('button', el).onclick = async () => { el.classList.remove('show'); await undo(); rerender(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), undo ? 4500 : 2200);
}

// ---------------------------------------------------------------------------
// データの問い合わせ
// ---------------------------------------------------------------------------
const movieLogsOf = titleId => [...S.movieLogs.values()].filter(l => l.titleId === titleId).sort(byDateDesc);
function trackingOf(titleId) {
  let best = null;
  for (const t of S.trackings.values()) if (t.titleId === titleId && (!best || t.round > best.round)) best = t;
  return best;
}
const epId = (tr, s, e) => `${tr.id}_${s}_${e}`;
const isWatched = (tr, s, e) => !!tr && S.episodeWatches.has(epId(tr, s, e));
const totalEps = t => (t.seasons || []).reduce((a, s) => a + s.count, 0);
function watchedCount(tr, t) {
  let n = 0;
  for (const s of t.seasons || []) for (let e = 1; e <= s.count; e++) if (isWatched(tr, s.n, e)) n++;
  return n;
}
function nextEp(tr, t) {
  for (const s of t.seasons || []) for (let e = 1; e <= s.count; e++) if (!isWatched(tr, s.n, e)) return { s: s.n, e };
  return null;
}

async function ensureTitle(id) {
  if (S.titles.has(id)) return S.titles.get(id);
  const p = pending.get(id);
  if (!p) throw new Error('作品情報がありません');
  await save('titles', p);
  return p;
}

function titleFromTmdb(kind, d) {
  const id = `tmdb-${kind}-${d.id}`;
  const prev = S.titles.get(id) || pending.get(id) || {};
  const date = kind === 'movie' ? d.release_date : d.first_air_date;
  const crew = d.credits?.crew || [];
  return {
    ...prev,
    id, source: 'tmdb', tmdbId: d.id, kind,
    name: (kind === 'movie' ? d.title : d.name) || prev.name || '',
    originalName: (kind === 'movie' ? d.original_title : d.original_name) || '',
    year: date ? Number(date.slice(0, 4)) : (prev.year ?? null),
    runtime: kind === 'movie'
      ? (d.runtime || prev.runtime || null)
      : (d.episode_run_time?.[0] || d.last_episode_to_air?.runtime || prev.runtime || null),
    posterPath: d.poster_path || prev.posterPath || null,
    genres: (d.genres || []).map(g => g.name),
    directors: kind === 'movie'
      ? crew.filter(c => c.job === 'Director').map(c => c.name).slice(0, 3)
      : (d.created_by || []).map(c => c.name).slice(0, 3),
    seasons: kind === 'tv'
      ? (d.seasons || []).filter(s => s.season_number > 0 && s.episode_count > 0)
          .map(s => ({ n: s.season_number, count: s.episode_count }))
      : undefined,
    wantToWatch: prev.wantToWatch ?? null,
    createdAt: prev.createdAt || Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 部品
// ---------------------------------------------------------------------------
function posterUrl(t, size) { return t.posterData || tmdb.poster(t.posterPath, size); }
function posterHTML(t, cls = '', size = 'w342') {
  const u = posterUrl(t, size);
  if (u) return `<img class="poster ${cls}" src="${esc(u)}" alt="" loading="lazy">`;
  return `<div class="poster ph ${cls}"><span>${esc((t.name || '？').slice(0, 1))}</span></div>`;
}
function starsHTML(v) {
  if (v == null) return '';
  return `<span class="stars" style="--v:${v}" aria-label="評価${v}"></span><span class="num">${v.toFixed(1)}</span>`;
}
function progressHTML(done, total) {
  if (!total) return `<div class="small muted">${done}話視聴</div>`;
  return `<div class="progress"><div style="width:${Math.min(100, done / total * 100)}%"></div></div><div class="small muted">${done} / ${total}話</div>`;
}
const kindBadge = k => k === 'tv' ? '<span class="badge tv">ドラマ</span>' : '<span class="badge mv">映画</span>';

function starsInput(v) {
  return `<div class="field"><span class="label">評価</span>
    <div class="stars-input"><input type="hidden" name="rating" value="${v ?? ''}">
      <span class="stars big" style="--v:${v || 0}"></span><span class="num">${v ? v.toFixed(1) : '未評価'}</span>
      <button type="button" class="link" data-clear>クリア</button></div></div>`;
}
function bindStars(root) {
  $$('.stars-input', root).forEach(w => {
    const inp = $('input', w), st = $('.stars', w), num = $('.num', w);
    const set = v => { inp.value = v ?? ''; st.style.setProperty('--v', v || 0); num.textContent = v ? v.toFixed(1) : '未評価'; };
    st.addEventListener('click', e => {
      const r = st.getBoundingClientRect();
      let v = Math.ceil(((e.clientX - r.left) / r.width * 5) * 2) / 2;
      set(Math.min(5, Math.max(0.5, v)));
    });
    $('[data-clear]', w).addEventListener('click', () => set(null));
  });
}

// 下から出るシート（記録の入力など）
function openSheet({ title, body, onSave, onDelete, saveLabel = '保存' }) {
  const dlg = $('#sheet'), form = $('#sheet-form');
  form.innerHTML = `<h2>${esc(title)}</h2>${body}
    <div class="sheet-actions">
      ${onDelete ? '<button value="delete" class="danger" formnovalidate>削除</button>' : ''}
      <span class="spacer"></span>
      <button value="cancel" formnovalidate>キャンセル</button>
      <button value="save" class="primary">${esc(saveLabel)}</button>
    </div>`;
  form.onsubmit = async e => {
    e.preventDefault();
    const v = e.submitter?.value || 'save';
    try {
      if (v === 'save') await onSave(new FormData(form));
      else if (v === 'delete') { if (!confirm('削除しますか？')) return; await onDelete(); }
      dlg.close();
    } catch (err) { console.error(err); toast('エラー: ' + err.message); }
  };
  bindStars(form);
  dlg.showModal();
}

// ---------------------------------------------------------------------------
// ルーティング
// ---------------------------------------------------------------------------
const routes = {
  home: renderHome, search: renderSearch, diary: renderDiary, library: renderLibrary,
  stats: renderStats, settings: renderSettings, title: renderTitle, add: renderManual,
};
let routeToken = 0, lastHash = '';

async function route() {
  const token = ++routeToken;
  const h = location.hash || '#/home';
  const [name = 'home', ...args] = h.replace(/^#\/?/, '').split('/');
  const fn = routes[name] || renderHome;
  $$('.tabbar a').forEach(a => a.classList.toggle('active', a.dataset.tab === name));
  $('.topbar .back').hidden = !['title', 'add', 'settings'].includes(name);
  if (h !== lastHash) { window.scrollTo(0, 0); lastHash = h; }
  try { await fn(token, ...args.map(decodeURIComponent)); }
  catch (e) { console.error(e); if (token === routeToken) view.innerHTML = `<p class="empty">${esc(e.message)}</p>`; }
}
const rerender = () => route();

// ---------------------------------------------------------------------------
// ホーム
// ---------------------------------------------------------------------------
function renderHome() {
  setTitle('鑑賞ノート');
  const month = today().slice(0, 7);
  const mCount = [...S.movieLogs.values()].filter(l => l.watchedOn.startsWith(month)).length;
  const eCount = [...S.episodeWatches.values()].filter(w => w.watchedOn.startsWith(month)).length;
  const watching = [...S.trackings.values()]
    .filter(tr => tr.status === 'watching' && trackingOf(tr.titleId) === tr && S.titles.has(tr.titleId))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const recent = diaryItems().slice(0, 6);
  const hasData = S.movieLogs.size + S.episodeWatches.size > 0;
  const lb = Number(localStorage.getItem('lastBackup') || 0);
  const needBackup = hasData && Date.now() - lb > BACKUP_REMIND_DAYS * 864e5;

  view.innerHTML = `
    ${!tmdb.hasKey() ? `<a class="banner" href="#/settings"><b>はじめに：TMDb APIキーを設定</b><span>作品を検索できるようにします（設定 →）</span></a>` : ''}
    ${needBackup ? `<div class="banner warn"><b>${lb ? `最後のバックアップから${Math.floor((Date.now() - lb) / 864e5)}日たちました` : 'まだバックアップがありません'}</b>
      <span>記録はこのiPhoneの中だけにあります。</span><button class="small primary" data-action="export">今すぐ書き出す</button></div>` : ''}
    <div class="chips">
      <div class="chip"><b>${mCount}</b><span>今月の映画</span></div>
      <div class="chip"><b>${eCount}</b><span>今月の話数</span></div>
      <div class="chip"><b>${watching.length}</b><span>視聴中</span></div>
    </div>
    <section><h2>視聴中のドラマ</h2>
      ${watching.length ? watching.map(watchingCard).join('') : `<p class="empty small">ドラマの詳細画面で「視聴を始める」を押すとここに並びます。</p>`}
    </section>
    <section><h2>最近の記録 ${recent.length ? '<a class="more" href="#/diary">すべて見る</a>' : ''}</h2>
      ${recent.length ? `<div class="list">${recent.map(diaryRow).join('')}</div>` : `<p class="empty small">まだ記録がありません。<a href="#/search">作品を検索</a>して記録してみましょう。</p>`}
    </section>`;
}

function watchingCard(tr) {
  const t = S.titles.get(tr.titleId);
  const total = totalEps(t), done = watchedCount(tr, t), nx = nextEp(tr, t);
  return `<div class="wcard">
    <a href="#/title/${t.id}">${posterHTML(t, 'thumb', 'w185')}</a>
    <div class="wbody">
      <a class="row-title" href="#/title/${t.id}">${esc(t.name)}</a>
      ${progressHTML(done, total)}
      ${nx ? `<button class="primary small" data-action="next-ep" data-id="${tr.id}">${epLabel(nx.s, nx.e)} を観た</button>`
           : total ? '<span class="small muted">全話視聴済み</span>' : ''}
    </div></div>`;
}

// ---------------------------------------------------------------------------
// 検索
// ---------------------------------------------------------------------------
let searchTimer, searchToken = 0;
function renderSearch() {
  setTitle('検索');
  view.innerHTML = `
    <div class="searchbar"><input type="search" id="q" placeholder="映画・ドラマのタイトル" value="${esc(UI.q)}" enterkeyhint="search" autocomplete="off"></div>
    <div class="seg">${[['multi', 'すべて'], ['movie', '映画'], ['tv', 'ドラマ']].map(([k, l]) =>
      `<button class="${UI.type === k ? 'on' : ''}" data-action="search-type" data-type="${k}">${l}</button>`).join('')}</div>
    <div id="results"></div>
    <p class="hint small muted">見つからない作品は <a href="#/add">手入力で登録</a> できます。</p>`;
  const q = $('#q');
  q.addEventListener('input', () => { UI.q = q.value; clearTimeout(searchTimer); searchTimer = setTimeout(doSearch, 450); });
  q.addEventListener('keydown', e => { if (e.key === 'Enter') { clearTimeout(searchTimer); doSearch(); q.blur(); } });
  if (!UI.q) setTimeout(() => q.focus(), 50);
  drawResults();
}

async function doSearch() {
  const q = UI.q.trim();
  const token = ++searchToken;
  if (!q) { UI.results = null; UI.error = ''; return drawResults(); }
  if (!tmdb.hasKey()) { UI.results = []; UI.error = ''; return drawResults(); }
  const box = $('#results');
  if (box) box.innerHTML = '<p class="empty small">検索中…</p>';
  try {
    const r = await tmdb.search(q, UI.type);
    if (token !== searchToken) return;
    UI.results = (r.results || [])
      .map(x => ({ ...x, kind: UI.type === 'multi' ? x.media_type : UI.type }))
      .filter(x => x.kind === 'movie' || x.kind === 'tv');
    UI.error = '';
  } catch (e) {
    if (token !== searchToken) return;
    UI.results = []; UI.error = e.message;
  }
  drawResults();
}

function drawResults() {
  const box = $('#results');
  if (!box) return;
  const q = UI.q.trim().toLowerCase();
  const local = q ? [...S.titles.values()].filter(t => t.source === 'manual' && (UI.type === 'multi' || t.kind === UI.type) && t.name.toLowerCase().includes(q)) : [];
  let html = '';
  if (local.length) html += `<div class="list">${local.map(t => resultRow({ id: t.id, t, name: t.name, year: t.year, kind: t.kind, img: posterUrl(t, 'w92'), note: '手入力' })).join('')}</div>`;
  if (!tmdb.hasKey() && q) html += `<p class="empty small">検索するには <a href="#/settings">TMDb APIキー</a> を設定してください。</p>`;
  if (UI.error) html += `<p class="empty small">${esc(UI.error)}</p>`;
  if (UI.results) {
    if (!UI.results.length && !UI.error && tmdb.hasKey()) html += '<p class="empty small">見つかりませんでした。</p>';
    html += `<div class="list">${UI.results.map(x => {
      const id = `tmdb-${x.kind}-${x.id}`;
      const date = x.release_date || x.first_air_date || '';
      return resultRow({ id, t: S.titles.get(id), name: x.title || x.name, year: date.slice(0, 4), kind: x.kind, img: tmdb.poster(x.poster_path, 'w92'), orig: x.original_title || x.original_name });
    }).join('')}</div>`;
  }
  box.innerHTML = html;
}

function resultRow({ id, t, name, year, kind, img, orig, note }) {
  let state = '';
  if (t) {
    if (kind === 'movie') { const n = movieLogsOf(id).length; if (n) state = `<span class="badge ok">観た${n > 1 ? ' ×' + n : ''}</span>`; }
    else { const tr = trackingOf(id); if (tr) state = `<span class="badge st-${tr.status}">${STATUS[tr.status]}</span>`; }
    if (!state && t.wantToWatch) state = '<span class="badge">観たい</span>';
  }
  return `<a class="row" href="#/title/${id}">
    ${img ? `<img class="poster thumb" src="${esc(img)}" alt="" loading="lazy">` : `<div class="poster ph thumb"><span>${esc((name || '？').slice(0, 1))}</span></div>`}
    <div class="row-body"><div class="row-title">${esc(name)}</div>
      <div class="row-meta">${kindBadge(kind)} ${esc(year || '')} ${note ? `<span class="muted">${esc(note)}</span>` : ''} ${state}</div>
      ${orig && orig !== name ? `<div class="small muted">${esc(orig)}</div>` : ''}</div></a>`;
}

// ---------------------------------------------------------------------------
// 作品詳細
// ---------------------------------------------------------------------------
async function renderTitle(token, id) {
  let t = S.titles.get(id) || pending.get(id);
  let detail = null;
  if (id.startsWith('tmdb-') && tmdb.hasKey()) {
    const [, kind, tid] = id.split('-');
    if (!t) view.innerHTML = '<p class="empty small">読み込み中…</p>';
    try {
      detail = kind === 'movie' ? await tmdb.movie(tid) : await tmdb.tv(tid);
      if (token !== routeToken) return;
      const fresh = titleFromTmdb(kind, detail);
      if (S.titles.has(id)) await save('titles', fresh); else pending.set(id, fresh);
      t = fresh;
    } catch (e) { if (!t) throw e; }
  }
  if (token !== routeToken) return;
  if (!t) { view.innerHTML = `<p class="empty">作品情報を読み込めません。<a href="#/settings">APIキー</a>を確認してください。</p>`; return; }
  setTitle(t.name);
  t.kind === 'movie' ? drawMovie(t, detail) : drawTv(t, detail);
}

function heroHTML(t, detail, metaParts) {
  return `<div class="hero">
    ${posterHTML(t, 'big')}
    <div class="hero-body">
      <div class="hero-title">${esc(t.name)}</div>
      ${t.originalName && t.originalName !== t.name ? `<div class="small muted">${esc(t.originalName)}</div>` : ''}
      <div class="small">${kindBadge(t.kind)} ${metaParts.filter(Boolean).map(esc).join(' ・ ')}</div>
      ${t.genres?.length ? `<div class="small muted">${esc(t.genres.join(' / '))}</div>` : ''}
      ${t.directors?.length ? `<div class="small muted">${t.kind === 'movie' ? '監督' : '制作'}：${esc(t.directors.join('、'))}</div>` : ''}
    </div></div>
    ${detail?.overview ? `<details class="overview"><summary>あらすじ</summary><p>${esc(detail.overview)}</p></details>` : ''}`;
}

function footerHTML(t) {
  const saved = S.titles.has(t.id);
  return `<div class="title-footer">
    ${t.source === 'manual' ? `<a class="link" href="#/add/${t.id}">作品情報を編集</a>` : ''}
    ${saved ? `<button class="link danger-text" data-action="delete-title" data-id="${t.id}">この作品の記録をすべて削除</button>` : ''}
    ${t.source === 'tmdb' ? '<p class="small muted">作品情報・画像：TMDb</p>' : ''}
  </div>`;
}

function drawMovie(t, detail) {
  const logs = movieLogsOf(t.id);
  view.innerHTML = `
    ${heroHTML(t, detail, [t.year ? t.year + '年' : '', t.runtime ? t.runtime + '分' : ''])}
    <div class="actions">
      <button class="primary" data-action="log-movie" data-id="${t.id}">${logs.length ? 'もう一度観た' : '観た！記録する'}</button>
      ${!logs.length ? `<button class="${t.wantToWatch ? 'on' : ''}" data-action="toggle-want" data-id="${t.id}">${t.wantToWatch ? '✓ 観たい' : '＋ 観たい'}</button>` : ''}
    </div>
    <section><h2>自分の記録${logs.length ? `（${logs.length}回）` : ''}</h2>
      ${logs.length ? `<div class="list">${logs.map(l => `
        <button class="row logrow" data-action="edit-log" data-id="${l.id}">
          <div class="row-body">
            <div class="row-meta"><b>${fmtDate(l.watchedOn)}</b> ${starsHTML(l.rating)} ${l.rewatch ? '<span class="badge">再</span>' : ''}</div>
            <div class="small muted">${VENUES[l.venue] || ''}${l.place ? '・' + esc(l.place) : ''}</div>
            ${l.review ? `<div class="review">${esc(l.review)}</div>` : ''}
          </div><span class="chev">›</span></button>`).join('')}</div>`
        : '<p class="empty small">まだ記録がありません。</p>'}
    </section>
    ${footerHTML(t)}`;
}

function drawTv(t, detail) {
  const total = totalEps(t);
  const tr = trackingOf(t.id);
  view.innerHTML = `
    ${heroHTML(t, detail, [t.year ? t.year + '年〜' : '', t.seasons?.length ? `${t.seasons.length}シーズン` : '', total ? `全${total}話` : '', t.runtime ? `1話約${t.runtime}分` : ''])}
    ${trackingBlock(t, tr)}
    ${t.seasons?.length ? `<section><h2>エピソード</h2>${t.seasons.map(s => {
      const k = `${t.id}:${s.n}`;
      const done = tr ? Array.from({ length: s.count }, (_, i) => isWatched(tr, s.n, i + 1)).filter(Boolean).length : 0;
      const cached = seasonCache.get(k);
      return `<details class="season card" data-s="${s.n}" ${UI.openSeasons.has(k) ? 'open' : ''}>
        <summary><span>シーズン${s.n}</span><span class="small muted">${done} / ${s.count}話</span></summary>
        <div class="eps">${cached ? episodesHTML(t, s.n, cached) : '<p class="empty small">読み込み中…</p>'}</div></details>`;
    }).join('')}</section>`
    : `<p class="empty small">話数の情報がありません。${t.source === 'manual' ? `<a href="#/add/${t.id}">作品情報を編集</a>で各シーズンの話数を入れると、エピソードごとに記録できます。` : ''}</p>`}
    ${footerHTML(t)}`;

  $$('details.season', view).forEach(d => {
    const k = `${t.id}:${d.dataset.s}`;
    d.addEventListener('toggle', () => {
      if (d.open) { UI.openSeasons.add(k); loadSeason(t, d); } else UI.openSeasons.delete(k);
    });
    if (d.open) loadSeason(t, d);
  });
}

function trackingBlock(t, tr) {
  if (!tr) return `<div class="actions">
      <button class="primary" data-action="start-tv" data-id="${t.id}">視聴を始める</button>
      <button class="${t.wantToWatch ? 'on' : ''}" data-action="toggle-want" data-id="${t.id}">${t.wantToWatch ? '✓ 観たい' : '＋ 観たい'}</button></div>`;
  const total = totalEps(t), done = watchedCount(tr, t), nx = nextEp(tr, t);
  return `<div class="card track">
    <div class="track-head"><span class="badge st-${tr.status}">${STATUS[tr.status]}</span>
      ${tr.round > 1 ? `<span class="badge">${tr.round}周目</span>` : ''}
      <span class="small muted">${tr.startedOn ? fmtDate(tr.startedOn) + ' 〜 ' : ''}${tr.finishedOn ? fmtDate(tr.finishedOn) : ''}</span></div>
    ${progressHTML(done, total)}
    ${tr.rating ? `<div>${starsHTML(tr.rating)}</div>` : ''}
    ${tr.review ? `<p class="review">${esc(tr.review)}</p>` : ''}
    <div class="actions">
      ${tr.status === 'watching' && nx ? `<button class="primary" data-action="next-ep" data-id="${tr.id}">${epLabel(nx.s, nx.e)} を観た</button>` : ''}
      ${tr.status === 'completed' && nx ? `<button class="primary" data-action="resume" data-id="${tr.id}">新しい話があります・再開</button>` : ''}
      ${tr.status === 'dropped' ? `<button data-action="resume" data-id="${tr.id}">再開する</button>` : ''}
      <button data-action="edit-tracking" data-id="${tr.id}">評価・状態を編集</button>
      ${tr.status === 'completed' ? `<button data-action="rewatch" data-id="${t.id}">もう一周する</button>` : ''}
    </div></div>`;
}

async function loadSeason(t, d) {
  const s = Number(d.dataset.s), k = `${t.id}:${s}`;
  if (seasonCache.has(k) || d.dataset.loading) return;
  d.dataset.loading = '1';
  let eps = [];
  if (t.source === 'tmdb' && tmdb.hasKey()) {
    try {
      const r = await tmdb.season(t.tmdbId, s);
      eps = (r.episodes || []).map(x => ({ e: x.episode_number, name: x.name, air: x.air_date }));
    } catch (e) { console.warn(e); }
  }
  if (!eps.length) {
    const count = (t.seasons || []).find(x => x.n === s)?.count || 0;
    eps = Array.from({ length: count }, (_, i) => ({ e: i + 1 }));
  } else seasonCache.set(k, eps);
  $('.eps', d).innerHTML = episodesHTML(t, s, eps);
}

const genericEpName = /^(第\s*\d+\s*話|エピソード\s*\d+|episode\s*\d+)$/i;
function episodesHTML(t, s, eps) {
  const tr = trackingOf(t.id);
  const now = today();
  return `<div class="season-tools"><button class="small" data-action="season-all" data-id="${t.id}" data-s="${s}">このシーズンを全部観た</button></div>` +
    eps.map(x => {
      const w = tr && S.episodeWatches.get(epId(tr, s, x.e));
      const future = x.air && x.air > now;
      const name = x.name && !genericEpName.test(x.name.trim()) ? ' ' + esc(x.name) : '';
      return `<div class="ep ${w ? 'done' : ''} ${future ? 'future' : ''}">
        <button class="check" data-action="toggle-ep" data-id="${t.id}" data-s="${s}" data-e="${x.e}" aria-label="第${x.e}話の視聴を切り替え">${w ? '✓' : ''}</button>
        <div class="ep-body"><div class="ep-title">第${x.e}話${name}</div>
          <div class="small muted">${w ? `${fmtDate(w.watchedOn)} に視聴` : x.air ? `${future ? '放送予定 ' : ''}${fmtDate(x.air)}` : ''}</div></div>
        ${!w ? `<button class="small ghost" data-action="upto-ep" data-id="${t.id}" data-s="${s}" data-e="${x.e}">ここまで</button>` : ''}
      </div>`;
    }).join('');
}

// ---------------------------------------------------------------------------
// 記録の入力
// ---------------------------------------------------------------------------
function openMovieLog(t, log) {
  const isNew = !log;
  const lastAny = [...S.movieLogs.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  const v = log || {
    watchedOn: today(), rating: null, venue: lastAny?.venue || 'theater', place: lastAny?.place || '',
    rewatch: movieLogsOf(t.id).length > 0, review: '',
  };
  const places = [...new Set([...S.movieLogs.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(l => l.place).filter(Boolean))].slice(0, 30);
  openSheet({
    title: isNew ? `「${t.name}」を記録` : '記録を編集',
    body: `
      <label>鑑賞日<input type="date" name="watchedOn" value="${esc(v.watchedOn)}" required></label>
      ${starsInput(v.rating)}
      <div class="grid2">
        <label>観た方法<select name="venue">${Object.entries(VENUES).map(([k, l]) => `<option value="${k}" ${v.venue === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>場所・サービス<input name="place" value="${esc(v.place)}" list="places" placeholder="例：Netflix"></label>
      </div>
      <datalist id="places">${places.map(p => `<option value="${esc(p)}">`).join('')}</datalist>
      <label class="check-label"><input type="checkbox" name="rewatch" ${v.rewatch ? 'checked' : ''}> 再鑑賞</label>
      <label>感想<textarea name="review" rows="5" placeholder="メモ・感想（自分だけが見られます）">${esc(v.review)}</textarea></label>`,
    async onSave(fd) {
      const tt = await ensureTitle(t.id);
      const obj = {
        id: log?.id || uid(), titleId: t.id,
        watchedOn: fd.get('watchedOn') || today(),
        rating: fd.get('rating') ? Number(fd.get('rating')) : null,
        venue: fd.get('venue'), place: (fd.get('place') || '').trim(),
        rewatch: fd.get('rewatch') === 'on', review: (fd.get('review') || '').trim(),
        createdAt: log?.createdAt || Date.now(), updatedAt: Date.now(),
      };
      await save('movieLogs', obj);
      if (isNew && tt.wantToWatch) { tt.wantToWatch = null; await save('titles', tt); }
      toast(isNew ? '記録しました' : '更新しました');
      rerender();
    },
    onDelete: log ? async () => { await remove('movieLogs', log.id); toast('削除しました'); rerender(); } : null,
  });
}

function openTrackingEdit(tr) {
  const t = S.titles.get(tr.titleId);
  openSheet({
    title: `「${t.name}」${tr.round > 1 ? `（${tr.round}周目）` : ''}`,
    body: `
      <label>状態<select name="status">${Object.entries(STATUS).map(([k, l]) => `<option value="${k}" ${tr.status === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <div class="grid2">
        <label>見始めた日<input type="date" name="startedOn" value="${esc(tr.startedOn || '')}"></label>
        <label>見終えた日<input type="date" name="finishedOn" value="${esc(tr.finishedOn || '')}"></label>
      </div>
      ${starsInput(tr.rating)}
      <label>感想<textarea name="review" rows="5">${esc(tr.review || '')}</textarea></label>
      <p class="small muted">「削除」はこの周の記録（チェックしたエピソードを含む）を消します。</p>`,
    async onSave(fd) {
      tr.status = fd.get('status');
      tr.startedOn = fd.get('startedOn') || null;
      tr.finishedOn = fd.get('finishedOn') || (tr.status === 'completed' ? today() : null);
      tr.rating = fd.get('rating') ? Number(fd.get('rating')) : null;
      tr.review = (fd.get('review') || '').trim();
      tr.updatedAt = Date.now();
      await save('trackings', tr);
      toast('更新しました'); rerender();
    },
    async onDelete() {
      await removeMany('episodeWatches', [...S.episodeWatches.values()].filter(w => w.trackingId === tr.id).map(w => w.id));
      await remove('trackings', tr.id);
      toast('削除しました'); rerender();
    },
  });
}

async function ensureTracking(titleId) {
  let tr = trackingOf(titleId);
  if (tr) return tr;
  const t = await ensureTitle(titleId);
  tr = { id: uid(), titleId, round: 1, status: 'watching', startedOn: today(), finishedOn: null, rating: null, review: '', createdAt: Date.now(), updatedAt: Date.now() };
  await save('trackings', tr);
  if (t.wantToWatch) { t.wantToWatch = null; await save('titles', t); }
  return tr;
}

function watchObj(tr, s, e) {
  return { id: epId(tr, s, e), trackingId: tr.id, titleId: tr.titleId, season: s, episode: e, watchedOn: today(), createdAt: Date.now() };
}

// エピソードの変化に合わせて、完走 ⇔ 視聴中 を自動で切り替える
async function afterEpisodeChange(tr, unchecked) {
  const t = S.titles.get(tr.titleId);
  const nx = nextEp(tr, t);
  if (!nx && totalEps(t) > 0 && tr.status === 'watching') {
    tr.status = 'completed'; tr.finishedOn = today();
    setTimeout(() => toast(`「${t.name}」を完走しました 🎉`), 50);
  } else if (unchecked && nx && tr.status === 'completed') {
    tr.status = 'watching'; tr.finishedOn = null;
  } else if (!unchecked && tr.status === 'dropped') {
    tr.status = 'watching';
  }
  tr.updatedAt = Date.now();
  await save('trackings', tr);
}

async function markEpisodes(tr, list) {
  const objs = list.filter(([s, e]) => !isWatched(tr, s, e)).map(([s, e]) => watchObj(tr, s, e));
  await saveMany('episodeWatches', objs);
  const before = { status: tr.status, finishedOn: tr.finishedOn };
  await afterEpisodeChange(tr, false);
  return async () => { // 取り消し
    await removeMany('episodeWatches', objs.map(o => o.id));
    Object.assign(tr, before); await save('trackings', tr);
  };
}

// ---------------------------------------------------------------------------
// ボタン操作
// ---------------------------------------------------------------------------
const actions = {
  back() { if (history.length > 1) history.back(); else location.hash = '#/home'; },

  async 'toggle-want'(el) {
    const t = await ensureTitle(el.dataset.id);
    t.wantToWatch = t.wantToWatch ? null : Date.now();
    await save('titles', t);
    toast(t.wantToWatch ? '観たいリストに追加しました' : '観たいリストから外しました');
    rerender();
  },
  'log-movie'(el) { const id = el.dataset.id; openMovieLog(S.titles.get(id) || pending.get(id)); },
  'edit-log'(el) { const l = S.movieLogs.get(el.dataset.id); openMovieLog(S.titles.get(l.titleId), l); },

  async 'start-tv'(el) { await ensureTracking(el.dataset.id); toast('視聴を始めました'); rerender(); },
  async 'next-ep'(el) {
    const tr = S.trackings.get(el.dataset.id), t = S.titles.get(tr.titleId);
    const nx = nextEp(tr, t);
    if (!nx) return;
    const undo = await markEpisodes(tr, [[nx.s, nx.e]]);
    toast(`${t.name} ${epLabel(nx.s, nx.e)} を記録`, undo);
    rerender();
  },
  async 'toggle-ep'(el) {
    const s = Number(el.dataset.s), e = Number(el.dataset.e);
    const tr = await ensureTracking(el.dataset.id);
    if (isWatched(tr, s, e)) { await remove('episodeWatches', epId(tr, s, e)); await afterEpisodeChange(tr, true); }
    else await markEpisodes(tr, [[s, e]]);
    rerender();
  },
  async 'upto-ep'(el) {
    const S_ = Number(el.dataset.s), E_ = Number(el.dataset.e);
    const tr = await ensureTracking(el.dataset.id), t = S.titles.get(tr.titleId);
    const list = [];
    for (const s of t.seasons || []) {
      if (s.n > S_) break;
      for (let e = 1; e <= (s.n === S_ ? E_ : s.count); e++) list.push([s.n, e]);
    }
    const undo = await markEpisodes(tr, list);
    toast(`${epLabel(S_, E_)} までを記録`, undo); rerender();
  },
  async 'season-all'(el) {
    const s = Number(el.dataset.s);
    const tr = await ensureTracking(el.dataset.id), t = S.titles.get(tr.titleId);
    const count = (t.seasons || []).find(x => x.n === s)?.count || 0;
    const undo = await markEpisodes(tr, Array.from({ length: count }, (_, i) => [s, i + 1]));
    toast(`シーズン${s}を記録`, undo); rerender();
  },
  'edit-tracking'(el) { openTrackingEdit(S.trackings.get(el.dataset.id)); },
  async resume(el) {
    const tr = S.trackings.get(el.dataset.id);
    tr.status = 'watching'; tr.finishedOn = null; tr.updatedAt = Date.now();
    await save('trackings', tr); toast('視聴中に戻しました'); rerender();
  },
  async rewatch(el) {
    const prev = trackingOf(el.dataset.id);
    if (!confirm(`${prev.round + 1}周目を始めますか？（前の周の記録は残ります）`)) return;
    await save('trackings', { id: uid(), titleId: el.dataset.id, round: prev.round + 1, status: 'watching', startedOn: today(), finishedOn: null, rating: null, review: '', createdAt: Date.now(), updatedAt: Date.now() });
    toast(`${prev.round + 1}周目を始めました`); rerender();
  },
  async 'delete-title'(el) {
    const id = el.dataset.id, t = S.titles.get(id);
    if (!confirm(`「${t.name}」の記録をすべて削除します。元に戻せません。よろしいですか？`)) return;
    await removeMany('movieLogs', movieLogsOf(id).map(l => l.id));
    await removeMany('episodeWatches', [...S.episodeWatches.values()].filter(w => w.titleId === id).map(w => w.id));
    await removeMany('trackings', [...S.trackings.values()].filter(x => x.titleId === id).map(x => x.id));
    await remove('titles', id);
    toast('削除しました');
    location.hash = '#/home';
  },

  'search-type'(el) { UI.type = el.dataset.type; $$('.seg button').forEach(b => b.classList.toggle('on', b === el)); doSearch(); },
  'lib-tab'(el) { UI.libTab = el.dataset.tab; rerender(); },
  export: exportBackup,
  import() { $('#importfile')?.click(); },
};

document.addEventListener('click', async e => {
  const el = e.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  e.preventDefault();
  try { await actions[el.dataset.action](el, e); }
  catch (err) { console.error(err); toast('エラー: ' + err.message); }
});

// ---------------------------------------------------------------------------
// 日記
// ---------------------------------------------------------------------------
function diaryItems() {
  const items = [];
  for (const l of S.movieLogs.values()) {
    const t = S.titles.get(l.titleId);
    if (t) items.push({ date: l.watchedOn, type: 'movie', t, log: l, ts: l.createdAt || 0 });
  }
  const groups = new Map();
  for (const w of S.episodeWatches.values()) {
    const k = w.watchedOn + '|' + w.titleId;
    if (!groups.has(k)) groups.set(k, { date: w.watchedOn, type: 'tv', t: S.titles.get(w.titleId), eps: [], ts: 0 });
    const g = groups.get(k);
    g.eps.push(w); g.ts = Math.max(g.ts, w.createdAt || 0);
  }
  for (const g of groups.values()) if (g.t) items.push(g);
  return items.sort((a, b) => b.date.localeCompare(a.date) || b.ts - a.ts);
}

function epsRange(eps) {
  const by = new Map();
  for (const w of eps) { if (!by.has(w.season)) by.set(w.season, []); by.get(w.season).push(w.episode); }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([s, arr]) => {
    arr.sort((a, b) => a - b);
    const parts = [];
    let st = arr[0], pr = arr[0];
    for (let i = 1; i <= arr.length; i++) {
      const x = arr[i];
      if (x === pr + 1) { pr = x; continue; }
      parts.push(st === pr ? `E${st}` : `E${st}–${pr}`);
      st = pr = x;
    }
    return `S${s} ${parts.join(', ')}`;
  }).join(' / ');
}

function diaryRow(it) {
  const t = it.t;
  const d = new Date(it.date + 'T00:00:00');
  const meta = it.type === 'movie'
    ? `${starsHTML(it.log.rating)} <span class="muted">${VENUES[it.log.venue] || ''}${it.log.place ? '・' + esc(it.log.place) : ''}</span>${it.log.rewatch ? ' <span class="badge">再</span>' : ''}`
    : `<span class="badge tv">ドラマ</span> <span>${epsRange(it.eps)}</span> <span class="muted">（${it.eps.length}話）</span>`;
  return `<a class="row" href="#/title/${t.id}">
    <div class="day"><b>${d.getDate()}</b><small>${'日月火水木金土'[d.getDay()]}</small></div>
    ${posterHTML(t, 'thumb', 'w92')}
    <div class="row-body"><div class="row-title">${esc(t.name)}</div><div class="row-meta">${meta}</div>
      ${it.type === 'movie' && it.log.review ? `<div class="review clamp">${esc(it.log.review)}</div>` : ''}</div></a>`;
}

function renderDiary() {
  setTitle('日記');
  const items = diaryItems();
  if (!items.length) { view.innerHTML = '<p class="empty">まだ記録がありません。</p>'; return; }
  const months = new Map();
  for (const it of items) { const m = it.date.slice(0, 7); if (!months.has(m)) months.set(m, []); months.get(m).push(it); }
  view.innerHTML = [...months.entries()].map(([m, list]) => {
    const [y, mo] = m.split('-').map(Number);
    const mv = list.filter(i => i.type === 'movie').length;
    const ep = list.filter(i => i.type === 'tv').reduce((a, i) => a + i.eps.length, 0);
    return `<section><h2 class="month">${y}年${mo}月 <span class="small muted">映画${mv}本・${ep}話</span></h2>
      <div class="list">${list.map(diaryRow).join('')}</div></section>`;
  }).join('');
}

// ---------------------------------------------------------------------------
// ライブラリ
// ---------------------------------------------------------------------------
function renderLibrary() {
  setTitle('ライブラリ');
  const tabs = [['want', '観たい'], ['watching', '視聴中'], ['completed', '完走'], ['dropped', '中断'], ['movies', '観た映画']];
  const titles = [...S.titles.values()];
  let list = [];
  const tile = (t, sub) => `<a class="tile" href="#/title/${t.id}">${posterHTML(t, '', 'w185')}<div class="tile-name">${esc(t.name)}</div><div class="tile-sub">${sub || ''}</div></a>`;
  if (UI.libTab === 'want') {
    list = titles.filter(t => t.wantToWatch).sort((a, b) => b.wantToWatch - a.wantToWatch).map(t => tile(t, kindBadge(t.kind)));
  } else if (UI.libTab === 'movies') {
    list = titles.filter(t => t.kind === 'movie').map(t => ({ t, logs: movieLogsOf(t.id) })).filter(x => x.logs.length)
      .sort((a, b) => b.logs[0].watchedOn.localeCompare(a.logs[0].watchedOn))
      .map(({ t, logs }) => tile(t, `${logs[0].rating ? starsHTML(logs[0].rating) : fmtDate(logs[0].watchedOn)}${logs.length > 1 ? ` <span class="muted">×${logs.length}</span>` : ''}`));
  } else {
    list = titles.filter(t => t.kind === 'tv').map(t => ({ t, tr: trackingOf(t.id) })).filter(x => x.tr?.status === UI.libTab)
      .sort((a, b) => (b.tr.updatedAt || 0) - (a.tr.updatedAt || 0))
      .map(({ t, tr }) => { const total = totalEps(t); return tile(t, tr.rating ? starsHTML(tr.rating) : total ? `${watchedCount(tr, t)}/${total}話` : ''); });
  }
  view.innerHTML = `<div class="seg scroll">${tabs.map(([k, l]) => `<button class="${UI.libTab === k ? 'on' : ''}" data-action="lib-tab" data-tab="${k}">${l}</button>`).join('')}</div>
    ${list.length ? `<div class="grid">${list.join('')}</div>` : '<p class="empty small">まだありません。</p>'}`;
}

// ---------------------------------------------------------------------------
// 統計
// ---------------------------------------------------------------------------
function renderStats() {
  setTitle('統計');
  const years = new Set([String(new Date().getFullYear())]);
  for (const l of S.movieLogs.values()) years.add(l.watchedOn.slice(0, 4));
  for (const w of S.episodeWatches.values()) years.add(w.watchedOn.slice(0, 4));
  const Y = UI.statsYear;
  const inY = d => Y === 'all' || (d || '').startsWith(Y);
  const logs = [...S.movieLogs.values()].filter(l => inY(l.watchedOn));
  const eps = [...S.episodeWatches.values()].filter(w => inY(w.watchedOn));
  const mvMin = logs.reduce((a, l) => a + (S.titles.get(l.titleId)?.runtime || 0), 0);
  const epMin = eps.reduce((a, w) => a + (S.titles.get(w.titleId)?.runtime || DEFAULT_EP_MIN), 0);
  const completed = [...S.trackings.values()].filter(t => t.status === 'completed' && inY(t.finishedOn)).length;
  const hours = Math.round((mvMin + epMin) / 60);

  // 月別（全期間なら年別）
  let buckets;
  if (Y === 'all') {
    const ys = [...years].sort();
    buckets = ys.map(y => ({ key: y, short: "'" + y.slice(2), label: y + '年' }));
  } else {
    buckets = Array.from({ length: 12 }, (_, i) => ({ key: `${Y}-${String(i + 1).padStart(2, '0')}`, short: String(i + 1), label: `${i + 1}月` }));
  }
  const keyOf = d => Y === 'all' ? d.slice(0, 4) : d.slice(0, 7);
  const count = (arr, k) => arr.filter(x => keyOf(x.watchedOn) === k).length;
  const mvBars = buckets.map(b => ({ ...b, v: count(logs, b.key) }));
  const epBars = buckets.map(b => ({ ...b, v: count(eps, b.key) }));

  // 評価の分布
  const rated = logs.filter(l => l.rating != null);
  const dist = Array.from({ length: 10 }, (_, i) => { const r = (i + 1) / 2; return { label: r.toFixed(1), v: rated.filter(l => l.rating === r).length }; }).reverse();
  const avg = rated.length ? (rated.reduce((a, l) => a + l.rating, 0) / rated.length).toFixed(2) : '—';

  // ジャンル（作品単位で数える）
  const seen = new Set([...logs.map(l => l.titleId), ...eps.map(w => w.titleId)]);
  const g = new Map();
  for (const id of seen) for (const name of S.titles.get(id)?.genres || []) g.set(name, (g.get(name) || 0) + 1);
  const genres = [...g.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([label, v]) => ({ label, v }));

  // 高評価
  const best = new Map();
  for (const l of rated) { const cur = best.get(l.titleId); if (!cur || l.rating > cur.rating) best.set(l.titleId, l); }
  const top = [...best.values()].sort((a, b) => b.rating - a.rating || b.watchedOn.localeCompare(a.watchedOn)).slice(0, 5);

  view.innerHTML = `
    <div class="stats-head"><select id="year">${[...years].sort().reverse().map(y => `<option value="${y}" ${Y === y ? 'selected' : ''}>${y}年</option>`).join('')}<option value="all" ${Y === 'all' ? 'selected' : ''}>全期間</option></select></div>
    <div class="chips">
      <div class="chip"><b>${logs.length}</b><span>映画（本）</span></div>
      <div class="chip"><b>${eps.length}</b><span>ドラマ（話）</span></div>
      <div class="chip"><b>${completed}</b><span>完走</span></div>
      <div class="chip"><b>${hours}</b><span>視聴時間（時間）</span></div>
    </div>
    <section class="card"><h3>映画 ${Y === 'all' ? '年別' : '月別'}</h3>${vbars(mvBars)}</section>
    <section class="card"><h3>ドラマ ${Y === 'all' ? '年別' : '月別'}（話数）</h3>${vbars(epBars, 'tv')}</section>
    <section class="card"><h3>映画の評価 <span class="small muted">平均 ${avg}</span></h3>${rated.length ? hbars(dist) : '<p class="small muted">評価した記録がありません</p>'}</section>
    <section class="card"><h3>よく観たジャンル</h3>${genres.length ? hbars(genres, '作品') : '<p class="small muted">データがありません</p>'}</section>
    ${top.length ? `<section class="card"><h3>高評価の映画</h3><div class="list">${top.map(l => { const t = S.titles.get(l.titleId); return `<a class="row" href="#/title/${t.id}">${posterHTML(t, 'thumb', 'w92')}<div class="row-body"><div class="row-title">${esc(t.name)}</div><div class="row-meta">${starsHTML(l.rating)}</div></div></a>`; }).join('')}</div></section>` : ''}
    <p class="small muted">※ 話の長さが分からないドラマは1話${DEFAULT_EP_MIN}分として計算しています。</p>`;
  $('#year').addEventListener('change', e => { UI.statsYear = e.target.value; rerender(); });
}

function vbars(items, cls = '') {
  const max = Math.max(1, ...items.map(i => i.v));
  return `<div class="vbars ${cls}">${items.map(i => `<div class="vcol" title="${esc(i.label)}：${i.v}">
    <div class="vval">${i.v || ''}</div><div class="vbar" style="height:${Math.round(i.v / max * 100)}px"></div><div class="vlab">${esc(i.short)}</div></div>`).join('')}</div>`;
}
function hbars(items, unit = '') {
  const max = Math.max(1, ...items.map(i => i.v));
  return `<div class="hbars">${items.map(i => `<div class="hrow"><span class="hlab">${esc(i.label)}</span><span class="htrack"><span class="hbar" style="width:${i.v / max * 100}%"></span></span><span class="hval">${i.v}${unit}</span></div>`).join('')}</div>`;
}

// ---------------------------------------------------------------------------
// 手入力
// ---------------------------------------------------------------------------
function renderManual(token, id) {
  const t = id ? S.titles.get(id) : null;
  if (id && (!t || t.source !== 'manual')) { view.innerHTML = '<p class="empty">この作品は編集できません。</p>'; return; }
  setTitle(t ? '作品情報を編集' : '手入力で登録');
  const kind = t?.kind || (UI.type === 'tv' ? 'tv' : 'movie');
  view.innerHTML = `<form id="manual" class="card form">
    <div class="seg">
      <label class="radio"><input type="radio" name="kind" value="movie" ${kind === 'movie' ? 'checked' : ''} ${t ? 'disabled' : ''}><span>映画</span></label>
      <label class="radio"><input type="radio" name="kind" value="tv" ${kind === 'tv' ? 'checked' : ''} ${t ? 'disabled' : ''}><span>ドラマ</span></label>
    </div>
    <label>タイトル<input name="name" required value="${esc(t?.name || UI.q || '')}"></label>
    <div class="grid2">
      <label>公開年<input name="year" type="number" inputmode="numeric" min="1880" max="2100" value="${t?.year || ''}"></label>
      <label><span id="rt-label">${kind === 'tv' ? '1話の長さ（分）' : '上映時間（分）'}</span><input name="runtime" type="number" inputmode="numeric" min="1" value="${t?.runtime || ''}"></label>
    </div>
    <label class="tv-only" ${kind === 'tv' ? '' : 'hidden'}>各シーズンの話数（カンマ区切り）<input name="seasons" placeholder="例：10, 12（シーズン1が10話、シーズン2が12話）" value="${t?.seasons ? t.seasons.map(s => s.count).join(', ') : ''}"></label>
    <label>ジャンル（カンマ区切り）<input name="genres" placeholder="例：ドラマ, コメディ" value="${esc((t?.genres || []).join(', '))}"></label>
    <label><span id="dir-label">${kind === 'tv' ? '制作' : '監督'}</span><input name="directors" value="${esc((t?.directors || []).join(', '))}"></label>
    <label>ポスター画像（任意）<input type="file" name="poster" accept="image/*"></label>
    ${t?.posterData ? '<p class="small muted">画像を選ばなければ今のポスターのままです。</p>' : ''}
    <div class="actions"><button class="primary">保存</button></div>
  </form>`;
  const form = $('#manual');
  form.addEventListener('change', e => {
    if (e.target.name !== 'kind') return;
    const tv = e.target.value === 'tv';
    $('.tv-only', form).hidden = !tv;
    $('#rt-label').textContent = tv ? '1話の長さ（分）' : '上映時間（分）';
    $('#dir-label').textContent = tv ? '制作' : '監督';
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(form);
    const k = t ? t.kind : fd.get('kind');
    const list = s => (s || '').split(/[,、，]/).map(x => x.trim()).filter(Boolean);
    const obj = {
      ...(t || {}),
      id: t?.id || 'manual-' + uid(), source: 'manual', kind: k,
      name: fd.get('name').trim(),
      year: fd.get('year') ? Number(fd.get('year')) : null,
      runtime: fd.get('runtime') ? Number(fd.get('runtime')) : null,
      genres: list(fd.get('genres')), directors: list(fd.get('directors')),
      wantToWatch: t?.wantToWatch ?? null, createdAt: t?.createdAt || Date.now(),
    };
    if (k === 'tv') obj.seasons = list(fd.get('seasons')).map(Number).filter(n => n > 0).map((count, i) => ({ n: i + 1, count }));
    const file = fd.get('poster');
    if (file && file.size) {
      try { obj.posterData = await shrinkImage(file); } catch { toast('画像を読み込めませんでした'); }
    }
    await save('titles', obj);
    toast('保存しました');
    location.replace('#/title/' + obj.id);
  });
}

async function shrinkImage(file, maxW = 342) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, maxW / img.naturalWidth);
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.8);
  } finally { URL.revokeObjectURL(url); }
}

// ---------------------------------------------------------------------------
// 設定・バックアップ
// ---------------------------------------------------------------------------
function renderSettings() {
  setTitle('設定');
  const lb = localStorage.getItem('lastBackup');
  const tvCount = new Set([...S.trackings.values()].map(t => t.titleId)).size;
  view.innerHTML = `
    <section class="card"><h3>TMDb APIキー</h3>
      <p class="small muted">作品の検索に使います。キーはこの端末の中だけに保存され、GitHub のファイルには含まれません。</p>
      <form id="keyform" class="form">
        <input name="key" type="password" placeholder="APIキー または APIの読み取りアクセストークン" value="${esc(localStorage.getItem('tmdbKey') || '')}" autocomplete="off" autocapitalize="off" spellcheck="false">
        <div class="actions"><button class="primary">保存して接続テスト</button></div>
      </form>
      <p class="small muted">取得方法：themoviedb.org でアカウントを作成 → 設定 → API から「開発者（個人・非商用）」で申請します。</p>
    </section>
    <section class="card"><h3>バックアップ</h3>
      <p>最後のバックアップ：${lb ? fmtDateTime(lb) : 'まだありません'}</p>
      <p class="small muted">記録はこの端末のブラウザ内にあります。ホーム画面のアイコンを削除するとデータも消えるので、ときどき書き出して「ファイル」アプリ（iCloud Drive）に保存してください。</p>
      <div class="actions"><button class="primary" data-action="export">バックアップを書き出す</button><button data-action="import">バックアップから復元</button></div>
      <input type="file" id="importfile" accept="application/json,.json" hidden>
    </section>
    <section class="card"><h3>データ</h3>
      <p class="small">作品 ${S.titles.size}件 ／ 映画の記録 ${S.movieLogs.size}件 ／ ドラマ ${tvCount}作品・${S.episodeWatches.size}話</p>
      <p class="small muted" id="persist"></p>
    </section>
    <section class="card"><h3>このアプリについて</h3>
      <p class="small">作品情報と画像は <a href="https://www.themoviedb.org/" target="_blank" rel="noopener">TMDb（The Movie Database）</a> から取得しています。</p>
      <p class="small muted">This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
    </section>`;
  $('#keyform').addEventListener('submit', async e => {
    e.preventDefault();
    const k = new FormData(e.target).get('key').trim();
    localStorage.setItem('tmdbKey', k); tmdb.setKey(k);
    if (!k) { toast('APIキーを削除しました'); return; }
    try { await tmdb.test(); toast('接続できました'); }
    catch (err) { toast(err.message); }
  });
  $('#importfile').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (f) try { await importBackup(f); } catch (err) { toast('復元できませんでした: ' + err.message); }
  });
  navigator.storage?.persisted?.().then(p => {
    const el = $('#persist');
    if (el) el.textContent = p ? '保存領域：消えにくい設定になっています' : '保存領域：通常（ホーム画面に追加して使うと消えにくくなります）';
  });
}

async function exportBackup() {
  const data = {};
  for (const s of STORES) data[s] = [...S[s].values()];
  const json = JSON.stringify({ app: 'kansho-note', version: 1, exportedAt: new Date().toISOString(), data });
  const name = `kansho-note-backup-${today()}.json`;
  const blob = new Blob([json], { type: 'application/json' });
  const markDone = () => { localStorage.setItem('lastBackup', String(Date.now())); toast('書き出しました'); rerender(); };
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); markDone(); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  markDone();
}

async function importBackup(file) {
  const j = JSON.parse(await file.text());
  if (j.app !== 'kansho-note' || !j.data) throw new Error('鑑賞ノートのバックアップではありません');
  const d = j.data;
  const when = j.exportedAt ? fmtDateTime(Date.parse(j.exportedAt)) : '不明';
  if (!confirm(`${when} のバックアップで、今のデータを置き換えます。\n（映画の記録 ${d.movieLogs?.length || 0}件・エピソード ${d.episodeWatches?.length || 0}話）\nよろしいですか？`)) return;
  await db.replaceAll(d);
  for (const s of STORES) { S[s].clear(); for (const o of d[s] || []) S[s].set(o.id, o); }
  toast('復元しました');
  rerender();
}

// ---------------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------------
async function init() {
  tmdb.setKey(localStorage.getItem('tmdbKey') || '');
  const all = await db.loadAll();
  for (const s of STORES) for (const o of all[s] || []) S[s].set(o.id, o);
  window.addEventListener('hashchange', route);
  if (!location.hash) location.replace('#/home');
  route();
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}
init().catch(e => { console.error(e); view.innerHTML = `<p class="empty">起動できませんでした：${esc(e.message)}</p>`; });
