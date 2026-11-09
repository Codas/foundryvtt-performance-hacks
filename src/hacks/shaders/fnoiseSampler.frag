// Ember's fnoise: the lattice values random(floor(coords) + corner) mixed with Hermite weights, from the lattice
// texture as in noiseSampler.frag
uniform sampler2D noiseTexture;
float fnoise(in vec2 coords) {
	vec2 f = fract(coords);
	return texture2D(noiseTexture, (floor(coords) + 0.5 + f * f * (3.0 - 2.0 * f)) * 0.001).r;
}
