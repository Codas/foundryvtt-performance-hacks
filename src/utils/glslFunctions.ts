/**
 * Return function defintion and body of a glsl function by name (from its return type to closing brace)
 **/
export function extractGlslFunction(source: string, name: string): string | null {
	const signature = new RegExp(`(^|[\\s;}])([A-Za-z_][A-Za-z0-9_]*\\s+${name}\\s*\\([^)]*\\)\\s*\\{)`, 'm')
	const match = signature.exec(source)
	if (!match) {
		return null
	}
	const start = match.index + match[1].length
	let depth = 0
	for (let i = source.indexOf('{', start); i < source.length; i++) {
		const char = source[i]
		if (char === '{') {
			depth++
		} else if (char === '}') {
			depth--
			if (depth === 0) {
				return source.slice(start, i + 1)
			}
		}
	}
	return null
}

/** Whether the function declared as signature (e.g. 'float random(in vec2 uv)') has the `expected` fingerprint */
export function glslFunctionMatches(source: string, signature: string, expected: string): boolean {
	const start = source.indexOf(signature)
	if (start < 0) {
		return false
	}
	const name = signature.slice(0, signature.indexOf('(')).trim().split(/\s+/).pop() as string
	const code = extractGlslFunction(source.slice(start), name)
	return code !== null && glslFingerprint(code) === expected
}

/** hash of the code without comments and whitespace differences (8 hex digits) */
export function glslFingerprint(code: string): string {
	const normalized = code
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '')
		.replace(/\s+/g, ' ')
		.replace(/\s*([{}();,=+\-*/<>!?:[\]])\s*/g, '$1')
		.trim()
	let hash = 0x811c9dc5
	for (let i = 0; i < normalized.length; i++) {
		hash ^= normalized.charCodeAt(i)
		hash = Math.imul(hash, 0x01000193)
	}
	return (hash >>> 0).toString(16).padStart(8, '0')
}
