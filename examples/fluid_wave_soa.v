// Blood-inspired zero-allocation SoA freestanding V -> WASM wave & vorticity fluid simulation.
// Demonstrates linear-memory framebuffer rendering (`sim_fb_ptr`) with zero host imports.
// Compile: v -gc none -b wasm -prod -o examples/fluid_wave_soa.wasm examples/fluid_wave_soa.v

module main

const grid_w = 160
const grid_h = 100
const grid_len = 16000

pub struct FluidSoA {
pub mut:
	h0     [16000]f32
	h1     [16000]f32
	dye_r  [16000]f32
	dye_b  [16000]f32
	fb     [16000]u32
	tick   i32
	energy f32
}

@[inline]
fn clamp_f32(x f32, lo f32, hi f32) f32 {
	if x < lo {
		return lo
	}
	if x > hi {
		return hi
	}
	return x
}

@[inline]
fn clamp_i32(x i32, lo i32, hi i32) i32 {
	if x < lo {
		return lo
	}
	if x > hi {
		return hi
	}
	return x
}

@[inline]
fn fast_sin(x_in f32) f32 {
	mut x := x_in
	two_pi := f32(6.283185307)
	pi := f32(3.141592654)
	for x > pi {
		x -= two_pi
	}
	for x < -pi {
		x += two_pi
	}
	x2 := x * x
	return x * (f32(1.0) - x2 * (f32(0.16666667) - x2 * f32(0.00833333)))
}

@[inline]
fn pack_rgba(r i32, g i32, b i32) u32 {
	rr := u32(clamp_i32(r, 0, 255))
	gg := u32(clamp_i32(g, 0, 255))
	bb := u32(clamp_i32(b, 0, 255))
	return u32(0xff000000) | (bb << 16) | (gg << 8) | rr
}

@[export: 'sim_width']
pub fn sim_width() i32 {
	return grid_w
}

@[export: 'sim_height']
pub fn sim_height() i32 {
	return grid_h
}

@[export: 'sim_init']
pub fn sim_init() u32 {
	mut s := &FluidSoA{}
	handle := u32(voidptr(s))
	sim_reset(handle)
	return handle
}

@[export: 'sim_reset']
@[direct_array_access]
pub fn sim_reset(handle u32) {
	mut s := unsafe { &FluidSoA(voidptr(handle)) }
	s.tick = 0
	s.energy = f32(0.0)
	for i in 0 .. grid_len {
		s.h0[i] = f32(0.0)
		s.h1[i] = f32(0.0)
		s.dye_r[i] = f32(0.0)
		s.dye_b[i] = f32(0.0)
		s.fb[i] = u32(0xff231911)
	}
	sim_ripple(handle, f32(0.32), f32(0.50), f32(2.6), f32(0.08))
	sim_ripple(handle, f32(0.68), f32(0.50), f32(-2.6), f32(0.08))
	render_fb(handle)
}

@[export: 'sim_fb_ptr']
pub fn sim_fb_ptr(handle u32) &u32 {
	s := unsafe { &FluidSoA(voidptr(handle)) }
	return &s.fb[0]
}

@[export: 'sim_step_count']
pub fn sim_step_count(handle u32) i32 {
	s := unsafe { &FluidSoA(voidptr(handle)) }
	return s.tick
}

@[export: 'sim_energy']
pub fn sim_energy(handle u32) f32 {
	s := unsafe { &FluidSoA(voidptr(handle)) }
	return s.energy
}

@[export: 'sim_ripple']
@[direct_array_access]
pub fn sim_ripple(handle u32, nx f32, ny f32, strength f32, radius f32) {
	mut s := unsafe { &FluidSoA(voidptr(handle)) }
	cx := clamp_f32(nx, f32(0.03), f32(0.97)) * f32(grid_w - 1)
	cy := clamp_f32(ny, f32(0.03), f32(0.97)) * f32(grid_h - 1)
	rad := clamp_f32(radius, f32(0.02), f32(0.25)) * f32(grid_h)
	rad2 := rad * rad
	x0 := clamp_i32(i32(cx - rad - 1), 1, grid_w - 2)
	x1 := clamp_i32(i32(cx + rad + 1), 1, grid_w - 2)
	y0 := clamp_i32(i32(cy - rad - 1), 1, grid_h - 2)
	y1 := clamp_i32(i32(cy + rad + 1), 1, grid_h - 2)
	for y in y0 .. y1 + 1 {
		dy := f32(y) - cy
		row := y * grid_w
		for x in x0 .. x1 + 1 {
			dx := f32(x) - cx
			d2 := dx * dx + dy * dy
			if d2 < rad2 {
				falloff := f32(1.0) - d2 / rad2
				w := falloff * falloff
				idx := row + x
				s.h0[idx] = clamp_f32(s.h0[idx] + strength * w, f32(-3.5), f32(3.5))
				if strength >= 0 {
					s.dye_r[idx] = clamp_f32(s.dye_r[idx] + w * f32(0.9), f32(0.0), f32(1.5))
				} else {
					s.dye_b[idx] = clamp_f32(s.dye_b[idx] + w * f32(0.9), f32(0.0), f32(1.5))
				}
			}
		}
	}
}

