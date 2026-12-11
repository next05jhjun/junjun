// ツミケシ：納品書を読み取るAIの中継所（Cloudflare Workers に貼り付けて使う）
//
// ・AIの鍵（ANTHROPIC_API_KEY）は Cloudflare の「シークレット」に入れる。このファイルやアプリには書かない
// ・ツミケシにログインしていて、そのお店のメンバーの人だけ使える（ALLOWED_SALONS を入れたら、そのお店だけ）
// ・写真はAIに渡すだけで、どこにも保存しない
//
// Cloudflare の「設定 → 変数とシークレット」に入れるもの
//   ANTHROPIC_API_KEY  … シークレット（Claude の鍵）
//   ALLOWED_SALONS     … 省略可。使ってよいお店のID（カンマ区切り）。空なら、ログインしたお店のメンバー全員
//   ALLOWED_ORIGINS    … 省略可。既定は https://next05jhjun.github.io
//   MODEL              … 省略可。既定は claude-opus-5-5（読み取りの正確さ優先）。安くしたいときは claude-haiku-5-5

const PROJECT_ID = 'salon-stock-fbd9b';

const SYSTEM = `あなたは日本の美容室・理容室に届いた「納品書」の写真を読み取るアシスタントです。
写真の納品書から、仕入先・納品日・伝票番号・品目（商品名・数量・単価・金額）を読み取り、決められたJSONで返します。

守ること
- 写真に書かれていることだけを書く。読めない・書かれていない項目は推測で埋めない（文字は ""、数は 0）
- 品目は、納品書の明細の行を上から順に1行ずつ。送料・値引き・消費税・小計・合計の行は lines に入れない（送料や値引きは note に一言書く）
- qty は数量（個・本・箱など）。箱や「×12」のように入り数が書かれていても、納品書の数量の欄の数をそのまま入れ、入り数は unitNote に書く
- unitPrice は1つあたりの単価（税抜で書かれていれば税抜のまま）。amount はその行の金額。どちらか片方しか無ければ、ある方だけ入れる
- taxIncluded は、単価が税込で書かれていると判断できれば true、税抜または不明なら false
- date は YYYY-MM-DD。和暦（令和8年＝2026年）は西暦に直す。年が書かれていなければ ""
- supplier は納品書を出した会社（発行元）の名前。宛先（このお店の名前）と間違えない。「この店の仕入先」の一覧に同じ会社があれば、その書き方に合わせる
- 各品目について「この店の商品」の一覧から同じ商品を探し、見つかれば matchId にその id を入れる。メーカー・商品名・色番号・容量が合っているものだけ。迷うものや無いものは "" にする（間違って結び付けるより、空の方がよい）
- JANコード（8桁か13桁の数字）が品目に印字されていれば jan に入れる。無ければ ""
- confidence は、写真全体の読み取りやすさ（high：はっきり読める／mid：一部あやしい／low：ぼやけ・欠け・斜めで読みにくい）`;

const LINE = { type: 'object', additionalProperties: false,
  required: ['name', 'qty', 'unitPrice', 'amount', 'unitNote', 'jan', 'matchId'],
  properties: {
    name: { type: 'string', description: '納品書に書かれた商品名（そのまま）' },
    qty: { type: 'number' }, unitPrice: { type: 'number' }, amount: { type: 'number' },
    unitNote: { type: 'string', description: '入り数・色番号などの補足。無ければ ""' },
    jan: { type: 'string' }, matchId: { type: 'string' },
  } };
const SCHEMA = { type: 'object', additionalProperties: false,
  required: ['supplier', 'date', 'slip', 'taxIncluded', 'lines', 'note', 'confidence'],
  properties: {
    supplier: { type: 'string' }, date: { type: 'string' }, slip: { type: 'string', description: '伝票番号' },
    taxIncluded: { type: 'boolean' }, lines: { type: 'array', items: LINE },
    note: { type: 'string', description: '送料・値引き・読めなかった所など、気をつけることを短く' },
    confidence: { type: 'string', enum: ['high', 'mid', 'low'] },
  } };

// 断られたときに、別のモデルでやり直せるモデル（サーバー側のフォールバック）
const FALLBACK_OK = /^claude-(opus-5-5|opus-5|sonnet-5-5|fable-5)/;
const b64pad = (x) => { x = x.replace(/-/g, '+').replace(/_/g, '/'); return x + '='.repeat((4 - x.length % 4) % 4); };
const s = (v, n) => String(v == null ? '' : v).slice(0, n);

