/**
 * 本番（Cloudflare Pages の bsky-ankiat）の Functions の実行設定。
 * リポジトリに wrangler.toml はなく、Pages のダッシュボードで決まっている。
 * 2026-12-17 に `wrangler pages download config bsky-ankiat` で確かめた値（互換フラグはなし）。
 * ダッシュボードで変えたら、ここと package.json の pages:dev もそろえる。
 */
export const COMPATIBILITY_DATE = '2026-11-20';
export const COMPATIBILITY_FLAGS: string[] = [];
