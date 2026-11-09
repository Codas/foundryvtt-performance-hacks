import { extractGlslFunction, glslFingerprint } from 'src/utils/glslFunctions.ts'

/**
 * Certain animated lights in foundry use fbm noise very freely, which can put pressure on ALUs of lower-end
 * GPUs like the ones in integrated graphics and basically all Apple GPUs.
 *
 * Foundry already renderes the illumination lighting layer at reduced resolution because the coloration layer
 * blends the calculated noise after some more operations with the canvas background and the lights colour.
 * Because the coloration layer is essentially a blend with the background image that then gets composited with
 * the plain background image again, naively reducing the resolution for the whole coloration layer would result
 * in noticable artifacts especially around sharper edges and pronounced coloration effects.
 *
 * The key insight for this hack is, that most of the calculations do not depend on any colour or background
 * information (essentially the light field of the light) but only on time and UV coordiates
 * and can very well be calculated in a lower resolution beforehand and then read back from just before doing the
 * coloration pass in the lighting coloration shader.
 */

export const lightNoiseFields = {
	enabled: true,
	/** Only use light fields for lights larger than this (in device pixels) */
	minScreenSize: 128,
	/** Already patched shader classes */
	ready: [] as string[],
	/** Fingerprints found */
	fingerprints: {} as Record<string, string>,
}

type FieldSpec = {
	/** Function of Foundry's source that is patched; its fingerprint must match. */
	fn: string
	fingerprint: string
} & (
	| {
			/** The field function (GLSL) (`vec3 primeLightFieldsAt(in vec2 uv)`) */
			fieldsGlsl: string
			/** The replacement for `fn`, reading the fields using the fieldsGlsl function */
			replacement: string
	  }
	| {
			/** Foundry's code in `fn` computing the fields from vUvs and time; becomes the field function (as uv). */
			block: string
			/** The fields (vec3) from the block's variables. */
			returns: string
			/** Replaces the block in `fn`; the fields are in vec3 primeF. */
			reads: string
			/** Further replacements in `fn`. */
			edits?: [string, string][]
	  }
)

// add primeLightFieldsOn to allow for runtime switching
const FIELD_HEADER = /* glsl */ `
uniform sampler2D primeLightFields;
uniform bool primeLightFieldsOn;
`

// Ghost and fairy coloration: the same two distortions
const DISTORTION_READS = 'float distortion1 = primeF.x;\n      float distortion2 = primeF.y;'
const COLORATION_FIELDS = {
	block: /* glsl */ `
	float distortion1 = fbm(vec2(
        fbm(vUvs * 3.0 + time * 0.50),
        fbm((-vUvs + vec2(1.)) * 5.0 + time * INVTHREE)));

    float distortion2 = fbm(vec2(
        fbm(-vUvs * 3.0 + time * 0.50),
        fbm((-vUvs + vec2(1.)) * 5.0 - time * INVTHREE)));`,
	returns: 'vec3(distortion1, distortion2, fbm(vec2(time + distortion1, time + distortion2)))',
	reads: DISTORTION_READS,
	edits: [['uv *= fbm(vec2(time + distortion1, time + distortion2));', 'uv *= primeF.z;']] as [string, string][],
}

const SPECS: Record<string, FieldSpec> = {
	// fog() needs r.x, r.y and fbm(p + r)
	FogColorationShader: {
		fn: 'fog',
		fingerprint: 'c22d59d9',
		fieldsGlsl: /* glsl */ `
vec3 primeLightFieldsAt(in vec2 uv) {
    vec2 p = uv.xy * 8.0;
    float q = fbm(p - time * 0.1);
    vec2 r = vec2(fbm(p + q - time * 0.5 - p.x - p.y),
        fbm(p + q - time * 0.3));
  return vec3(r, fbm(p + r));
}
`,
		replacement: /* glsl */ `vec3 fog() {
      vec3 c1 = color * 0.60;
      vec3 c2 = color * 0.95;
      vec3 c3 = color * 0.50;
      vec3 c4 = color * 0.75;
      vec3 c5 = vec3(0.3);
      vec3 c6 = color;
      vec3 f = primeLightFieldsRead();
      vec2 r = f.xy;
      vec3 c = clamp(mix(c1, c2, f.z) + mix(c3, c4, r.x) - mix(c5, c6, r.y), vec3(0.0), vec3(1.0));
      return c;
    }`,
	},
	GhostLightColorationShader: { fn: 'main', fingerprint: '1a0e3cd1', ...COLORATION_FIELDS },
	FairyLightColorationShader: { fn: 'main', fingerprint: '64811bdc', ...COLORATION_FIELDS },
}

