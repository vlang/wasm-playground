import { createCanvasSession, runWasm } from './runtime.mjs';

const source = document.getElementById('source');
const output = document.getElementById('output');
const status = document.getElementById('status');
const example = document.getElementById('example');
const run = document.getElementById('run');
const stop = document.getElementById('stop');
const loadWasmBtn = document.getElementById('load-wasm-btn');
const loadWasmInput = document.getElementById('load-wasm');
const canvasPanel = document.getElementById('canvas-panel');
const canvas = document.getElementById('canvas');
const canvasTelemetry = document.getElementById('canvas-telemetry');
const canvasToggle = document.getElementById('canvas-toggle');
const canvasStep = document.getElementById('canvas-step');
const canvasReset = document.getElementById('canvas-reset');

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const waveExample = `@[export: 'sim_width']
pub fn sim_width() int {
	return 160
}

@[export: 'sim_height']
pub fn sim_height() int {
	return 100
}

fn isqrt(n int) int {
	if n <= 0 {
		return 0
	}
	mut x := n
	mut y := (x + 1) >> 1
	for y < x {
		x = y
		y = (x + n / x) >> 1
	}
	return x
}

fn tri_wave(phase int) int {
	p := phase & 255
	if p < 128 {
		return p * 2 - 128
	}
	return (255 - p) * 2 - 128
}

@[export: 'sim_pixel']
pub fn sim_pixel(x int, y int, frame int) int {
	dx1 := x - 52
	dy1 := y - 50
	dx2 := x - 108
	dy2 := y - 50
	d1 := isqrt(dx1 * dx1 + dy1 * dy1)
	d2 := isqrt(dx2 * dx2 + dy2 * dy2)
	w1 := tri_wave(d1 * 14 - frame * 6)
	w2 := tri_wave(d2 * 14 - frame * 6)
	sum := (w1 + w2) >> 1
	mag := if sum < 0 { -sum } else { sum }
	r := (mag * 3) >> 2
	g := 40 + ((mag * 3) >> 1)
	b := 70 + mag + (if sum > 0 { sum >> 1 } else { 0 })
	rr := if r > 255 { 255 } else { r }
	gg := if g > 255 { 255 } else { g }
	bb := if b > 255 { 255 } else { b }
	return (0xff << 24) | (bb << 16) | (gg << 8) | rr
}

fn main() {}
`;

const examples = {
	hello: source.value,
	squares: `fn main() {
	for number in 1 .. 6 {
		println(number * number)
	}
}
`,
	fibonacci: `fn fibonacci(n int) int {
	if n < 2 {
		return n
	}
	return fibonacci(n - 1) + fibonacci(n - 2)
}

fn main() {
	for number in 0 .. 12 {
		println(fibonacci(number))
	}
}
`,
	wave: waveExample,
	fluid_soa: null,
};

let worker = null;
let canvasSession = null;
let runId = 0;
let canvasRaf = 0;
let canvasPaused = reducedMotion.matches;

function stopCanvas() {
	if (canvasRaf) {
		cancelAnimationFrame(canvasRaf);
		canvasRaf = 0;
	}
	canvasSession?.dispose();
	canvasSession = null;
	stop.disabled = true;
	runId++;
}

function updateCanvasTelemetry() {
	if (!canvasSession || !canvasTelemetry) return;
	const m = canvasSession.getMetrics();
	canvasTelemetry.textContent =
		`${m.mode} · ${m.width}x${m.height} · ${m.importsCount} imports · `
		+ `${m.stepMs.toFixed(2)} ms/step · ${m.memGrowth} B growth · tick #${m.tick}`;
}

function syncCanvasToggle() {
	if (!canvasToggle) return;
	canvasToggle.setAttribute('aria-pressed', String(canvasPaused));
	canvasToggle.textContent = canvasPaused ? 'Play' : 'Pause';
}

