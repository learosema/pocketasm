// api.cpp - the C interface that js/core/machine.js uses. One Machine per wasm instance.
#include <cmath>
#include "machine.h"

using namespace pa;

static Machine M;
static uint8_t loadBuf[0xa0000]; // program bytes are copied here by JS, then pa_load() puts them into memory

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

// memory regions that JS views as typed arrays (the wasm memory never grows, so the views stay valid)
EXPORT(pa_mem) uint8_t *pa_mem() { return M.mem; }
EXPORT(pa_mem_total) uint32_t pa_mem_total() { return MEM_TOTAL; }
EXPORT(pa_pal) uint8_t *pa_pal() { return M.pal; }
EXPORT(pa_regs) uint32_t *pa_regs() { return M.cpu.r; }
EXPORT(pa_segs) uint16_t *pa_segs() { return M.cpu.s; }
EXPORT(pa_out) uint8_t *pa_out() { return M.out; }
EXPORT(pa_load_buf) uint8_t *pa_load_buf() { return loadBuf; }
EXPORT(pa_error) const char *pa_error() { return M.cpu.error; }
EXPORT(pa_stop_reason) const char *pa_stop_reason() { return M.stopReason; }

// machine
EXPORT(pa_reset) void pa_reset() { M.reset(); }
EXPORT(pa_load) int pa_load(uint32_t len, uint32_t org, int32_t rawSeg) { return len <= sizeof loadBuf && M.load(loadBuf, len, org, rawSeg) ? 1 : 0; }
/** Where the first DOS program after the next reset/load gets its PSP (A0h-9000h; the shell is right before it). */
EXPORT(pa_set_dos_segment) void pa_set_dos_segment(uint32_t seg) { if (seg >= 0xa0 && seg <= 0x9000) M.dosSeg = seg; }
EXPORT(pa_load_exe) int pa_load_exe(uint32_t len) { return len <= sizeof loadBuf && M.loadExe(loadBuf, len) ? 1 : 0; }
// DOS processes: one more program started at load time (after an autoexec program ended or stayed resident), and
// INT 21h/4Bh (EXEC, from dosfs.js) with the command line in pa_tail_buf() (length byte, text, CR)
static uint8_t tailBuf[128];
EXPORT(pa_tail_buf) uint8_t *pa_tail_buf() { return tailBuf; }
EXPORT(pa_exec_top) int pa_exec_top(uint32_t len, int exe) { return len <= sizeof loadBuf ? int(M.startProgram(loadBuf, len, exe != 0, 0, nullptr, false)) : 8; }
EXPORT(pa_exec) int pa_exec(uint32_t len, int exe, uint32_t envSeg) { return len <= sizeof loadBuf ? int(M.startProgram(loadBuf, len, exe != 0, envSeg, tailBuf, true)) : 8; }
/** INT 21h/4B01h: load without running; then pa_loaded_regs() has SS, SP, CS, IP. */
EXPORT(pa_exec_load) int pa_exec_load(uint32_t len, int exe, uint32_t envSeg) { return len <= sizeof loadBuf ? int(M.startProgram(loadBuf, len, exe != 0, envSeg, tailBuf, true, true)) : 8; }
EXPORT(pa_loaded_regs) uint32_t *pa_loaded_regs() { return M.loadedRegs; }
EXPORT(pa_load_overlay) int pa_load_overlay(uint32_t len, int exe, uint32_t seg, uint32_t reloc) { return len <= sizeof loadBuf ? int(M.loadOverlay(loadBuf, len, exe != 0, seg, reloc)) : 8; }
EXPORT(pa_get_psp) uint32_t pa_get_psp() { return M.curPsp; }
/** XMS and EMS sizes in KB (0 = no driver), from the next reset/load on. */
EXPORT(pa_set_ext_memory) void pa_set_ext_memory(uint32_t xmsKb, uint32_t emsKb) { M.setExtMemory(xmsKb, emsKb); }
EXPORT(pa_get_xms_size) uint32_t pa_get_xms_size() { return M.xmsSize; }
EXPORT(pa_get_ems_size) uint32_t pa_get_ems_size() { return M.emsSize; }
// the mouse: absolute (0..1 of the screen) or relative (mickeys) movement, buttons (bit 0 left, 1 right, 2 middle)
EXPORT(pa_mouse_to) void pa_mouse_to(double fx, double fy) { M.mouseMoveTo(fx, fy); }
EXPORT(pa_mouse_by) void pa_mouse_by(double dx, double dy) { M.mouseMoveBy(dx, dy); }
EXPORT(pa_mouse_buttons) void pa_mouse_buttons(uint32_t b) { M.mouseButtons(b); }
/** installed, visible, x, y, width, height, hotspot x/y, text screen/cursor mask, buttons, then the 32 cursor mask words */
// the FPU for the debugger: ST(0)..ST(7) (doubles), then status, control and tag word, and whether it was used
static double fpuState[12];
EXPORT(pa_fpu_state) double *pa_fpu_state() {
  const CPU &c = M.cpu;
  const int top = (c.fsw >> 11) & 7;
  for (int i = 0; i < 8; i++) fpuState[i] = c.fst[(top + i) & 7];
  fpuState[8] = c.fsw; fpuState[9] = c.fcw; fpuState[10] = c.fullTags(); fpuState[11] = c.fpuUsed;
  return fpuState;
}
// SSE for the debugger: xmm0..xmm7 (4 dwords each, the lowest first), MXCSR, whether an SSE instruction ran, CR4
static uint32_t sseState[35];
EXPORT(pa_sse_state) uint32_t *pa_sse_state() {
  const CPU &c = M.cpu;
  for (int i = 0; i < 8; i++) for (int k = 0; k < 2; k++) { sseState[4 * i + 2 * k] = uint32_t(c.xmm[i][k]); sseState[4 * i + 2 * k + 1] = uint32_t(c.xmm[i][k] >> 32); }
  sseState[32] = c.mxcsr; sseState[33] = c.sseUsed; sseState[34] = c.cr[4];
  return sseState;
}
// protected mode for the debugger: cr0, gdt base/limit, idt base/limit, cached mask, csD, ssB, then per segment
// register base, limit, offset mask (6 × 3)
static uint32_t pmState[36];
EXPORT(pa_pm_state) uint32_t *pa_pm_state() {
  const CPU &c = M.cpu;
  pmState[0] = c.cr[0]; pmState[1] = c.gdtBase; pmState[2] = c.gdtLimit; pmState[3] = c.idtBase; pmState[4] = c.idtLimit;
  pmState[5] = c.cached; pmState[6] = c.csD; pmState[7] = c.ssB;
  for (int i = 0; i < 6; i++) { pmState[8 + 3 * i] = c.segBase(i); pmState[9 + 3 * i] = c.limit[i]; pmState[10 + 3 * i] = c.offMask[i]; }
  pmState[26] = c.cpl; pmState[27] = c.tr; pmState[28] = c.ldtr; pmState[29] = c.cr[2]; pmState[30] = c.cr[3];
  pmState[31] = c.trBase; pmState[32] = c.trLimit; pmState[33] = c.ldtBase; pmState[34] = c.ldtLimit; pmState[35] = c.fl;
  return pmState;
}
/** The debugger: up to `max` 8-byte entries of the GDT (0), the IDT (1) or the LDT (2), read through paging (unmapped: zeros). */
static uint8_t pmTable[256 * 8];
EXPORT(pa_pm_table) uint32_t pa_pm_table(int kind, uint32_t max) {
  const CPU &c = M.cpu;
  const uint32_t base = kind == 0 ? c.gdtBase : kind == 1 ? c.idtBase : c.ldtBase;
  const uint32_t limit = kind == 0 ? c.gdtLimit : kind == 1 ? c.idtLimit : (c.ldtr & ~3u) ? c.ldtLimit : 0;
  if (kind == 2 && !(c.ldtr & ~3u)) return 0;
  uint32_t n = (limit + 1) / 8;
  if (n > max) n = max;
  if (n > 256) n = 256;
  for (uint32_t i = 0; i < n * 8; i++) { const int64_t p = c.peekLin(base + i); pmTable[i] = p < 0 ? 0 : c.mem[p]; }
  return n;
}
EXPORT(pa_pm_table_buf) uint8_t *pa_pm_table_buf() { return pmTable; }
/** The debugger's memory view: n (at most 256) bytes at a linear address, through paging without side effects; then n
 * flags (1: mapped). Returns n. */