const READ = /* glsl */ `
vec3 primeLightFieldsRead() {
  return primeLightFieldsOn ? texture2D(primeLightFields, vUvs).rgb : primeLightFieldsAt(vUvs);
}
`

// ============================================================================
// #region Source patch

function patchSource(className: string, source: string): string {
	const spec = SPECS[className]
	const fn = extractGlslFunction(source, spec.fn)
	const fingerprint = fn ? glslFingerprint(fn) : 'missing'
	lightNoiseFields.fingerprints[className] = fingerprint
	if (!fn || fingerprint !== spec.fingerprint || !source.includes('varying vec2 vUvs;')) {
		return source
	}
	if ('replacement' in spec) {
		return source.replace(fn, `${FIELD_HEADER}${spec.fieldsGlsl}${READ}${spec.replacement}`)
	}
	const block = findCode(fn, spec.block)
	let patched = block === null ? null : fn.replace(block, `vec3 primeF = primeLightFieldsRead();\n      ${spec.reads}`)
	for (const [find, replace] of spec.edits ?? []) {
		const code = patched === null ? null : findCode(patched, find)
		patched = code === null || patched === null ? null : patched.replace(code, replace)
	}
	if (block === null || patched === null) {
		console.warn(`[PrimePerformance] lightNoiseFields: ${className} code not found`)
		return source
	}
	const fields = `vec3 primeLightFieldsAt(in vec2 uv) {\n  ${block.replace(/\bvUvs\b/g, 'uv')}\n  return ${spec.returns};\n}\n`
	return source.replace(fn, `${FIELD_HEADER}${fields}${READ}${patched}`)
}

/** find code in source (equal instructions, whitespace between them ignored) */
function findCode(source: string, code: string): string | null {
	const tokens = code.match(/\w+|\S/g) ?? []
	const pattern = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')
	return new RegExp(pattern).exec(source)?.[0] ?? null
}

// #endregion

// ============================================================================
// #region Fields pass

const FIELDS_VERTEX = /* glsl */ `precision highp float;
attribute vec2 aVertexPosition;
varying vec2 vPrimeFieldUv;
varying vec2 vSamplerUvs;
varying float vDepth;
void main() {
  vPrimeFieldUv = aVertexPosition;
  vSamplerUvs = aVertexPosition;
  vDepth = 0.0;
  gl_Position = vec4(aVertexPosition * 2.0 - 1.0, 0.0, 1.0);
}
`

const FIELDS_MAIN = /* glsl */ `varying vec2 vPrimeFieldUv;
void main() {
  vUvs = vPrimeFieldUv;
  gl_FragColor = vec4(primeLightFieldsAt(vUvs), 1.0);
}
`

const fieldsPrograms = new WeakMap<PIXI.Program, PIXI.Program | null>()
const fieldsShaders = new WeakMap<object, PIXI.Shader>()
const fieldsState = (() => {
	const state = PIXI.State.for2d()
	state.blend = false
	return state
})()
const quadGeometry = new PIXI.Geometry()
	.addAttribute('aVertexPosition', [0, 0, 1, 0, 1, 1, 0, 1], 2)
	.addIndex([0, 1, 2, 0, 2, 3])

/** The light's patched shader with lightFields hack applied */
function getFieldsShader(shader: any): PIXI.Shader | null {
	const program: PIXI.Program = shader.program
	const fieldsProgram = getFieldsProgram(program)
	if (!fieldsProgram) {
		return null
	}
	let fields = fieldsShaders.get(shader)
	if (fields?.program !== fieldsProgram) {
		fields = new PIXI.Shader(fieldsProgram, shader.uniforms)
		fieldsShaders.set(shader, fields)
	}
	return fields
}

