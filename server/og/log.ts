/**
 * OGP の Functions で、共通の OGP に戻したときのログ（docs/SPEC.md 3.8）。
 * 黙って戻すと、デッキのカードが作られていないことに気づけないので、必ずここを通す。
 * 出すのはパスとエラーの要約だけ（パスはもともと公開のデッキの URL）。
 */
export function errorSummary(e: unknown): string {
	if (e instanceof Error) return `${e.name}: ${e.message}`.slice(0, 300);
	return String(e).slice(0, 300);
}

/** reason: なぜ戻したか（例: 'deck not found'）。e があればエラーとして出す */
export function logFallback(kind: 'page' | 'image', path: string, reason: string, e?: unknown): void {
	const line = `[ankiat] og ${kind} fallback: ${path}: ${reason}${e === undefined ? '' : ` (${errorSummary(e)})`}`;
	if (e === undefined) console.warn(line);
	else console.error(line);
}
