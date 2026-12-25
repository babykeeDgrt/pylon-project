/**
 * Copies text to the clipboard using `navigator.clipboard.writeText` with a DOM fallback
 * for non-HTTPS local origins where the async Clipboard API may be unavailable.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
	if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// Fall through to legacy textarea copy
		}
	}

	if (typeof document === 'undefined') return false;
	const textarea = document.createElement('textarea');
	textarea.value = text;
	textarea.setAttribute('readonly', '');
	textarea.style.position = 'fixed';
	textarea.style.top = '-9999px';
	textarea.style.left = '-9999px';
	textarea.style.opacity = '0';
	document.body.appendChild(textarea);
	textarea.select();

	let succeeded = false;
	try {
		succeeded = document.execCommand('copy');
	} catch {
		succeeded = false;
	} finally {
		document.body.removeChild(textarea);
	}
	return succeeded;
}
