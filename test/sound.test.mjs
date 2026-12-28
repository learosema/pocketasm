// Sound hardware: Sound Blaster 2.0 DSP + 8237 DMA, OPL2 (AdLib), MPU-401, General MIDI synth.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { ok } from './helpers.mjs';
import { EXAMPLES } from '../js/examples.js';

const SECOND = 20000 * 70; // instructions per virtual second at the default speed
const RATE = 48000;

/** Loads `src`, runs it for `seconds` of virtual time in frames and collects the audio. */
function play(src, { seconds = 1, setup, syntax } = {}) {
  const r = ok(src, syntax ? { syntax } : undefined);
  const m = new Machine();
  m.audioRate = RATE;
  m.load(r.bytes, r.org);
  setup?.(m);
  const audio = [];
  let res = 'ok';
  for (let i = 0; i < 70 * seconds && (res === 'ok' || res === 'wait'); i++) {
    res = m.run(SECOND / 70);
    const a = m.renderAudio();
    if (a) audio.push(...a); else audio.push(...new Array(Math.round(RATE / 70)).fill(0));
  }
  return { m, r, res, audio };
}
const byte = (m, r, name) => m.mem[(m.loadSeg << 4) + r.symbols.get(name).v];
const word = (m, r, name) => byte(m, r, name) | (m.mem[(m.loadSeg << 4) + r.symbols.get(name).v + 1] << 8);
const risingEdges = (a) => { let n = 0; for (let i = 1; i < a.length; i++) if (a[i - 1] < 0 && a[i] >= 0) n++; return n; };
const loud = (a) => a.some((x) => Math.abs(x) > 0.01);

// helpers in assembly
const OPL = `
opl:    push    dx              ; write al to OPL register ah
        mov     dx, 388h
        xchg    al, ah
        out     dx, al
        inc     dx
        xchg    al, ah
        out     dx, al
        pop     dx
        ret`;
const DSP = `
dsp:    push    dx              ; write al to the DSP
        push    ax
        mov     dx, 22Ch
.busy:  in      al, dx
        test    al, 80h
        jnz     .busy
        pop     ax
        out     dx, al
        pop     dx
        ret
dspread: push   dx              ; read a byte from the DSP into al
        mov     dx, 22Eh
.wait:  in      al, dx
        test    al, 80h
        jz      .wait
        mov     dx, 22Ah
        in      al, dx
        pop     dx
        ret
dspreset:
        mov     dx, 226h
        mov     al, 1
        out     dx, al
        xor     al, al
        out     dx, al
        jmp     dspread`;

