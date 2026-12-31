import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasSession, detectCanvasMode, runWasm } from '../runtime.mjs';
import createCompiler from '../build/compiler.mjs';

// 1. Verify freestanding zero-import linear-memory framebuffer module (examples/fluid_wave_soa.wasm)
const fluidBytes = readFileSync(new URL('../examples/fluid_wave_soa.wasm', import.meta.url));
assert.equal(WebAssembly.validate(fluidBytes), true, 'fluid_wave_soa.wasm must validate');
let out = '';
const fluidRun = await runWasm(fluidBytes, (text) => {
	out += text;
});
assert.equal(fluidRun.imports.length, 0, 'fluid_wave_soa.wasm must have 0 imports');
assert.equal(fluidRun.canvasMode, 'framebuffer', 'must detect framebuffer canvas bridge');
assert.equal(out, '', 'zero-import module should emit no WASI stdout');

const session = createCanvasSession(fluidRun.instance, null, fluidRun.imports.length);
const m0 = session.getMetrics();
assert.equal(m0.width, 160);
assert.equal(m0.height, 100);
assert.equal(m0.memGrowth, 0);
session.ripple(0.5, 0.5, 2.5, 0.08);
for (let i = 0; i < 60; i++) session.step(1);
const m1 = session.getMetrics();
assert.equal(m1.tick, 60);
assert.equal(m1.memGrowth, 0, 'hot step loop must not grow linear memory');
assert.notEqual(m0.checksum, m1.checksum, 'checksum must evolve across simulation steps');

// 2. Verify compiler.mjs compiles both WASI stdout & freestanding zero-import pixel shader
const compiler = await createCompiler({
	noInitialRun: true,
	thisProgram: '/v/v',
	locateFile: (name) => fileURLToPath(new URL(`../build/${name}`, import.meta.url)),
	print: () => {},
	printErr: (t) => console.error(t),
	preRun: [(m) => {
		m.ENV.VEXE = '/v/v';
		m.ENV.VJOBS = '1';
		m.ENV.V_SKIP_VVMRC = '1';
		m.ENV.V_MACOS_V3_EMBEDDED = '1';
	}],
});
compiler.FS.mkdirTree('/playground');
compiler.FS.writeFile('/v/v', '');
compiler.FS.chdir('/v');

// 2a. WASI stdout hello
compiler.FS.writeFile('/playground/hello.v', "fn main() {\n\tprintln('hello_runtime_test')\n}\n");
assert.equal(
	compiler.callMain(['-silent', '-no-parallel', '-no-memory-limit', '-nocache', '-b', 'wasm', '-o', '/playground/hello.wasm', '/playground/hello.v']),
	0,
);
const helloBytes = new Uint8Array(compiler.FS.readFile('/playground/hello.wasm'));
let helloOut = '';
const helloRun = await runWasm(helloBytes, (t) => { helloOut += t; });
assert.equal(helloOut.trim(), 'hello_runtime_test');
assert.equal(helloRun.canvasMode, null);

// 2b. Zero-import sim_pixel freestanding shader
const waveSrc = `@[export: 'sim_width']
pub fn sim_width() int { return 64 }
@[export: 'sim_height']
pub fn sim_height() int { return 40 }
@[export: 'sim_pixel']
pub fn sim_pixel(x int, y int, frame int) int {
	return (0xff << 24) | (((x + frame) & 255) << 16) | ((y & 255) << 8) | 0x40
}
fn main() {}
`;
compiler.FS.writeFile('/playground/wave.v', waveSrc);
assert.equal(
	compiler.callMain(['-silent', '-no-parallel', '-no-memory-limit', '-nocache', '-b', 'wasm', '-o', '/playground/wave.wasm', '/playground/wave.v']),
	0,
);
const waveBytes = new Uint8Array(compiler.FS.readFile('/playground/wave.wasm'));
const waveRun = await runWasm(waveBytes);
assert.equal(waveRun.imports.length, 0, 'shader preset must compile with 0 host imports');
assert.equal(detectCanvasMode(waveRun.instance.exports), 'pixel');
const pixelSession = createCanvasSession(waveRun.instance, null, waveRun.imports.length);
pixelSession.step(1);
assert.equal(pixelSession.getMetrics().width, 64);
assert.equal(pixelSession.getMetrics().height, 40);
assert.equal(pixelSession.getMetrics().tick, 2);

console.log(JSON.stringify({
	ok: true,
	fluid_soa: { width: m1.width, height: m1.height, ticks: m1.tick, memGrowth: m1.memGrowth, cs0: m0.checksum, cs1: m1.checksum },
	hello: helloOut.trim(),
	pixel_shader: pixelSession.getMetrics(),
}, null, 2));
