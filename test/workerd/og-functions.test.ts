// デッキの OGP（Pages Functions）を、本番と同じ workerd の上で動かす（docs/SPEC.md 3.8）。
// Node と Workers では fetch などの振る舞いがちがう（例: redirect: 'error' は互換フラグなしの Workers では例外になる）。
// Node だけのテストでは本番だけで起きる失敗を捕まえられないので、ここで本物の実行環境を通す。
// - Functions は Pages の本番と同じく `wrangler pages functions build` でまとめ、本番と同じ互換日付・フラグの Miniflare で動かす
// - 外への通信は outboundService で受けて、にせの返事をする（ネットには出ない）
// - 失敗したときに、黙って共通の OGP に戻していないこと（ログ・no-store・失敗を覚えないこと）を確かめる
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS } from './runtime';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const PDS = 'https://pds.test';
const ORIGIN = 'https://ankiat.test';
const UPDATED = '2026-12-01T00:00:00.000Z';
const html = readFileSync('src/app.html', 'utf8');
const font = readFileSync('test/workerd/fixtures/noto-sans-jp-subset.ttf');
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** PDS が落ちているか（502 を返す） */
let pdsDown = false;
const logs: { level: string; message: string }[] = [];

const deckRecord = { name: '英単語テスト', cardCount: 2, chunkCount: 1, updatedAt: UPDATED };

async function outbound(req: Request): Promise<Response> {
	const url = new URL(req.url);
	if (url.href === `https://plc.directory/${DID}`) {
		return Response.json({
			alsoKnownAs: ['at://alice.test'],
			service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }]
		});
	}
	if (url.origin === PDS && url.pathname === '/xrpc/com.atproto.repo.getRecord') {
		if (pdsDown) return new Response('upstream error', { status: 502 });
		const rkey = url.searchParams.get('rkey') ?? '';
		const collection = url.searchParams.get('collection');
		if (rkey.startsWith('missing')) return Response.json({ error: 'RecordNotFound' }, { status: 400 });
		if (collection === 'com.suibari.ankiat.deck') return Response.json({ value: deckRecord });
		if (collection === 'com.suibari.ankiat.cardChunk') return Response.json({ value: { cards: [{ front: 'apple' }] } });
	}
	if (url.origin === 'https://fonts.googleapis.com') {
		return new Response(`@font-face { src: url(https://fonts.gstatic.com/fixture.ttf) format('truetype'); }`, {
			headers: { 'content-type': 'text/css' }
		});
	}
	if (url.href === 'https://fonts.gstatic.com/fixture.ttf') {
		return new Response(font, { headers: { 'content-type': 'font/ttf' } });
	}
	// アバター（public.api.bsky.app）などは「なし」
	return new Response('{}', { status: 404 });
}

/** 静的ファイル（Pages の ASSETS）。SPA なので、ファイルにないパスは index.html を返す */
async function assets(req: Request): Promise<Response> {
	const url = new URL(req.url);
	if (url.pathname === '/og.png') return new Response(new Uint8Array(PNG_SIGNATURE), { headers: { 'content-type': 'image/png' } });
	return new Response(html, {
		headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=0, must-revalidate' }
	});
}

let mf: Miniflare;
let outdir: string;

beforeAll(async () => {
	outdir = mkdtempSync(join(tmpdir(), 'ankiat-functions-'));
	// Pages の本番のビルドと同じく、functions/ を 1 つの Worker にまとめる
	execFileSync(
		'node_modules/.bin/wrangler',
		[
			'pages',
			'functions',
			'build',
			'functions',
			'--outdir',
			outdir,
			'--compatibility-date',
			COMPATIBILITY_DATE,
			...COMPATIBILITY_FLAGS.flatMap((f) => ['--compatibility-flags', f])
		],
		{ stdio: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }
	);
	mf = new Miniflare(
		convertV4MiniflareOptions({
			// まとめた Worker（index.js）と、satori・resvg の WebAssembly
			modulesRoot: outdir,
			modules: [
				{ type: 'ESModule', path: join(outdir, 'index.js') },
				...readdirSync(outdir)
					.filter((f) => f.endsWith('.wasm'))
					.map((f) => ({ type: 'CompiledWasm' as const, path: join(outdir, f) }))
			],
			compatibilityDate: COMPATIBILITY_DATE,
			compatibilityFlags: COMPATIBILITY_FLAGS,
			serviceBindings: { ASSETS: assets },
			outboundService: outbound,
			handleStructuredLogs: (log: { level: string; message: string }) => {
				logs.push({ level: log.level, message: log.message });
			}
		} as Parameters<typeof convertV4MiniflareOptions>[0])
	);
	await mf.ready;
}, 120_000);

afterAll(async () => {
	await mf?.dispose();
	if (outdir) rmSync(outdir, { recursive: true, force: true });
});

beforeEach(() => {
	pdsDown = false;
	logs.length = 0;
});

const get = (path: string) =>
	mf.dispatchFetch(`${ORIGIN}${path}`, {
		redirect: 'manual',
		headers: { 'user-agent': 'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1)' }
	});