describe('OPL2 (AdLib)', () => {
  it('passes the classic AdLib detection (timer 1 sets status bits 7 and 6)', () => {
    const { m, r } = play(`org 100h
        mov     ax, 0460h       ; reset both timers
        call    opl
        mov     ax, 0480h       ; reset the IRQ flags
        call    opl
        mov     dx, 388h
        in      al, dx
        mov     [before], al
        mov     ax, 02FFh       ; timer 1 = 255 (80 us)
        call    opl
        mov     ax, 0421h       ; start timer 1
        call    opl
        mov     ah, 86h         ; wait 200 us
        xor     cx, cx
        mov     dx, 200
        int     15h
        mov     dx, 388h
        in      al, dx
        mov     [after], al
        ret
before  db 0
after   db 0
${OPL}`);
    assert.equal(byte(m, r, 'before') & 0xe0, 0x00);
    assert.equal(byte(m, r, 'after') & 0xe0, 0xc0);
  });

  // Dune II's credits: drivers switch a note off and on to start it again. On a fast CPU both writes come within one
  // sample of the chip, which must still see the key go up.
  for (const [what, off, on, op] of [['note', '0B012h', '0B032h', 3], ['drum', '0BD20h', '0BD30h', 13]]) {
    it(`starts a ${what} again that is switched off and on at once`, () => {
      const reg = (base) => `0${(base + (op === 3 ? 3 : 0x13)).toString(16)}`;
      const ch = op === 3 ? 0 : 6;
      const { audio } = play(`org 100h
        mov     ax, ${reg(0x20)}01h     ; a note that fades out by itself
        call    opl
        mov     ax, ${reg(0x40)}00h
        call    opl
        mov     ax, ${reg(0x60)}F8h
        call    opl
        mov     ax, ${reg(0x80)}F8h
        call    opl
        mov     ax, 0A${ch}44h
        call    opl
        mov     ax, 0B${ch}12h
        call    opl
        mov     ax, ${on}
        call    opl
        mov     ah, 86h         ; half a second later it's silent
        mov     cx, 7
        mov     dx, 0A120h
        int     15h
        mov     ax, ${off}
        call    opl
        mov     ax, ${on}
        call    opl
@@:     hlt
        jmp     @b
${OPL}`);
      const part = (from, to) => audio.slice(RATE * from, RATE * to);
      assert.ok(loud(part(0, 0.1)), 'the first time');
      assert.ok(!loud(part(0.4, 0.48)), 'faded out');
      assert.ok(loud(part(0.5, 0.6)), 'started again');
    });
  }

  it('plays a 440 Hz sine on channel 0', () => {
    const { audio } = play(`org 100h
        mov     ax, 0120h       ; waveform select on
        call    opl
        mov     ax, 2001h       ; modulator: multiple 1
        call    opl
        mov     ax, 403Fh       ; modulator: silent
        call    opl
        mov     ax, 2321h       ; carrier: sustain, multiple 1
        call    opl
        mov     ax, 4300h       ; carrier: full volume
        call    opl
        mov     ax, 63F0h       ; carrier: attack 15, decay 0
        call    opl
        mov     ax, 8300h       ; carrier: sustain level 0, release 0
        call    opl
        mov     ax, 0C000h      ; FM
        call    opl
        mov     ax, 0A044h      ; F-number 580 (low byte)
        call    opl
        mov     ax, 0B032h      ; key on, block 4, F-number high bits 2: 440 Hz
        call    opl
@@:     hlt
        jmp     @b
${OPL}`);
    const second = audio.slice(RATE / 10); // skip the attack
    assert.ok(loud(second));
    const f = risingEdges(second) / (second.length / RATE);
    assert.ok(Math.abs(f - 440) < 4, `${f.toFixed(1)} Hz`);
  });
});