static uint8_t peekBuf[512];
EXPORT(pa_peek) uint32_t pa_peek(uint32_t lin, uint32_t n) {
  if (n > 256) n = 256;
  for (uint32_t i = 0; i < n; i++) { const int64_t p = M.cpu.peekLin(lin + i); peekBuf[i] = p < 0 ? 0 : M.cpu.mem[p]; peekBuf[256 + i] = p < 0 ? 0 : 1; }
  return n;
}
EXPORT(pa_peek_buf) uint8_t *pa_peek_buf() { return peekBuf; }
/** The debugger edits memory: one byte at a linear address, through paging (0: not mapped). */
EXPORT(pa_poke) int pa_poke(uint32_t lin, uint32_t v) {
  const int64_t p = M.cpu.peekLin(lin);
  if (p < 0) return 0;
  M.poke(uint32_t(p), uint8_t(v));
  return 1;
}
/** The same at an address in the first megabyte, not through paging. */
EXPORT(pa_poke_phys) void pa_poke_phys(uint32_t a, uint32_t v) { M.poke(a & 0xfffff, uint8_t(v)); }
/** The debugger edits a segment register (real mode: the base follows, like mov sreg). */
EXPORT(pa_set_seg) void pa_set_seg(int seg, uint32_t v) { if (!M.cpu.pe()) M.cpu.loadSeg(seg, v & 0xffff); }
EXPORT(pa_mouse_info) int32_t *pa_mouse_info() { M.mouseSnap(); return M.mouseInfo; }
/** After an autoexec program ended: the machine goes on (its memory and interrupt vectors stay). */
EXPORT(pa_continue) void pa_continue() { M.exited = 0; M.stopReason[0] = 0; M.exitCode = 0; M.cpu.halted = 0; }
// batch files (js/core/batch.js): text as a DOS program prints it (from the load buffer), and CLS
EXPORT(pa_dos_print) void pa_dos_print(uint32_t len) { M.dosPrint(loadBuf, len < sizeof loadBuf ? len : sizeof loadBuf); }
EXPORT(pa_cls) void pa_cls() { M.dosCls(); }
EXPORT(pa_stdout_redirect) void pa_stdout_redirect(int on) { M.stdoutRedirected = on != 0; }
EXPORT(pa_stdin_redirect) void pa_stdin_redirect(int on) { M.stdinFile = on != 0; }
/** Standard input's redirected bytes (-1: the keyboard) and how many of them were read. */
EXPORT(pa_stdin_len) int pa_stdin_len() { return M.stdinRedirected ? int(M.stdinLen) : -1; }
EXPORT(pa_stdin_pos) uint32_t pa_stdin_pos() { return M.stdinPos; }
EXPORT(pa_stdin_seek) void pa_stdin_seek(uint32_t pos) { M.stdinPos = pos < M.stdinLen ? pos : M.stdinLen; }
EXPORT(pa_run) int pa_run(double budget) { return M.run(budget); }
// the JIT (see Machine::jitLoop): on/off, flush, drop one entry, bytes written by the host (JS), where things are
EXPORT(pa_jit_enable) void pa_jit_enable(int on) { M.jitEnable(on != 0); }
EXPORT(pa_jit_flush) void pa_jit_flush() { M.jitFlush(); }
EXPORT(pa_jit_drop) void pa_jit_drop(uint32_t cs, uint32_t ip, int32_t fn) { M.jitDrop(cs, ip, fn); }
EXPORT(pa_jit_add) void pa_jit_add(uint32_t cs, uint32_t ip, int32_t fn, uint32_t pc) { M.jitAdd(cs, ip, fn, pc); }
EXPORT(pa_jit_written) void pa_jit_written(uint32_t lin, uint32_t n) { M.jitWritten(lin, n); }
static uint32_t jitLayout[30];
EXPORT(pa_jit_layout) uint32_t *pa_jit_layout() {
  const uint32_t l[30] = { uint32_t(uintptr_t(M.cpu.r)), uint32_t(uintptr_t(M.cpu.s)), uint32_t(uintptr_t(&M.cpu.ip)),
    uint32_t(uintptr_t(&M.cpu.fl)), uint32_t(uintptr_t(M.mem)), uint32_t(uintptr_t(M.jitCode)),
    uint32_t(uintptr_t(&M.jitSmcAddr)), uint32_t(uintptr_t(&M.jitSmcLen)), uint32_t(uintptr_t(&M.cpu.csLin)),
    uint32_t(uintptr_t(&M.jitStop)), uint32_t(uintptr_t(&M.cpu.vgaPlanar)), uint32_t(uintptr_t(&M.cpu.vgaLo)),
    uint32_t(uintptr_t(&M.cpu.vgaLen)), uint32_t(uintptr_t(&M.cpu.idtBase)), uint32_t(uintptr_t(&M.cpu.irqWindow)),
    uint32_t(uintptr_t(&M.cpu.shadow)), uint32_t(uintptr_t(&M.cpu.tookInt)), uint32_t(uintptr_t(M.jitE)), Machine::JIT_SLOTS - 1,
    uint32_t(uintptr_t(&M.jitIrqReady)),
    // the FPU
    uint32_t(uintptr_t(M.cpu.fst)), uint32_t(uintptr_t(&M.cpu.fcw)), uint32_t(uintptr_t(&M.cpu.fsw)), uint32_t(uintptr_t(&M.cpu.ftw)),
    uint32_t(uintptr_t(&M.cpu.fop)), uint32_t(uintptr_t(&M.cpu.fip)), uint32_t(uintptr_t(&M.cpu.fdp)), uint32_t(uintptr_t(M.cpu.mmRaw)),
    uint32_t(uintptr_t(M.cpu.cr)), uint32_t(uintptr_t(&M.cpu.fpuUsed)) };
  for (int i = 0; i < 30; i++) jitLayout[i] = l[i];
  return jitLayout;
}
// a range of a loop's iterations (see Machine::loopHead): head and exit as cs << 16 | ip, or 0xffffffff for none
EXPORT(pa_loop) void pa_loop(uint32_t head, uint32_t exit, int contain) { M.loopHead = head; M.loopExit = exit; M.loopLeft = 0; M.loopContain = contain != 0; }
EXPORT(pa_loop_room) double pa_loop_room() { return M.loopRoom(); }
EXPORT(pa_loop_pass) void pa_loop_pass() { M.loopPass = 1; }
EXPORT(pa_jit_forget) void pa_jit_forget(uint32_t key) { M.jitForget(key); }
EXPORT(pa_loop_left) uint32_t *pa_loop_left() { return &M.loopLeft; }
// read tracking (see CPU::tracking): on/off; the two bitmaps
EXPORT(pa_track) void pa_track(int on) { M.cpu.tracking = on != 0; }
EXPORT(pa_track_read) uint8_t *pa_track_read() { return M.cpu.trackR; }
EXPORT(pa_track_written) uint8_t *pa_track_written() { return M.cpu.trackW; }
// in/out from compiled code (imported by every compiled module)
EXPORT(pa_jit_in) uint32_t pa_jit_in(uint32_t port, int sz, uint32_t done) { return M.jitIn(port, sz, done); }
EXPORT(pa_jit_out) void pa_jit_out(uint32_t port, int sz, uint32_t v, uint32_t done) { M.jitOut(port, sz, v, done); }
EXPORT(pa_jit_vga_read) uint32_t pa_jit_vga_read(uint32_t a) { return M.jitVgaRead(a); }
EXPORT(pa_jit_vga_write) void pa_jit_vga_write(uint32_t a, uint32_t v) { M.jitVgaWrite(a, v); }
// fpatan and fcos from compiled code: the interpreter's own functions (fpu.cpp), so the results are the same bit for bit
// (the host's Math.atan2 and Math.cos need not be)
EXPORT(pa_jit_atan2) double pa_jit_atan2(double y, double x) { return std::atan2(y, x); }
EXPORT(pa_jit_cos) double pa_jit_cos(double x) { return std::cos(x); }
static double jitStats[2];
EXPORT(pa_jit_stats) double *pa_jit_stats() { jitStats[0] = M.jitRuns; jitStats[1] = M.jitInstr; return jitStats; }
EXPORT(pa_step_one) int pa_step_one() { return M.stepOne(); }
EXPORT(pa_step_over) int pa_step_over(uint32_t nextAddr) { return M.stepOver(nextAddr); }
EXPORT(pa_set_until) void pa_set_until(uint32_t cs, uint32_t ip, uint32_t sp) { M.setUntil(cs, ip, sp); }
EXPORT(pa_clear_until) void pa_clear_until() { M.clearUntil(); }
EXPORT(pa_until_active) int pa_until_active() { return M.untilActive(); }
EXPORT(pa_key) void pa_key(uint32_t sc, uint32_t ascii, int down) { M.key(sc, ascii, down != 0); }
EXPORT(pa_bp_set) void pa_bp_set(uint32_t lin, int on) {
  lin &= 0xfffff;
  uint8_t &b = M.bpMap[lin >> 3];
  uint8_t bit = uint8_t(1 << (lin & 7));
  if (on && !(b & bit)) { b |= bit; M.bpCount++; }
  else if (!on && (b & bit)) { b &= uint8_t(~bit); M.bpCount--; }
}
EXPORT(pa_bp_clear) void pa_bp_clear() { for (auto &b : M.bpMap) b = 0; M.bpCount = 0; }

