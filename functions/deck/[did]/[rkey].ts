/**
 * デッキの URL に、デッキごとの OGP（タイトル・説明・画像）を入れて返す（docs/SPEC.md 3.8）。
 * 本体は静的 SPA のまま。取得に失敗したら、元の HTML をそのまま返す（ログに残し、キャッシュさせない）。
 */
import { fetchDeckSummary } from '../../../server/og/deck';
import { logFallback } from '../../../server/og/log';
import { buildMeta, type DeckSummary } from '../../../server/og/text';

const SUMMARY_TTL = 600;
const TIMEOUT_MS = 3000;

/** 取れたデッキの情報だけを 10 分キャッシュする（取れなかったことは覚えない。直ったらすぐに反映するため） */
async function cachedSummary(ctx: EventContext<unknown, string, unknown>, did: string, rkey: string) {
	const cache = caches.default;
	const key = new Request(new URL(`/__cache/deck-summary/${did}/${rkey}`, ctx.request.url));
	const hit = await cache.match(key);
	// 以前の版が覚えた null（取れなかったこと）は使わずに取りなおす
	const cached = hit ? ((await hit.json()) as DeckSummary | null) : null;
	if (cached) return cached;
	const summary = await fetchDeckSummary(did, rkey);
	if (!summary) return undefined;
	ctx.waitUntil(
		cache.put(
			key,
			new Response(JSON.stringify(summary), {
				headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${SUMMARY_TTL}` }
			})
		)
	);
	return summary;
}

const TIMEOUT = Symbol('timeout');

/** 元の HTML（共通の OGP）を、キャッシュさせずに返す */
function fallback(res: Response): Response {
	const out = new Response(res.body, res);
	out.headers.set('cache-control', 'no-store');
	return out;
}

export const onRequestGet: PagesFunction = async (ctx) => {
	const res = await ctx.next();
	if (!res.ok || !res.headers.get('content-type')?.includes('text/html')) return res;
	const { did, rkey } = ctx.params as { did: string; rkey: string };
	const path = new URL(ctx.request.url).pathname;

	let summary: DeckSummary | undefined;
	try {
		const got = await Promise.race([
			cachedSummary(ctx, did, rkey),
			new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), TIMEOUT_MS))
		]);
		if (got === TIMEOUT) {
			logFallback('page', path, `deck fetch timed out (${TIMEOUT_MS}ms)`);
			return fallback(res);
		}
		summary = got;
	} catch (e) {
		logFallback('page', path, 'deck fetch failed', e);
		return fallback(res);
	}
	if (!summary) {
		logFallback('page', path, 'deck not found');
		return fallback(res);
	}

	const meta = buildMeta(summary, new URL(ctx.request.url).origin);
	const setContent = (value: string) => ({
		element(e: Element) {
			e.setAttribute('content', value);
		}
	});
	const rewritten = new HTMLRewriter()
		.on('title', {
			element(e) {
				e.setInnerContent(meta.title);
			}
		})
		.on('meta[name="description"]', setContent(meta.description))
		.on('meta[property="og:title"]', setContent(meta.title))
		.on('meta[property="og:description"]', setContent(meta.description))
		.on('meta[property="og:url"]', setContent(meta.url))
		.on('meta[property="og:image"]', setContent(meta.image))
		.transform(res);
	const headers = new Headers(rewritten.headers);
	headers.set('cache-control', 'public, max-age=0, must-revalidate');
	return new Response(rewritten.body, { status: rewritten.status, headers });
};