function tickCanvas() {
	canvasRaf = 0;
	if (!canvasSession || canvasPaused || document.hidden) return;
	canvasSession.step(1);
	canvasSession.render();
	updateCanvasTelemetry();
	canvasRaf = requestAnimationFrame(tickCanvas);
}

async function startWasmModule(bytes, label, id) {
	if (id !== runId) return;
	let outputChunks = '';
	const { instance, imports, canvasMode } = await runWasm(bytes, (text) => {
		if (id !== runId) return;
		outputChunks += text;
		output.textContent += text;
		output.scrollTop = output.scrollHeight;
	});
	if (id !== runId) return;
	if (canvasMode) {
		canvasPanel.hidden = false;
		canvasSession = createCanvasSession(instance, canvas, imports.length);
		canvasPaused = reducedMotion.matches;
		syncCanvasToggle();
		updateCanvasTelemetry();
		if (!canvasPaused) {
			canvasRaf = requestAnimationFrame(tickCanvas);
		}
		if (!outputChunks) {
			output.textContent =
				`[${label}] mode=${canvasMode}, imports=${imports.length}, `
				+ `size=${(bytes.byteLength / 1024).toFixed(1)} KB\n`;
		}
	} else {
		canvasPanel.hidden = true;
	}
}

function finish(message) {
	if (worker) {
		worker.terminate();
		worker = null;
	}
	run.disabled = false;
	stop.disabled = !canvasSession;
	example.disabled = false;
	if (loadWasmBtn) loadWasmBtn.disabled = false;
	status.textContent = message;
}

function fail(message) {
	output.textContent += `${output.textContent && !output.textContent.endsWith('\n') ? '\n' : ''}${message}\n`;
	finish('Failed. See the output for details.');
}

async function loadFluidPresetSource() {
	if (examples.fluid_soa !== null) return examples.fluid_soa;
	const res = await fetch('./examples/fluid_wave_soa.v');
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	examples.fluid_soa = await res.text();
	return examples.fluid_soa;
}

function beginRun() {
	stopCanvas();
	canvasPanel.hidden = true;
	output.textContent = '';
	run.disabled = true;
	stop.disabled = false;
	example.disabled = true;
	if (loadWasmBtn) loadWasmBtn.disabled = true;

	return runId;
}

async function runSource() {
	if (run.disabled) return;
	if (!source.value.trim()) {
		status.textContent = 'Write a V program before running.';
		source.focus();
		return;
	}
	const id = beginRun();
	if (example.value === 'fluid_soa' && examples.fluid_soa && source.value === examples.fluid_soa) {
		try {
			status.textContent = 'Loading freestanding SoA WASM…';
			const res = await fetch('./examples/fluid_wave_soa.wasm');
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const bytes = new Uint8Array(await res.arrayBuffer());
			await startWasmModule(bytes, 'fluid_wave_soa.wasm', id);
			if (id !== runId) return;
			finish('Running freestanding SoA fluid simulation.');
		} catch (error) {
			if (id === runId) fail(`Could not run freestanding fluid WASM: ${error.message}`);
		}
		return;
	}

	status.textContent = 'Loading the V compiler…';
	try {
		const current = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
		worker = current;
		current.onmessage = async ({ data }) => {
			if (worker !== current) return;
			switch (data.type) {
				case 'status':
					status.textContent = data.message;
					break;
				case 'output':
					output.textContent += data.text;
					output.scrollTop = output.scrollHeight;
					break;
				case 'canvas': {
					try {
						const bytes = new Uint8Array(data.bytes);
						await startWasmModule(bytes, 'compiled WASM', id);
						if (id !== runId) return;
						finish('Running canvas.');
					} catch (error) {
						if (id === runId) fail(error.message || String(error));
					}
					break;
				}
				case 'done':
					finish('Finished.');
					break;
				case 'error':
					fail(data.message);
					break;
			}
		};
		current.onerror = (event) => {
			if (worker !== current) return;
			event.preventDefault();
			fail(event.message || 'Could not load the playground worker. Serve this directory over HTTP and try again.');
		};
		current.onmessageerror = () => {
			if (worker === current) fail('Could not read a response from the playground worker.');
		};
		current.postMessage({ type: 'run', source: source.value });
	} catch (error) {
		fail(`Could not start the playground: ${error.message}. Serve this directory over HTTP and try again.`);
	}
}