EXPORT(pa_get_ipf) double pa_get_ipf() { return M.ipf(); }
EXPORT(pa_set_ipf) void pa_set_ipf(double v) { M.setIpf(v); }
EXPORT(pa_get_ticks) double pa_get_ticks() { return M.ticks(); }
EXPORT(pa_get_next_tick) double pa_get_next_tick() { return M.nextTick; }
EXPORT(pa_get_mode) uint32_t pa_get_mode() { return M.mode; }
EXPORT(pa_get_cursor) uint32_t pa_get_cursor() { return (M.cursorY << 8) | M.cursorX; }
EXPORT(pa_get_palette_version) uint32_t pa_get_palette_version() { return M.paletteVersion; }
EXPORT(pa_get_pel_mask) uint32_t pa_get_pel_mask() { return M.pelMask; }
EXPORT(pa_font_ram) uint8_t *pa_font_ram() { return M.vga.planes[2]; }
EXPORT(pa_get_font_version) uint32_t pa_get_font_version() { return M.fontState(); }
/** Text geometry: character map select (sequencer reg 3) << 16 | rows << 8 | scan lines per character. */
EXPORT(pa_get_text_geom) uint32_t pa_get_text_geom() { return (uint32_t(M.vga.seq[3]) << 16) | ((M.mem[0x484] + 1u) << 8) | M.mem[0x485]; }
/** Text cursor shape (CRTC 0Ah << 8 | 0Bh): start and end scan line; bit 13 hides the cursor. */
EXPORT(pa_get_cursor_shape) uint32_t pa_get_cursor_shape() { return (uint32_t(M.vga.crtc[0x0a]) << 8) | M.vga.crtc[0x0b]; }
// the 256-colour picture (colour indices), rendered on request: live = with the registers as they are now
EXPORT(pa_render_frame) void pa_render_frame(int live) { M.renderFrame(live != 0); }
EXPORT(pa_frame) uint8_t *pa_frame() { return M.frame; }
EXPORT(pa_frame_size) uint32_t pa_frame_size() { return (M.frameW << 16) | M.frameH; }
EXPORT(pa_frame_bits) uint32_t pa_frame_bits() { return M.frameBits; }
EXPORT(pa_frame_pal_bits) uint32_t pa_frame_pal_bits() { return M.dac8 ? 8 : 6; }
EXPORT(pa_frame_pal) uint8_t *pa_frame_pal() { return M.framePal; }
static uint8_t videoInfoBuf[32];
EXPORT(pa_video_info) uint8_t *pa_video_info() { M.videoInfo(videoInfoBuf); return videoInfoBuf; }
// VGA state for the tests: planes and registers
EXPORT(pa_vga_plane) uint8_t *pa_vga_plane(int p) { return M.vga.planes[p & 3]; }
EXPORT(pa_vga_reg) uint32_t pa_vga_reg(int group, int i) {
  const uint8_t *g = group == 0 ? M.vga.seq : group == 1 ? M.vga.gc : group == 2 ? M.vga.crtc : M.vga.attr;
  return g[i & (group == 0 ? 7 : group == 1 ? 15 : 31)];
}
EXPORT(pa_get_exited) int pa_get_exited() { return M.exited; }
EXPORT(pa_get_exit_code) int pa_get_exit_code() { return M.exitCode; }
EXPORT(pa_get_load_seg) uint32_t pa_get_load_seg() { return M.loadSeg; }
EXPORT(pa_get_load_base) uint32_t pa_get_load_base() { return M.loadBase; }
EXPORT(pa_get_out_len) uint32_t pa_get_out_len() { return M.outLen; }
EXPORT(pa_clear_out) void pa_clear_out() { M.outLen = 0; }
EXPORT(pa_get_skip_bp) int pa_get_skip_bp() { return M.skipBreakpointOnce; }
EXPORT(pa_set_skip_bp) void pa_set_skip_bp(int v) { M.skipBreakpointOnce = uint8_t(v != 0); }
/** Whether run() stops (R_START) where a program starts that the running one loaded itself. */
EXPORT(pa_collect) void pa_collect(int on) { M.collecting = uint8_t(on != 0); if (!on) M.startPsp = 0; }
EXPORT(pa_set_stop_on_int3) void pa_set_stop_on_int3(int v) { M.stopOnInt3 = uint8_t(v != 0); }