describe('Sound Blaster 2.0 DSP', () => {
  it('resets (AAh), reports version 2.01, identifies and switches the speaker', () => {
    const { m, r } = play(`org 100h
        call    dspreset
        mov     [reset], al
        mov     al, 0E1h
        call    dsp
        call    dspread
        mov     [ver], al
        call    dspread
        mov     [ver+1], al
        mov     al, 0E0h
        call    dsp
        mov     al, 5Ah
        call    dsp
        call    dspread
        mov     [ident], al
        mov     al, 0D1h
        call    dsp
        mov     al, 0D8h
        call    dsp
        call    dspread
        mov     [spk], al
        ret
reset   db 0
ver     db 0, 0
ident   db 0
spk     db 0
${DSP}`);
    assert.equal(byte(m, r, 'reset'), 0xaa);
    assert.deepEqual([byte(m, r, 'ver'), m.mem[(m.loadSeg << 4) + r.symbols.get('ver').v + 1]], [2, 1]);
    assert.equal(byte(m, r, 'ident'), 0xa5);
    assert.equal(byte(m, r, 'spk'), 0xff);
  });

  // DMA channel 1 -> buffer, IRQ 7 handler counting into [irqs]
  const dmaProgram = (start, { count = 1000 } = {}) => `org 100h
        call    dspreset
        mov     ax, 250Fh       ; IRQ 7 = INT 0Fh
        mov     dx, irq
        int     21h
        in      al, 21h
        and     al, 7Fh         ; unmask IRQ 7
        out     21h, al
        ; fill the buffer: square wave, period 20 samples
        mov     di, buffer
        mov     cx, ${count}
        xor     bx, bx
.fill:  mov     al, 0C0h
        cmp     bl, 10
        jb      .hi
        mov     al, 40h
.hi:    stosb
        inc     bl
        cmp     bl, 20
        jb      .next
        xor     bl, bl
.next:  loop    .fill
        ; DMA channel 1: single, read (memory -> device), ${start.includes('1Ch') ? 'auto-init' : 'single cycle'}
        mov     al, 5
        out     0Ah, al         ; mask channel 1
        xor     al, al
        out     0Ch, al         ; clear the flip-flop
        mov     al, ${start.includes('1Ch') ? '59h' : '49h'}
        out     0Bh, al
        mov     ax, cs          ; linear address of the buffer
        mov     dx, ax
        shl     ax, 4
        shr     dx, 12
        add     ax, buffer
        adc     dx, 0
        out     02h, al
        mov     al, ah
        out     02h, al
        mov     al, dl
        out     83h, al
        mov     ax, ${count} - 1
        out     03h, al
        mov     al, ah
        out     03h, al
        mov     al, 1
        out     0Ah, al         ; unmask channel 1
        mov     al, 0D1h        ; speaker on
        call    dsp
        mov     al, 40h         ; time constant 156: 10000 Hz
        call    dsp
        mov     al, 156
        call    dsp
${start}
@@:     hlt
        jmp     @b
irq:    push    ax
        push    dx
        inc     word [cs:irqs]
        mov     dx, 22Eh        ; acknowledge at the DSP
        in      al, dx
        mov     al, 20h
        out     20h, al
        pop     dx
        pop     ax
        iret
irqs    dw 0
${DSP}
buffer:`;

  it('plays a single-cycle DMA block and raises IRQ 7 at its end', () => {
    const single = `        mov     al, 14h
        call    dsp
        mov     al, (1000 - 1) & 0FFh
        call    dsp
        mov     al, (1000 - 1) >> 8
        call    dsp`;
    const { m, r, audio } = play(dmaProgram(single), { seconds: 0.3 });
    assert.equal(word(m, r, 'irqs'), 1, 'one IRQ');
    // 1000 samples at 10 kHz = 0.1 s: a 500 Hz square wave for 0.1 s, then silence
    const first = audio.findIndex((x) => Math.abs(x) > 0.05);
    let last = audio.length - 1;
    while (last > 0 && Math.abs(audio[last]) <= 0.05) last--;
    const seconds = (last - first) / RATE;
    assert.ok(Math.abs(seconds - 0.1) < 0.005, `played for ${seconds.toFixed(4)} s`);
    const f = risingEdges(audio.slice(first, last)) / seconds;
    assert.ok(Math.abs(f - 500) < 15, `${f.toFixed(1)} Hz`);
  });

  it('repeats auto-init blocks with an IRQ at the end of each block', () => {
    const auto = `        mov     al, 48h         ; block size 500
        call    dsp
        mov     al, (500 - 1) & 0FFh
        call    dsp
        mov     al, (500 - 1) >> 8
        call    dsp
        mov     al, 1Ch         ; auto-init 8-bit
        call    dsp`;
    const { m, r } = play(dmaProgram(auto), { seconds: 0.5 });
    const n = word(m, r, 'irqs');
    assert.ok(n >= 9 && n <= 10, `${n} IRQs in 0.5 s (a block is 50 ms)`);
  });

  it('ends auto-init playback after the current block on command DAh', () => {
    const auto = `        mov     al, 48h
        call    dsp
        mov     al, (500 - 1) & 0FFh
        call    dsp
        mov     al, (500 - 1) >> 8
        call    dsp
        mov     al, 1Ch
        call    dsp
.w:     cmp     word [irqs], 3  ; after the third IRQ: exit auto-init mode
        jb      .w
        mov     al, 0DAh
        call    dsp`;
    const { m, r } = play(dmaProgram(auto), { seconds: 0.5 });
    assert.equal(word(m, r, 'irqs'), 4, 'the block playing when DAh arrived still ends with an IRQ');
  });

  it('plays samples written to the direct DAC (command 10h)', () => {
    const { audio } = play(`org 100h
        call    dspreset
        mov     al, 0D1h
        call    dsp
        mov     cx, 2000
.l:     mov     al, 10h
        call    dsp
        mov     al, 0F0h
        call    dsp
        mov     al, 10h
        call    dsp
        mov     al, 10h
        call    dsp
        loop    .l
@@:     hlt
        jmp     @b
${DSP}`, { seconds: 0.2 });
    assert.ok(loud(audio));
  });

  it('puts BLASTER=A220 I7 D1 T3 into the environment', () => {
    const { m } = play('org 100h\n  ret', { seconds: 0.01 });
    const envSeg = m.mem[(m.loadSeg << 4) + 0x2c] | (m.mem[(m.loadSeg << 4) + 0x2d] << 8);
    const env = String.fromCharCode(...m.mem.slice(envSeg << 4, (envSeg << 4) + 64));
    assert.match(env, /^BLASTER=A220 I7 D1 T3\0/);
  });
});