example.addEventListener('change', async () => {
	stopCanvas();
	canvasPanel.hidden = true;
	if (example.value === 'fluid_soa') {
		try {
			source.value = await loadFluidPresetSource();
		} catch (error) {
			status.textContent = `Could not load example source: ${error.message}`;
		}
	} else {
		source.value = examples[example.value];
	}
});
run.addEventListener('click', runSource);
stop.addEventListener('click', () => {
	stopCanvas();
	finish('Stopped.');
});
loadWasmBtn?.addEventListener('click', () => loadWasmInput?.click());
loadWasmInput?.addEventListener('change', async () => {
	const file = loadWasmInput.files?.[0];
	if (!file || run.disabled) return;
	const id = beginRun();
	try {
		const bytes = new Uint8Array(await file.arrayBuffer());
		await startWasmModule(bytes, file.name, id);
		if (id !== runId) return;
		finish(`Loaded ${file.name}.`);
	} catch (error) {
		if (id === runId) fail(`Could not load ${file.name}: ${error.message}`);
	} finally {
		loadWasmInput.value = '';
	}
});
canvasToggle?.addEventListener('click', () => {
	if (!canvasSession) return;
	canvasPaused = !canvasPaused;
	syncCanvasToggle();
	if (!canvasPaused && !canvasRaf) {
		canvasRaf = requestAnimationFrame(tickCanvas);
	} else if (canvasPaused && canvasRaf) {
		cancelAnimationFrame(canvasRaf);
		canvasRaf = 0;
	}
});
canvasStep?.addEventListener('click', () => {
	if (!canvasSession) return;
	canvasSession.step(1);
	canvasSession.render();
	updateCanvasTelemetry();
});
canvasReset?.addEventListener('click', () => {
	if (!canvasSession) return;
	canvasSession.reset();
	updateCanvasTelemetry();
});
let pointerDown = false;
let lastPointerNx = 0.5;
let lastPointerNy = 0.5;
function injectCanvasRipple(event, isInitial = false) {
	if (!canvasSession || !canvas) return;
	const rect = canvas.getBoundingClientRect();
	if (!rect.width || !rect.height) return;
	const nx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
	const ny = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
	if (isInitial) {
		canvasSession.ripple(nx, ny, 2.8, 0.08);
	} else {
		const dist = Math.hypot(nx - lastPointerNx, ny - lastPointerNy);
		const steps = Math.max(1, Math.min(12, Math.ceil(dist / 0.02)));
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			canvasSession.ripple(
				lastPointerNx + (nx - lastPointerNx) * t,
				lastPointerNy + (ny - lastPointerNy) * t,
				1.8,
				0.06,
			);
		}
	}
	lastPointerNx = nx;
	lastPointerNy = ny;
	if (canvasPaused) {
		canvasSession.step(1);
		canvasSession.render();
		updateCanvasTelemetry();
	}
}
canvas?.addEventListener('pointerdown', (event) => {
	pointerDown = true;
	canvas.setPointerCapture?.(event.pointerId);
	injectCanvasRipple(event, true);
});
canvas?.addEventListener('pointermove', (event) => {
	if (pointerDown) injectCanvasRipple(event, false);
});
canvas?.addEventListener('pointerup', () => {
	pointerDown = false;
});
canvas?.addEventListener('pointercancel', () => {
	pointerDown = false;
});
document.addEventListener('visibilitychange', () => {
	if (!document.hidden && canvasSession && !canvasPaused && !canvasRaf) {
		canvasRaf = requestAnimationFrame(tickCanvas);
	}
});
source.addEventListener('keydown', (event) => {
	if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
		event.preventDefault();
		runSource();
	}
});