// CPU
EXPORT(pa_cpu_reset) void pa_cpu_reset() { M.cpu.reset(); }
EXPORT(pa_cpu_exec) void pa_cpu_exec() { M.cpu.csLin = M.cpu.segBase(CS); M.cpu.exec(); if (M.cpu.exc) M.cpu.deliverException(); }
EXPORT(pa_cpu_step) void pa_cpu_step() { M.cpu.csLin = M.cpu.segBase(CS); if (M.cpu.pgOn) M.cpu.stepPaged(); else M.cpu.step(); if (M.cpu.exc) M.cpu.deliverException(); }
EXPORT(pa_cpu_intr) void pa_cpu_intr(int n) { M.cpu.ipStart = M.cpu.ip; M.cpu.spStart = M.cpu.r[4]; M.cpu.spIc = M.cpu.icount; M.cpu.intr(n); if (M.cpu.exc) M.cpu.deliverException(); }
EXPORT(pa_get_ip) uint32_t pa_get_ip() { return M.cpu.ip; }
EXPORT(pa_set_ip) void pa_set_ip(uint32_t v) { M.cpu.ip = v & M.cpu.ipMask; }
EXPORT(pa_get_fl) uint32_t pa_get_fl() { return M.cpu.fl; }
EXPORT(pa_set_fl) void pa_set_fl(uint32_t v) { M.cpu.fl = v; }
EXPORT(pa_get_icount) double pa_get_icount() { return M.cpu.icount; }
EXPORT(pa_set_icount) void pa_set_icount(double v) { M.cpu.icount = v; }
EXPORT(pa_get_halted) int pa_get_halted() { return M.cpu.halted; }
EXPORT(pa_set_halted) void pa_set_halted(int v) { M.cpu.halted = uint8_t(v != 0); }
EXPORT(pa_get_waiting) int pa_get_waiting() { return M.cpu.waiting; }
EXPORT(pa_get_has_error) int pa_get_has_error() { return M.cpu.hasError; }

