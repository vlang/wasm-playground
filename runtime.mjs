// Supports both WASI stdout modules and zero-import freestanding WASM modules
// (with optional `__v_canvas_fb` / `sim_fb_ptr` or `sim_pixel` canvas bridges).

export function detectCanvasMode(exports) {
	if (!exports) return null;
	if (typeof exports.__v_canvas_fb === 'function' || typeof exports.sim_fb_ptr === 'function') {
		return 'framebuffer';
	}
	if (typeof exports.sim_pixel === 'function') {
		return 'pixel';
	}
	return null;
}

export async function instantiateWasm(bytes, onOutput = () => {}) {
	const module = await WebAssembly.compile(bytes);
	const moduleImports = WebAssembly.Module.imports(module);
	const needsWasi = moduleImports.some((imp) => imp.module === 'wasi_snapshot_preview1');
	const decoders = new Map([[1, new TextDecoder()], [2, new TextDecoder()]]);
	let instance;
	let outputBytes = 0;

	const wasiImports = {
		wasi_snapshot_preview1: {
			fd_write(fd, iovs, count, written) {
				if (!decoders.has(fd)) return 8; // WASI EBADF
				const memory = instance.exports.memory.buffer;
				const view = new DataView(memory);
				// Reject invalid guest pointers with WASI EFAULT before writing output.
				const inBounds = (ptr, size) => ptr <= memory.byteLength && size <= memory.byteLength - ptr;
				iovs >>>= 0;
				count >>>= 0;
				written >>>= 0;
				if (!inBounds(iovs, count * 8) || !inBounds(written, 4)) return 21;
				const chunks = [];
				let total = 0;
				for (let i = 0; i < count; i++) {
					const ptr = view.getUint32(iovs + i * 8, true);
					const length = view.getUint32(iovs + i * 8 + 4, true);
					if (!inBounds(ptr, length)) return 21;
					total += length;
					chunks.push(new Uint8Array(memory, ptr, length));
				}
				outputBytes += total;
				if (outputBytes > 1024 * 1024) throw new Error('Output exceeded 1 MiB. Stop or shorten the program.');
				for (const chunk of chunks) {
					const text = decoders.get(fd).decode(chunk, { stream: true });
					if (text) onOutput(text);
				}
				view.setUint32(written, total, true);
				return 0;
			},
		},
	};

	const importObject = moduleImports.length === 0 ? {} : (needsWasi ? wasiImports : {});
	instance = await WebAssembly.instantiate(module, importObject);
	if (!(instance.exports.memory instanceof WebAssembly.Memory)) {
		throw new Error('The compiled program must export memory and a _start function (or canvas bridge exports).');
	}
	const canvasMode = detectCanvasMode(instance.exports);
	const flushOutput = () => {
		for (const decoder of decoders.values()) {
			const text = decoder.decode();
			if (text) onOutput(text);
		}
	};
	return { instance, module, imports: moduleImports, hasWasi: needsWasi, canvasMode, flushOutput };
}

export async function runWasm(bytes, onOutput = () => {}) {
	const { instance, imports, canvasMode, flushOutput } = await instantiateWasm(bytes, onOutput);
	if (typeof instance.exports._start !== 'function' && !canvasMode) {
		throw new Error('The compiled program must export memory and a _start function (or canvas bridge exports).');
	}
	if (typeof instance.exports._start === 'function') {
		instance.exports._start();
	}
	flushOutput();
	return { instance, imports, canvasMode };
}

