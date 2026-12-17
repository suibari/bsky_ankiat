// 本番（または指定の URL）で、デッキのリンクのカード（OGP）が本当に作られているかを確かめる（docs/SPEC.md 3.8）。
// .github/workflows/card-health.yml が毎日実行する。デプロイのあとにも手で実行する:
//   node scripts/check-cards.mjs [サイトの URL] [デッキの持ち主のハンドル]
//   例）node scripts/check-cards.mjs http://127.0.0.1:8788 suibari.com
//
// - 使うのは、持ち主の「公開」デッキ（listed: false でないもの）だけ。新しく更新された順に最大 2 件
// - カードを読みに来る相手（Bluesky の Cardyb など）と同じく、クローラーの User-Agent で、Sec-Fetch-* なしで GET する
// - 出るべき内容は、Functions のコード（server/og/）を使わず、持ち主の PDS から直接求める（同じまちがいを二重に信じないため）
// - 共通の OGP（/og.png）に落ちていたら失敗（終了コード 1）
import http from 'node:http';
import https from 'node:https';

const site = (process.argv[2] ?? process.env.CARD_CHECK_SITE ?? 'https://ankiat.suibari.com').replace(/\/$/, '');
const actor = process.argv[3] ?? process.env.CARD_CHECK_ACTOR ?? 'suibari.com';
const UA = 'Mozilla/5.0 (compatible; ankiat-card-check/1.0; +https://github.com/suibari/bsky_ankiat)';
const DECK = 'com.suibari.ankiat.deck';
const MAX_DECKS = 2;

/** リダイレクトをたどらない GET（302 で /og.png に逃げていないかを見るため） */
function get(url, accept) {
	return new Promise((resolve, reject) => {
		const u = new URL(url);
		const req = (u.protocol === 'https:' ? https : http).get(
			u,
			{ headers: { 'user-agent': UA, accept }, timeout: 30_000 },
			(res) => {
				const chunks = [];
				res.on('data', (c) => chunks.push(c));
				res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			}
		);
		req.on('timeout', () => req.destroy(new Error(`timeout: ${url}`)));
		req.on('error', reject);
	});
}

async function json(url) {
	const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
	return res.json();
}

const xrpc = (base, method, params) => `${base}/xrpc/${method}?${new URLSearchParams(params)}`;
const unesc = (s) =>
	s?.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const meta = (html, key) => unesc(html.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`))?.[1]);

const profile = await json(xrpc('https://public.api.bsky.app', 'app.bsky.actor.getProfile', { actor }));
const did = profile.did;
const doc = await json(
	did.startsWith('did:web:') ? `https://${decodeURIComponent(did.slice(8))}/.well-known/did.json` : `https://plc.directory/${did}`
);
const pds = new URL(doc.service.find((s) => s.id.endsWith('#atproto_pds')).serviceEndpoint).origin;
const { records = [] } = await json(xrpc(pds, 'com.atproto.repo.listRecords', { repo: did, collection: DECK, limit: '50' }));
const decks = records
	.filter((r) => r.value?.listed !== false && typeof r.value?.name === 'string' && typeof r.value?.updatedAt === 'string')
	.sort((a, b) => b.value.updatedAt.localeCompare(a.value.updatedAt))
	.slice(0, MAX_DECKS);

if (decks.length === 0) {
	console.error(`✗ ${actor} に公開のデッキがないため、点検できません（点検に使うハンドルを見なおしてください）`);
	process.exit(1);
}

let failed = false;
const fail = (msg) => {
	failed = true;
	console.error(`  ✗ ${msg}`);
};

for (const r of decks) {
	const rkey = r.uri.split('/').pop();
	const { name, updatedAt } = r.value;
	const pageUrl = `${site}/deck/${did}/${rkey}`;
	const wantImage = `${site}/og/deck/${did}/${rkey}.png?v=${encodeURIComponent(updatedAt)}`;
	console.log(`- 「${name}」 ${pageUrl}`);

	const page = await get(pageUrl, 'text/html');
	const html = page.body.toString('utf8');
	const title = meta(html, 'og:title');
	const image = meta(html, 'og:image');
	if (page.status !== 200) fail(`ページが HTTP ${page.status}`);
	if (!image || /\/og\.png(\?|$)/.test(image)) {
		fail(`og:image が共通の画像に落ちています（${image ?? 'なし'}）`);
		continue;
	}
	if (image !== wantImage) fail(`og:image がちがいます\n      出ている: ${image}\n      出るべき: ${wantImage}`);
	if (!title?.startsWith(Array.from(name).slice(0, 70).join('')) || !title.endsWith(' | AnkiAt'))
		fail(`og:title がデッキ名になっていません（${title ?? 'なし'}）`);
	else console.log(`  ✓ og:title ${title}`);

	const img = await get(image, 'image/*');
	if (img.status !== 200) {
		fail(`画像が HTTP ${img.status}${img.headers.location ? ` → ${img.headers.location}` : ''}（生成に失敗して共通の og.png に逃げています）`);
		continue;
	}
	const png = img.body;
	const isPng = png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	const size = isPng ? [png.readUInt32BE(16), png.readUInt32BE(20)] : [];
	if (!String(img.headers['content-type']).startsWith('image/png') || !isPng) fail(`画像が PNG ではありません（${img.headers['content-type']}）`);
	else if (size[0] !== 1200 || size[1] !== 630) fail(`画像の大きさが ${size.join('×')}（1200×630 のはず）`);
	else console.log(`  ✓ og:image ${image}（PNG 1200×630、${png.length} bytes）`);
}

if (failed) {
	console.error('\nデッキのリンクのカードが作られていません。Cloudflare のログ（[ankiat] og … fallback）を確かめてください。');
	process.exit(1);
}
console.log('\nデッキのリンクのカードは正常です。');
