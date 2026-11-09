// Foundry's noise(uv): the four lattice values random(floor(uv) + corner) mixed with smoothstep weights. Bilinear
// filtering of the lattice texture (random at every lattice point of its period 1000, REPEAT) at the
// smoothstep-warped position computes exactly that mix.
uniform sampler2D noiseTexture;
float noise(in vec2 uv) {
	vec2 f = fract(uv);
	return texture2D(noiseTexture, (floor(uv) + 0.5 + f * f * (3.0 - 2.0 * f)) * 0.001).r;
}