export function createCanvasSession(instance, canvas, importsCount = 0) {
	const exports = instance.exports;
	const mode = detectCanvasMode(exports);
	if (!mode) {
		throw new Error('Module does not export __v_canvas_fb, sim_fb_ptr, or sim_pixel.');
	}
	const width = typeof exports.__v_canvas_width === 'function'
		? exports.__v_canvas_width()
		: (typeof exports.sim_width === 'function' ? exports.sim_width() : 160);
	const height = typeof exports.__v_canvas_height === 'function'
		? exports.__v_canvas_height()
		: (typeof exports.sim_height === 'function' ? exports.sim_height() : 100);

	const hasDom = Boolean(canvas && typeof document !== 'undefined' && typeof document.createElement === 'function');
	const ctx = canvas?.getContext('2d', { alpha: false }) ?? null;
	const simCanvas = hasDom ? document.createElement('canvas') : null;
	const simCtx = simCanvas?.getContext('2d') ?? null;
	const bloomCanvas = hasDom ? document.createElement('canvas') : null;
	const bloomCtx = bloomCanvas?.getContext('2d') ?? null;
	if (simCanvas) {
		simCanvas.width = width;
		simCanvas.height = height;
	}
	if (bloomCanvas) {
		bloomCanvas.width = Math.max(64, width >> 1);
		bloomCanvas.height = Math.max(40, height >> 1);
	}
	function syncDisplaySize() {
		if (!hasDom || !canvas) return;
		const rect = canvas.getBoundingClientRect?.();
		const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
		const targetW = Math.max(320, Math.round(((rect && rect.width) || width * 4) * dpr));
		const targetH = Math.max(200, Math.round(((rect && rect.height) || height * 4) * dpr));
		if (canvas.width !== targetW || canvas.height !== targetH) {
			canvas.width = targetW;
			canvas.height = targetH;
		}
	}
	let observer;
	if (canvas) {
		if (hasDom) {
			syncDisplaySize();
			if (typeof ResizeObserver !== 'undefined') {
				observer = new ResizeObserver(() => {
					syncDisplaySize();
					if (imageData) composite();
				});
				observer.observe(canvas);
			}
		} else {
			canvas.width = width;
			canvas.height = height;
		}
	}
	let imageData = simCtx ? simCtx.createImageData(width, height) : (ctx ? ctx.createImageData(width, height) : null);
	let pixelBuf = mode === 'pixel' ? new Uint32Array(width * height) : null;

	const handle = typeof exports.sim_init === 'function' ? exports.sim_init(0) : 0;
	const initialMemBytes = exports.memory.buffer.byteLength;
	let tick = 0;
	let lastStepMs = 0;

	function composite() {
		if (!ctx || !canvas || !simCanvas) return;
		const dw = canvas.width;
		const dh = canvas.height;
		ctx.globalCompositeOperation = 'source-over';
		ctx.globalAlpha = 1;
		ctx.filter = 'none';
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(simCanvas, 0, 0, dw, dh);
		if (bloomCtx && bloomCanvas && bloomCanvas.width > 0 && bloomCanvas.height > 0) {
			bloomCtx.globalCompositeOperation = 'source-over';
			bloomCtx.imageSmoothingEnabled = true;
			bloomCtx.imageSmoothingQuality = 'medium';
			bloomCtx.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
			bloomCtx.drawImage(simCanvas, 0, 0, bloomCanvas.width, bloomCanvas.height);
			ctx.save();
			ctx.globalCompositeOperation = 'screen';
			ctx.globalAlpha = 0.28;
			ctx.filter = 'blur(8px)';
			ctx.drawImage(bloomCanvas, 0, 0, dw, dh);
			ctx.restore();
		}
	}

	function fbPointer() {
		if (typeof exports.__v_canvas_fb === 'function') return exports.__v_canvas_fb(handle);
		return exports.sim_fb_ptr(handle);
	}

	function step(substeps = 1) {
		const t0 = performance.now();
		if (mode === 'framebuffer') {
			if (typeof exports.__v_canvas_step === 'function') {
				exports.__v_canvas_step(handle, substeps);
			} else if (typeof exports.sim_step === 'function') {
				exports.sim_step(handle, substeps);
			}
			tick = typeof exports.sim_step_count === 'function' ? exports.sim_step_count(handle) : tick + 1;
		} else {
			tick += substeps;
			let idx = 0;
			for (let y = 0; y < height; y++) {
				for (let x = 0; x < width; x++) {
					pixelBuf[idx++] = exports.sim_pixel(x, y, tick) >>> 0;
				}
			}
		}
		lastStepMs = performance.now() - t0;
	}

	function render() {
		if (!ctx || !imageData) return;
		if (mode === 'framebuffer') {
			const ptr = fbPointer() >>> 0;
			// Always re-acquire the view from current memory.buffer in case memory grew.
			const view = new Uint8ClampedArray(exports.memory.buffer, ptr, width * height * 4);
			imageData.data.set(view);
		} else {
			const bytes = new Uint8ClampedArray(pixelBuf.buffer);
			imageData.data.set(bytes);
		}
		if (simCtx) {
			simCtx.putImageData(imageData, 0, 0);
			composite();
		} else {
			ctx.putImageData(imageData, 0, 0);
		}
	}

	function ripple(nx, ny, strength = 2.6, radius = 0.08) {
		if (typeof exports.sim_ripple === 'function') {
			exports.sim_ripple(handle, nx, ny, strength, radius);
		}
	}

	function reset() {
		if (typeof exports.sim_reset === 'function') {
			exports.sim_reset(handle, 0);
			tick = 0;
		} else {
			tick = 0;
		}
		if (mode === 'pixel') step(1);
		render();
	}

	function getMetrics() {
		const memBytes = exports.memory.buffer.byteLength;
		return {
			mode,
			width,
			height,
			tick,
			stepMs: lastStepMs,
			importsCount,
			memBytes,
			memGrowth: memBytes - initialMemBytes,
			checksum: typeof exports.sim_checksum === 'function' ? (exports.sim_checksum(handle) >>> 0) : null,
		};
	}

	if (mode === 'pixel') step(1);
	render();

	return { mode, width, height, step, render, ripple, reset, getMetrics, dispose: () => observer?.disconnect() };
}