describe('MPU-401 and MIDI', () => {
  const mpu = (bytes) => `org 100h
        mov     dx, 331h
        mov     al, 0FFh        ; reset
        out     dx, al
        dec     dx
        in      al, dx
        mov     [ack1], al
        inc     dx
        mov     al, 3Fh         ; UART mode
        out     dx, al
        dec     dx
        in      al, dx
        mov     [ack2], al
        inc     dx
        in      al, dx
        mov     [status], al
        mov     si, msg
        mov     cx, msgend - msg
.send:  lodsb
        mov     dx, 330h
        out     dx, al
        loop    .send
@@:     hlt
        jmp     @b
ack1    db 0
ack2    db 0
status  db 0
msg     db ${bytes}
msgend:`;

  it('acknowledges reset and UART mode, and sends bytes to MIDI out', () => {
    const { m, r } = play(mpu('0C0h, 30, 90h, 60, 100'), { seconds: 0.05, setup: (mm) => { mm.midiMode = 'external'; } });
    assert.equal(byte(m, r, 'ack1'), 0xfe);
    assert.equal(byte(m, r, 'ack2'), 0xfe);
    assert.equal(byte(m, r, 'status') & 0xc0, 0x80, 'ready, no data');
    assert.deepEqual(m.takeMidiOut().map((e) => e.b), [0xc0, 30, 0x90, 60, 100]);
  });

  it('plays MIDI notes on the built-in OPL2 General MIDI synth', () => {
    const { m, audio } = play(mpu('90h, 60, 100, 99h, 36, 120'), { seconds: 0.5 });
    assert.equal(m.midiMode, 'synth');
    assert.ok(loud(audio.slice(0, RATE / 4)));
    assert.deepEqual(m.takeMidiOut(), []);
  });

  it('plays repeated notes as loud as the others (the MIDI example: E E F G G F E D)', () => {
    // a repeated note re-uses its voice; on a fresh voice next to the fading one, the two oscillators interfere
    // (before the fix, the second E measured about half as loud)
    const { audio } = play(EXAMPLES.find((e) => e.id === 'midi').code, { seconds: 2.5, syntax: 'nasm' });
    const rms = (from) => { const a = audio.slice(Math.round(from * RATE), Math.round((from + 0.1) * RATE)); return Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length); };
    const onsets = Array.from({ length: 8 }, (_, i) => rms(i * 0.3)); // a note every 300 ms
    const min = Math.min(...onsets), max = Math.max(...onsets);
    assert.ok(min > 0.75 * max, `quietest note at ${(min / max * 100).toFixed(0)} % of the loudest: ${onsets.map((v) => v.toFixed(3)).join(' ')}`);
  });

  it('is silent with MIDI out off', () => {
    const { audio } = play(mpu('90h, 60, 100'), { seconds: 0.3, setup: (mm) => { mm.midiMode = 'off'; } });
    assert.ok(!loud(audio));
  });

  it('releases the notes on "all notes off"', () => {
    const { audio } = play(mpu('0C0h, 0, 90h, 60, 100, 64, 100, 67, 100, 0B0h, 123, 0'), { seconds: 3 });
    assert.ok(!loud(audio.slice(RATE * 2.5)), 'silent long after all notes off');
  });

  it('sends DSP MIDI writes (command 38h) to MIDI out', () => {
    const { m } = play(`org 100h
        call    dspreset
        mov     al, 38h
        call    dsp
        mov     al, 0F8h
        call    dsp
        ret
${DSP}`, { seconds: 0.05, setup: (mm) => { mm.midiMode = 'external'; } });
    assert.deepEqual(m.takeMidiOut().map((e) => e.b), [0xf8]);
  });

  it('passes MIDI input to the program (330h)', () => {
    const { m, r } = play(`org 100h
        mov     dx, 331h
        mov     al, 3Fh
        out     dx, al
        dec     dx
        in      al, dx          ; the acknowledge
.wait:  inc     dx
        in      al, dx
        dec     dx
        test    al, 80h
        jnz     .wait
        in      al, dx
        mov     [got], al
        ret
got     db 0`, { seconds: 0.01 });
    m.midiIn(0x90); // arrives while the program polls
    assert.equal(m.run(100000), 'exit');
    assert.equal(byte(m, r, 'got'), 0x90);
  });
});