// PC speaker audio
EXPORT(pa_audio_set_rate) void pa_audio_set_rate(double rate) { M.setAudioRate(rate); }
EXPORT(pa_audio_buf) float *pa_audio_buf() { return M.audioBuf; }
static bool audioSilent = true;
/** Renders the samples since the last call into pa_audio_buf(); returns their number (0 if no rate is set). */
EXPORT(pa_audio_render) int pa_audio_render() { return M.renderAudio(audioSilent); }
EXPORT(pa_audio_silent) int pa_audio_silent() { return audioSilent; }
EXPORT(pa_audio_sync) void pa_audio_sync() { M.syncAudio(); }
EXPORT(pa_pit_now) double pa_pit_now() { return M.pitNow(); }
/** Skipping rounds of loops that only wait (on by default; the result is the same either way). */
EXPORT(pa_idle_skip) void pa_idle_skip(int on) { M.idleSkip = on != 0; }
EXPORT(pa_idled) double pa_idled() { return M.idled; }

// MIDI
EXPORT(pa_midi_mode) void pa_midi_mode(int mode) { M.midiMode = uint8_t(mode); }
EXPORT(pa_midi_in) void pa_midi_in(int b) { M.midiIn(uint8_t(b)); }
EXPORT(pa_midi_out_len) uint32_t pa_midi_out_len() { return M.midiOutLen; }
EXPORT(pa_midi_out_bytes) uint8_t *pa_midi_out_bytes() { return M.midiOutByte; }
EXPORT(pa_midi_out_times) double *pa_midi_out_times() { return M.midiOutTime; }
EXPORT(pa_midi_out_clear) void pa_midi_out_clear() { M.midiOutLen = 0; }

// DOS (for js/core/dosfs.js)
EXPORT(pa_set_cf) void pa_set_cf(int on) { M.cpu.setStackedFlags(CF, on ? CF : 0); }
EXPORT(pa_stdin_buf) uint8_t *pa_stdin_buf() { return M.stdinBuf; }
/** len < 0: standard input is the keyboard; otherwise the first len bytes of pa_stdin_buf() (read from the start). */
EXPORT(pa_stdin_set) void pa_stdin_set(int len) {
  M.stdinRedirected = len >= 0;
  M.stdinLen = len < 0 ? 0 : (uint32_t(len) > Machine::STDIN_CAP ? Machine::STDIN_CAP : uint32_t(len));
  M.stdinPos = 0;
}