function getFieldsProgram(program: PIXI.Program): PIXI.Program | null {
	if (fieldsPrograms.has(program)) {
		return fieldsPrograms.get(program) ?? null
	}
	let fields: PIXI.Program | null = null
	const source = program.fragmentSrc.replace(/^#define SHADER_NAME .*$/m, '').replace(/^precision \w+ float;$/m, '')
	const main = source.lastIndexOf('void main()')
	if (main >= 0 && source.includes('varying vec2 vUvs;') && !/^#version/m.test(source)) {
		const fragment = `precision highp float;\n${source.slice(0, main).replace('varying vec2 vUvs;', 'vec2 vUvs;')}${FIELDS_MAIN}`
		fields = PIXI.Program.from(FIELDS_VERTEX, fragment, 'PrimeLightFields')
	} else {
		console.warn('[PrimePerformance] lightNoiseFields: unexpected program layout')
	}
	fieldsPrograms.set(program, fields)
	return fields
}

type FieldEntry = { target: PIXI.RenderTexture; time: number; size: number; frame: number }

/** Field texture per light shader */
const entries = new Map<any, FieldEntry>()
/** Field textures of lights no longer drawn, by size, for reuse. */
const free = new Map<number, PIXI.RenderTexture[]>()
/** Shaders whose update() ran (setting their noise uniforms), with their class. */
const updated = new Map<any, string>()
let frame = 0
let listening: PIXI.Renderer | null = null

/** Whether a field texture is still usable (destroying a light's mesh will destroy its uniform textures with them). */
function alive(target: PIXI.RenderTexture): boolean {
	return !!target.baseTexture && !target.baseTexture.destroyed
}

function takeTarget(size: number): PIXI.RenderTexture {
	const list = free.get(size)
	while (list?.length) {
		const target = list.pop() as PIXI.RenderTexture
		if (alive(target)) {
			return target
		}
	}
	return PIXI.RenderTexture.create({
		width: size,
		height: size,
		resolution: 1,
		type: PIXI.TYPES.HALF_FLOAT,
		format: PIXI.FORMATS.RGBA,
		scaleMode: PIXI.SCALE_MODES.LINEAR,
		wrapMode: PIXI.WRAP_MODES.CLAMP,
	})
}

function release(target: PIXI.RenderTexture): void {
	if (!alive(target)) {
		return
	}
	const list = free.get(target.width) ?? []
	list.push(target)
	free.set(target.width, list)
}

/**
 * Size of the light field texture: the largest power of two up to half its square on screen (device px),
 * so between 1/4 and 1/2 of it per axis (at most MAX_FIELD_SIZE); 0 when the light is off screen or
 * smaller than `minScreenSize`.
 */
function fieldSize(source: any, renderer: PIXI.Renderer): number {
	const scale = canvas.stage.scale.x
	const radius = (source.radius ?? 0) * scale
	const center = canvas.stage.worldTransform.apply({ x: source.x, y: source.y })
	const { width, height } = renderer.screen
	if (center.x + radius < 0 || center.y + radius < 0 || center.x - radius > width || center.y - radius > height) {
		return 0
	}
	const onScreen = 2 * radius * renderer.resolution
	if (onScreen < lightNoiseFields.minScreenSize) {
		return 0
	}
	return Math.min(MAX_FIELD_SIZE, 2 ** Math.floor(Math.log2(onScreen) - 1))
}

/** Upper bound of the field size */
const MAX_FIELD_SIZE = 4096

/**
 * renders the fields of every light drawn with a patched shader at the start of each
 * render, before any layer is bound (also only when time or size changed, but that mainly
 * affects players with "animated lights" turned off... which now actually saves some gpu time)
 */
function prepareFields(): void {
	frame++
	if (lightNoiseFields.enabled && updated.size) {
		renderFields(canvas.app.renderer as PIXI.Renderer)
	}
	releaseUnused()
}

function renderFields(renderer: PIXI.Renderer): void {
	let pass: FieldsPass | null = null
	for (const source of (canvas.effects as any).lightSources ?? []) {
		if (!source.active) {
			continue
		}
		for (const name in source.layers) {
			const layer = source.layers[name]
			if (!isPatchedLayer(layer)) {
				continue
			}
			const shader = layer.shader
			const fields = getFieldsShader(shader)
			const entry = fields && entryToRender(shader, fieldSize(source, renderer))
			if (!entry) {
				continue
			}
			pass ??= beginFieldsPass(renderer)
			;(renderer.texture as any).unbind(entry.target.baseTexture)
			renderer.renderTexture.bind(entry.target)
			renderer.shader.bind(fields)
			renderer.geometry.bind(quadGeometry, fields)
			renderer.geometry.draw(PIXI.DRAW_MODES.TRIANGLES)
		}
	}
	if (pass) {
		endFieldsPass(renderer, pass)
	}
}

/**
 * Whether a light's layer is visible and drawn with a patched program this frame
 */
function isPatchedLayer(layer: any): boolean {
	const shader = layer?.shader
	// Foundry's original program (Ctrl+Shift+E) computes the fields itself
	return (
		!!shader &&
		updated.has(shader) &&
		layer.mesh?.visible !== false &&
		!!shader.program?.fragmentSrc?.includes('primeLightFields')
	)
}

/**
 * The shader's field entry when its fields have to be rendered (new, resized, changed time, ...) null ot herwise
 * Marks the entry as used in this frame
 */
function entryToRender(shader: any, size: number): FieldEntry | null {
	let entry = entries.get(shader)
	if (entry && !alive(entry.target)) {
		entries.delete(shader)
		entry = undefined
	}
	if (!size) {
		return null
	}
	const time = shader.uniforms.time
	if (entry?.size === size && entry.time === time) {
		entry.frame = frame
		return null
	}
	if (entry?.size !== size) {
		if (entry) {
			release(entry.target)
		}
		entry = { target: takeTarget(size), time, size, frame }
		entries.set(shader, entry)
	}
	entry.time = time
	entry.frame = frame
	return entry
}

/**
 * The render target bound before the fields pass
 */
type FieldsPass = { previous: any; sourceFrame: PIXI.Rectangle; destinationFrame: PIXI.Rectangle }

function beginFieldsPass(renderer: PIXI.Renderer): FieldsPass {
	renderer.batch.flush()
	renderer.state.set(fieldsState)
	const system = renderer.renderTexture
	return {
		previous: system.current,
		sourceFrame: system.sourceFrame.clone(),
		destinationFrame: system.destinationFrame.clone(),
	}
}

function endFieldsPass(renderer: PIXI.Renderer, { previous, sourceFrame, destinationFrame }: FieldsPass): void {
	// PIXI binds its own target after 'prerender' so the one bound before may be destroyed by now
	if (previous && alive(previous)) {
		renderer.renderTexture.bind(previous, sourceFrame, destinationFrame)
	} else {
		renderer.renderTexture.bind()
	}
}

/**
 * Release unused render targets and shaders
 */
function releaseUnused(): void {
	for (const [shader, entry] of entries) {
		if (entry.frame !== frame) {
			release(entry.target)
			entries.delete(shader)
		}
	}
	for (const shader of updated.keys()) {
		if (shader.program == null) {
			updated.delete(shader)
		}
	}
}

function useFields(shader: any, className: string): void {
	const uniforms = shader.uniforms
	if (!updated.has(shader)) {
		updated.set(shader, className)
	}
	const renderer = canvas.app.renderer as PIXI.Renderer
	if (listening !== renderer) {
		listening?.off('prerender', prepareFields)
		renderer.on('prerender', prepareFields)
		listening = renderer
	}
	const entry = entries.get(shader)
	const on = lightNoiseFields.enabled && !!entry && entry.time === uniforms.time
	uniforms.primeLightFields = on ? entry.target : PIXI.Texture.EMPTY
	uniforms.primeLightFieldsOn = on
}

// #endregion

export function patchLightFieldsSource(className: string, source: string): string {
	if (!SPECS[className]) {
		return source
	}
	const patched = patchSource(className, source)
	if (patched !== source && !lightNoiseFields.ready.includes(className)) {
		lightNoiseFields.ready.push(className)
	}
	return patched
}

/**
 * Called by the noise patch's update() wrapper after Foundry's update, right before the light draws.
 */
export function renderLightFields(shader: any, className: string): void {
	if (SPECS[className]) {
		useFields(shader, className)
	}
}