export default {
  async fetch(req, env) {
    const origins = (env.ALLOWED_ORIGINS || 'https://next05jhjun.github.io').split(',').map(x => x.trim());
    const origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': origins.includes(origin) ? origin : origins[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    const out = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return out({ error: 'POST で送ってください' }, 405);
    if (!origins.includes(origin)) return out({ error: 'このサイトからは使えません' }, 403);
    if (!env.ANTHROPIC_API_KEY) return out({ error: '中継所にAIの鍵が入っていません' }, 500);

    const idToken = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let b; try { b = await req.json(); } catch (e) { return out({ error: '送られた内容が読めません' }, 400); }
    const salon = s(b.salon, 80);
    if (!idToken || !/^[A-Za-z0-9_-]{1,80}$/.test(salon)) return out({ error: 'ログインとお店の情報がありません' }, 401);
    const allowed = (env.ALLOWED_SALONS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(salon)) return out({ error: 'このお店はまだ使えるように設定されていません（お店のID：' + salon + '）' }, 403);

    // だれか → そのお店のメンバーか。ログインの鍵が本物かどうかは Firestore が確かめる（偽物なら読めない）
    let uid = '';
    try { const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64pad(idToken.split('.')[1])), c => c.charCodeAt(0)))); if (p.aud === PROJECT_ID) uid = p.user_id || p.sub || ''; } catch (e) {}
    if (!/^[A-Za-z0-9]{1,128}$/.test(uid)) return out({ error: 'ログインの情報が読めません。もう一度ログインしてください' }, 401);
    const mem = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/salons/${salon}/members/${uid}`, {
      headers: { Authorization: 'Bearer ' + idToken } });
    if (!mem.ok) return out({ error: 'このお店のメンバーではありません' }, 403);

    // 中身のチェック（写真は1〜3枚：納品書が2枚以上にわたるとき）
    const imgs = Array.isArray(b.images) ? b.images.slice(0, 3) : [];
    if (!imgs.length || imgs.some(x => !x || !/^image\/(jpeg|png|webp)$/.test(x.media_type) || typeof x.data !== 'string' || x.data.length > 5_000_000))
      return out({ error: '納品書の写真がありません' }, 400);
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 1500).map(d => ({ id: s(d.id, 40), name: s(d.name, 80), sup: s(d.sup, 40) })).filter(d => d.id && d.name);
    const sups = (Array.isArray(b.suppliers) ? b.suppliers : []).slice(0, 100).map(x => s(x, 40)).filter(Boolean);
    const details = [
      '【この店の仕入先】' + (sups.join('、') || 'まだ無い'),
      '【この店の商品】（id / 商品名 / 仕入先）',
      ...(items.length ? items.map(d => `- ${d.id} / ${d.name}${d.sup ? ' / ' + d.sup : ''}`) : ['まだ無い']),
      '',
      '【今日の日付】' + s(b.today, 10),
    ].join('\n');

    const model = env.MODEL || 'claude-opus-5-5';
    const useFallback = FALLBACK_OK.test(model);
    const headers = { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2026-10-21' };
    if (useFallback) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    const body = {
      model,
      max_tokens: 16000,
      system: SYSTEM,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: [
        ...imgs.flatMap((x, i) => [{ type: 'text', text: imgs.length > 1 ? `納品書 ${i + 1}枚目` : '納品書' }, { type: 'image', source: { type: 'base64', media_type: x.media_type, data: x.data } }]),
        { type: 'text', text: details },
      ] }],
    };
    if (useFallback) body.fallbacks = 'default';

    const ar = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
    const aj = await ar.json().catch(() => ({}));
    if (!ar.ok) {
      const m = (aj.error && aj.error.message) || ('HTTP ' + ar.status);
      return out({ error: ar.status === 429 ? 'AIが混んでいます。少し待ってもう一度押してください'
        : /credit|billing/i.test(m) ? 'AIの残高が足りません（Claude の管理画面で確認）' : 'AIでエラー：' + m }, 502);
    }
    if (aj.stop_reason === 'refusal') return out({ error: 'AIがこの写真には答えられませんでした。撮り直して試してください' }, 422);
    if (aj.stop_reason === 'max_tokens') return out({ error: 'AIの答えが長すぎて途中で切れました。納品書を2回に分けて撮ってください' }, 502);
    const text = (aj.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    let slip; try { slip = JSON.parse(text); } catch (e) { return out({ error: 'AIの答えが読めませんでした。もう一度押してください' }, 502); }
    return out({ slip, model: aj.model, usage: aj.usage });
  },
};