describe('MIDI in monitor example', () => {
  it('shows incoming MIDI messages in hex, one per line, without clock and active sensing', () => {
    const r = ok(EXAMPLES.find((e) => e.id === 'midi-in').code, { syntax: 'nasm' });
    const m = new Machine();
    m.load(r.bytes, r.org);
    m.run(SECOND / 10);
    for (const b of [0x90, 0x3c, 0x64, 0xf8, 0xfe, 0x80, 0x3c, 0x00]) m.midiIn(b);
    m.run(SECOND / 2);
    m.key('Escape', 'Escape', true);
    assert.equal(m.run(SECOND), 'exit');
    assert.match(m.output, /\r\n90 3C 64 \r\n80 3C 00 $/);
  });

  it('plays the incoming notes on the OPL2 and stops them on note off', () => {
    const r = ok(EXAMPLES.find((e) => e.id === 'midi-in').code, { syntax: 'nasm' });
    const m = new Machine();
    m.audioRate = RATE;
    m.load(r.bytes, r.org);
    const take = (seconds) => { const out = []; for (let i = 0; i < 70 * seconds; i++) { m.run(SECOND / 70); out.push(...(m.renderAudio(true) || [])); } return out; };
    take(0.1);
    assert.ok(!loud(take(0.1)), 'silent before a note');
    for (const b of [0x90, 69, 100]) m.midiIn(b); // A4
    const note = take(0.3);
    assert.ok(loud(note), 'the note sounds');
    // channel 0 plays note 69 with block 4 and F-number 580 (= 440 Hz); the FM sound has harmonics, so check the registers
    const at = (n) => (m.loadSeg << 4) + r.symbols.get(n).v;
    assert.equal(m.mem[at('notes')], 69);
    assert.equal(m.mem[at('keyoff')], (4 << 2) | (580 >> 8));
    for (const b of [69, 0]) m.midiIn(b); // running status: note on with velocity 0 = note off
    take(1.5);
    assert.ok(!loud(take(0.2)), 'silent after note off');
  });
});

describe('sound examples', () => {
  const example = (id) => EXAMPLES.find((e) => e.id === id).code;
  for (const [id, seconds, text] of [['adlib', 7, /AdLib FM/], ['sb-dma', 3, /Done\./], ['midi', 7, /MPU-401/]]) {
    it(`runs the ${id} example to the end and makes sound`, () => {
      const { m, res, audio } = play(example(id), { seconds, syntax: 'nasm' });
      assert.equal(res, 'exit', m.stopReason || res);
      assert.match(m.output, text);
      assert.ok(loud(audio), 'no sound');
    });
  }
});
