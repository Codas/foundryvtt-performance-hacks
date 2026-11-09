#version 300 es
#define SHADER_NAME generate-noise-lattice
precision highp float;

out vec4 fragColor;

// Foundry's noise with repeating values every 1000 units as in the original
float random(in vec2 uv) {
	uv = mod(uv, 1000.0f);
	return fract(dot(uv, vec2(5.23f, 2.89f) * fract((2.41f * uv.x + 2.27f * uv.y) * 251.19f)) * 551.83f);
}

void main() {
	fragColor = vec4(random(floor(gl_FragCoord.xy)), 0.0f, 0.0f, 1.0f);
}