const meta = (src: string, key: string) =>
	src.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`))?.[1]?.replace(/&amp;/g, '&');
/** ログが出るのを少し待つ（構造化ログは非同期に届く） */
async function logsFor(path: string) {
	for (let i = 0; i < 50 && !logs.some((l) => l.message.includes(path)); i++) await new Promise((r) => setTimeout(r, 20));
	return logs.filter((l) => l.message.includes(path));
}

describe('デッキのページ /deck/{did}/{rkey}（workerd の上で）', () => {
	it('デッキの OGP に書き換える', async () => {
		const res = await get(`/deck/${DID}/page1`);
		const text = await res.text();
		expect(res.status).toBe(200);
		expect(text).toContain('<title>英単語テスト | AnkiAt</title>');
		expect(meta(text, 'og:title')).toBe('英単語テスト | AnkiAt');
		expect(meta(text, 'og:image')).toBe(`${ORIGIN}/og/deck/${DID}/page1.png?v=${encodeURIComponent(UPDATED)}`);
		expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
	});

	it('PDS の障害では共通の OGP に戻すが、ログに残し、キャッシュさせず、失敗も覚えない', async () => {
		const path = `/deck/${DID}/page-down`;
		pdsDown = true;
		const res = await get(path);
		const text = await res.text();
		expect(res.status).toBe(200);
		expect(meta(text, 'og:image')).toBe('https://ankiat.suibari.com/og.png');
		expect(res.headers.get('cache-control')).toBe('no-store');
		const logged = await logsFor(path);
		expect(logged).toHaveLength(1);
		expect(logged[0].level).toBe('error');
		expect(logged[0].message).toContain(`[ankiat] og page fallback: ${path}: deck fetch failed`);
		expect(logged[0].message).toContain('HTTP 502');

		// PDS が直ったら、10 分待たずにすぐデッキの OGP になる
		pdsDown = false;
		const again = await get(path);
		expect(meta(await again.text(), 'og:title')).toBe('英単語テスト | AnkiAt');
	});

	it('デッキがないときも、ログに残してキャッシュさせない', async () => {
		const path = `/deck/${DID}/missing-page`;
		const res = await get(path);
		expect(meta(await res.text(), 'og:image')).toBe('https://ankiat.suibari.com/og.png');
		expect(res.headers.get('cache-control')).toBe('no-store');
		const logged = await logsFor(path);
		expect(logged.map((l) => l.level)).toEqual(['warn']);
		expect(logged[0].message).toContain('deck not found');
	});
});

describe('デッキの OGP 画像 /og/deck/{did}/{rkey}.png（workerd の上で）', () => {
	it('1200×630 の PNG を描いて返す（satori + resvg の WebAssembly が本番と同じ環境で動く）', async () => {
		const path = `/og/deck/${DID}/image1.png`;
		const res = await get(`${path}?v=${encodeURIComponent(UPDATED)}`);
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('image/png');
		expect(res.headers.get('cache-control')).toBe('public, max-age=86400');
		const png = new Uint8Array(await res.arrayBuffer());
		expect([...png.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
		const view = new DataView(png.buffer, png.byteOffset);
		expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);
		expect(await logsFor(path)).toEqual([]);
	});

	it('PDS の障害では og.png へ 302 するが、ログに残し、no-store で、失敗も覚えない', async () => {
		const path = `/og/deck/${DID}/image-down.png`;
		pdsDown = true;
		const res = await get(path);
		expect(res.status).toBe(302);
		expect(res.headers.get('location')).toBe(`${ORIGIN}/og.png`);
		expect(res.headers.get('cache-control')).toBe('no-store');
		const logged = await logsFor(path);
		expect(logged).toHaveLength(1);
		expect(logged[0].level).toBe('error');
		expect(logged[0].message).toContain(`[ankiat] og image fallback: ${path}: deck fetch failed`);
		expect(logged[0].message).toContain('HTTP 502');

		pdsDown = false;
		const again = await get(path);
		expect(again.status).toBe(200);
		expect(again.headers.get('content-type')).toBe('image/png');
	});

	it('デッキがないときも、ログに残して no-store で 302 する', async () => {
		const path = `/og/deck/${DID}/missing-image.png`;
		const res = await get(path);
		expect(res.status).toBe(302);
		expect(res.headers.get('cache-control')).toBe('no-store');
		const logged = await logsFor(path);
		expect(logged.map((l) => l.level)).toEqual(['warn']);
		expect(logged[0].message).toContain('deck not found');
	});
});

describe('テストの実行環境が本番とそろっている', () => {
	it('pages:dev の互換日付が本番（runtime.ts）と同じ', () => {
		const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
		expect(pkg.scripts['pages:dev']).toContain(`--compatibility-date ${COMPATIBILITY_DATE}`);
	});

	it('miniflare は wrangler が使うものと同じ版（ずれると、本番とちがう workerd で確かめることになる）', () => {
		const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
		const wrangler = JSON.parse(readFileSync('node_modules/wrangler/package.json', 'utf8'));
		expect(pkg.devDependencies.miniflare).toBe(wrangler.dependencies.miniflare);
	});
});
