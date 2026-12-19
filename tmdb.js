// TMDb API クライアント。APIキーは端末の localStorage にだけ保存します（GitHub には載りません）。
const BASE = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';

let key = '';
export function setKey(k) { key = (k || '').trim(); }
export function hasKey() { return !!key; }

async function get(path, params = {}) {
  if (!key) throw new Error('APIキーが設定されていません');
  const u = new URL(BASE + path);
  u.searchParams.set('language', 'ja-JP');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const headers = { accept: 'application/json' };
  // 「APIの読み取りアクセストークン」(eyJ…) と「APIキー」(32文字) のどちらでも使えるようにする
  if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key;
  else u.searchParams.set('api_key', key);
  let r;
  try {
    r = await fetch(u, { headers });
  } catch {
    throw new Error('通信できませんでした（オフラインの可能性があります）');
  }
  if (r.status === 401) throw new Error('APIキーが正しくありません');
  if (r.status === 404) throw new Error('作品が見つかりませんでした');
  if (!r.ok) throw new Error('TMDb エラー（' + r.status + '）');
  return r.json();
}

// 同じ画面を開き直したときに再取得しないよう、起動中だけメモリに置いておく
const memo = new Map();
function cached(path, params) {
  const k = path + JSON.stringify(params || {});
  if (memo.has(k)) return memo.get(k);
  const p = get(path, params).catch(e => { memo.delete(k); throw e; });
  memo.set(k, p);
  return p;
}

export function test() { return get('/configuration'); }

export function search(query, type) {
  const path = type === 'movie' ? '/search/movie' : type === 'tv' ? '/search/tv' : '/search/multi';
  return get(path, { query, include_adult: 'false' });
}

export function movie(id) { return cached('/movie/' + id, { append_to_response: 'credits' }); }
export function tv(id) { return cached('/tv/' + id, { append_to_response: 'credits' }); }
export function season(id, n) { return cached(`/tv/${id}/season/${n}`); }

export function poster(path, size = 'w342') { return path ? IMG + size + path : ''; }