@[direct_array_access]
fn render_fb(handle u32) {
	mut s := unsafe { &FluidSoA(voidptr(handle)) }
	for y in 0 .. grid_h {
		row := y * grid_w
		y_up := if y > 0 { (y - 1) * grid_w } else { row }
		y_dn := if y < grid_h - 1 { (y + 1) * grid_w } else { row }
		for x in 0 .. grid_w {
			idx := row + x
			h := s.h0[idx]
			x_l := if x > 0 { x - 1 } else { x }
			x_r := if x < grid_w - 1 { x + 1 } else { x }
			dx := s.h0[row + x_r] - s.h0[row + x_l]
			dy := s.h0[y_dn + x] - s.h0[y_up + x]
			slope := dx * dx + dy * dy
			spec := clamp_f32((dx * f32(-0.6) + dy * f32(-0.8)) * f32(1.5), f32(0.0), f32(1.3))
			dr := s.dye_r[idx]
			db := s.dye_b[idx]
			abs_h := if h < 0 { -h } else { h }
			r := i32(f32(15.0) + dr * f32(165.0) + spec * f32(95.0) + slope * f32(35.0))
			g := i32(f32(23.0) + (dr + db) * f32(68.0) + abs_h * f32(72.0) + spec * f32(115.0))
			b := i32(f32(38.0) + db * f32(175.0) + abs_h * f32(90.0) + spec * f32(130.0))
			s.fb[idx] = pack_rgba(r, g, b)
		}
	}
}

@[export: 'sim_step']
@[direct_array_access]
pub fn sim_step(handle u32, substeps i32) {
	mut s := unsafe { &FluidSoA(voidptr(handle)) }
	steps := clamp_i32(substeps, 1, 4)
	c2 := f32(0.21)
	for _ in 0 .. steps {
		s.tick++
		t := f32(s.tick) * f32(0.11)
		amp := fast_sin(t) * f32(0.16)
		x1 := grid_w / 3
		x2 := (grid_w * 2) / 3
		cy := grid_h / 2
		s.h0[cy * grid_w + x1] = clamp_f32(s.h0[cy * grid_w + x1] + amp, f32(-3.0), f32(3.0))
		s.h0[cy * grid_w + x2] = clamp_f32(s.h0[cy * grid_w + x2] - amp, f32(-3.0), f32(3.0))
		s.dye_r[cy * grid_w + x1] = clamp_f32(s.dye_r[cy * grid_w + x1] + f32(0.08), f32(0.0),
			f32(1.4))
		s.dye_b[cy * grid_w + x2] = clamp_f32(s.dye_b[cy * grid_w + x2] + f32(0.08), f32(0.0),
			f32(1.4))
		mut e_acc := f32(0.0)
		for y in 1 .. grid_h - 1 {
			row := y * grid_w
			up := row - grid_w
			dn := row + grid_w
			for x in 1 .. grid_w - 1 {
				idx := row + x
				center := s.h0[idx]
				axial := s.h0[idx - 1] + s.h0[idx + 1] + s.h0[up + x] + s.h0[dn + x]
				diag := s.h0[up + x - 1] + s.h0[up + x + 1] + s.h0[dn + x - 1] + s.h0[dn + x + 1]
				lap := axial * f32(0.8) + diag * f32(0.2) - center * f32(4.0)
				next := (f32(2.0) * center - s.h1[idx] + c2 * lap) * f32(0.992)
				clamped := clamp_f32(next, f32(-3.5), f32(3.5))
				s.h1[idx] = clamped
				s.dye_r[idx] = (s.dye_r[idx] * f32(0.94) +
					(s.dye_r[idx - 1] + s.dye_r[idx + 1] + s.dye_r[up + x] + s.dye_r[dn + x]) * f32(0.015)) * f32(0.994)
				s.dye_b[idx] = (s.dye_b[idx] * f32(0.94) +
					(s.dye_b[idx - 1] + s.dye_b[idx + 1] + s.dye_b[up + x] + s.dye_b[dn + x]) * f32(0.015)) * f32(0.994)
				e_acc += clamped * clamped
			}
		}
		for i in 0 .. grid_len {
			tmp := s.h0[i]
			s.h0[i] = s.h1[i]
			s.h1[i] = tmp
		}
		s.energy = e_acc / f32(grid_len)
	}
	render_fb(handle)
}

@[export: 'sim_checksum']
@[direct_array_access]
pub fn sim_checksum(handle u32) u32 {
	s := unsafe { &FluidSoA(voidptr(handle)) }
	mut acc := u32(0x811c9dc5)
	mut i := 0
	for i < grid_len {
		acc = (acc ^ s.fb[i]) * u32(16777619)
		i += 13
	}
	return acc
}

fn main() {}
