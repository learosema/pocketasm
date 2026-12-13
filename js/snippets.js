// snippets.js - built-in snippets and the user's own snippet store (localStorage)

const S = (id, name, tags, code, needs = []) => ({ id, name, tags, code: code.replace(/^\n/, ''), builtin: true, needs });

export const BUILTIN_SNIPPETS = [
  S('com-skeleton', 'COM program skeleton', 'template com start', `
org 100h
bits 16

start:
        ; your code here

        ret                     ; back to DOS: the PSP has int 20h at offset 0 and 0000 is on the stack
`),
  S('qb-routine', 'QBasic CALL ABSOLUTE routine', 'template qbasic', `
org 0
bits 16
; QBasic: CALL ABSOLUTE(colour%, offs%)   (DEF SEG = VARSEG(mc(0)) first)
        push    bp
        mov     bp, sp
        push    es
        push    di
        mov     bx, [bp+6]      ; near pointer to the argument (QBasic's DS)
        mov     al, [bx]
        mov     ah, al
        mov     bx, 0A000h
        mov     es, bx
        xor     di, di
        mov     cx, 32000
        cld
        rep stosw
        pop     di
        pop     es
        pop     bp
        retf    2               ; callee removes the argument
`),
  S('exit', 'Exit to DOS (from anywhere)', 'dos exit return code', `
        ; works with any stack depth (in a COM program's main code, a plain ret is enough)
        mov     ax, 4C00h
        int     21h
`),
  S('print', 'Print $-terminated string', 'dos print text', `
        mov     ah, 09h
        mov     dx, msg
        int     21h
        jmp     short print_done
msg     db 'Hello, world!', 13, 10, '$'
print_done:
`),
  S('putchar', 'Print one character', 'dos print text', `
        mov     ah, 02h
        mov     dl, 'A'
        int     21h
`),
  S('wait-key', 'Wait for a key (INT 16h)', 'keyboard', `
        xor     ah, ah
        int     16h             ; al = ASCII, ah = scan code
`),
  S('key-pressed', 'Key available? (non-blocking)', 'keyboard', `
        mov     ah, 01h
        int     16h
        jz      no_key          ; ZF=1: no key waiting
        xor     ah, ah
        int     16h
no_key:
`),
  S('mode13', 'Set mode 13h (320x200x256)', 'vga video', `
        mov     ax, 0013h
        int     10h
`),
  S('mode03', 'Back to text mode', 'vga video text', `
        mov     ax, 0003h
        int     10h
`),
  S('es-vga', 'ES = VGA segment', 'vga video', `
        mov     ax, 0A000h
        mov     es, ax
`),
  S('clear', 'Clear mode 13h screen', 'vga video', `
        mov     ax, 0A000h
        mov     es, ax
        xor     di, di
        xor     ax, ax
        mov     cx, 32000
        cld
        rep stosw
`),
  S('putpixel', 'Putpixel routine (mode 13h)', 'vga video function', `
; in: cx = x, dx = y, al = colour, es = 0A000h
putpixel:
        push    di
        push    ax
        mov     di, dx
        shl     di, 8           ; y * 256
        mov     ax, dx
        shl     ax, 6           ; y * 64
        add     di, ax          ; y * 320
        add     di, cx
        pop     ax
        mov     [es:di], al
        pop     di
        ret
`),
  S('hline', 'Horizontal line (mode 13h)', 'vga video function', `
; in: es = 0A000h, di = y*320+x, cx = length, al = colour
hline:
        cld
        rep stosb
        ret
`),
  S('dac-one', 'Set one DAC colour', 'vga palette dac', `
        mov     dx, 3C8h
        mov     al, 1           ; colour index
        out     dx, al
        inc     dx              ; 3C9h
        mov     al, 63          ; red   (0..63)
        out     dx, al
        mov     al, 32          ; green
        out     dx, al
        mov     al, 0           ; blue
        out     dx, al
`),
  S('dac-macro', 'Macro: setdac index, r, g, b', 'vga palette dac macro', `
%macro setdac 4                 ; index, r, g, b
        mov     dx, 3C8h
        mov     al, %1
        out     dx, al
        inc     dx
        mov     al, %2
        out     dx, al
        mov     al, %3
        out     dx, al
        mov     al, %4
        out     dx, al
%endmacro
setdac  1, 63, 0, 0
setdac  2, 0, 63, 0
`),
  S('dac-ramp', 'Greyscale ramp palette', 'vga palette dac', `
        mov     dx, 3C8h
        xor     al, al
        out     dx, al
        inc     dx
        xor     cx, cx
.ramp:  mov     al, cl
        shr     al, 2           ; 0..63
        out     dx, al
        out     dx, al
        out     dx, al
        inc     cl
        jnz     .ramp
`),
  S('dac-upload', 'Upload a 256-colour palette (rep outsb)', 'vga palette dac', `
        mov     dx, 3C8h
        xor     al, al
        out     dx, al
        inc     dx
        mov     si, palette
        mov     cx, 256*3
        cld
        rep outsb
        jmp     upload_done
palette times 256*3 db 0        ; r, g, b per colour, 6 bit each
upload_done:
`),
  S('dac-read', 'Read a DAC colour', 'vga palette dac', `
        mov     dx, 3C7h
        mov     al, 15          ; colour index
        out     dx, al
        mov     dx, 3C9h
        in      al, dx          ; red
        mov     bl, al
        in      al, dx          ; green
        mov     bh, al
        in      al, dx          ; blue
`),
  S('bios-pal', 'BIOS: set palette block (INT 10h)', 'vga palette dac', `
        mov     ax, 1012h
        xor     bx, bx          ; first colour
        mov     cx, 256         ; count
        push    ds
        pop     es
        mov     dx, pal         ; es:dx -> r,g,b table
        int     10h
        jmp     pal_done
pal     times 256*3 db 0
pal_done:
`),
  S('vsync', 'Wait for vertical retrace', 'vga timing', `
        mov     dx, 3DAh
.vs1:   in      al, dx
        test    al, 8
        jnz     .vs1            ; wait until retrace is over
.vs2:   in      al, dx
        test    al, 8
        jz      .vs2            ; wait until it starts
`),
  S('scancode', 'Poll keyboard port (scan codes)', 'keyboard port', `
        in      al, 60h         ; bit 7 set = key released
        cmp     al, 01h         ; ESC pressed?
        je      quit
quit:
`),
  S('get-vector', 'Get and set an interrupt vector', 'interrupt dos', `
        mov     ax, 3509h       ; get vector 09h -> es:bx
        int     21h
        mov     word [old9], bx
        mov     word [old9+2], es
        mov     ax, 2509h       ; set vector 09h -> ds:dx
        mov     dx, handler9
        int     21h
        jmp     short vec_done
old9    dd 0
handler9:
        iret
vec_done:
`),
  S('restore-vector', 'Restore an interrupt vector', 'interrupt dos', `
        push    ds
        lds     dx, [old9]
        mov     ax, 2509h
        int     21h
        pop     ds
`, ['old9']),
  S('irq-handler', 'Keyboard IRQ handler with chaining', 'interrupt keyboard', `
handler9:
        push    ax
        in      al, 60h
        mov     [last_scan], al
        pop     ax
        jmp     far [cs:old9]     ; let the BIOS see the key too
last_scan db 0
old9    dd 0
`),
  S('beep', 'PC speaker: play a tone', 'sound speaker pit', `
        ; frequency = 1193182 Hz / count
        mov     al, 0B6h        ; PIT channel 2, low then high byte, mode 3 (square wave)
        out     43h, al
        mov     ax, 1193182 / 440 ; 440 Hz
        out     42h, al
        mov     al, ah
        out     42h, al
        in      al, 61h
        or      al, 3           ; bit 0: timer 2 gate, bit 1: speaker on
        out     61h, al
`),
  S('nosound', 'PC speaker: off', 'sound speaker', `
        in      al, 61h
        and     al, 0FCh        ; clear the gate and speaker bits
        out     61h, al
`),
  S('pit-rate', 'Timer interrupt at 1000 Hz (PIT + INT 8)', 'timer pit interrupt irq', `
        cli
        mov     ax, 3508h       ; save the old INT 8 vector
        int     21h
        mov     word [old8], bx
        mov     word [old8+2], es
        mov     ax, 2508h       ; INT 8 -> timer
        mov     dx, timer
        int     21h
        mov     al, 36h         ; PIT channel 0, low then high byte, mode 3
        out     43h, al
        mov     ax, 1193        ; 1193182 Hz / 1193 = 1000 Hz
        out     40h, al
        mov     al, ah
        out     40h, al
        sti
        jmp     timer_done
timer:
        inc     word [cs:ms]    ; milliseconds since the start
        push    ax
        mov     al, 20h         ; EOI: without it, no further IRQs arrive
        out     20h, al
        pop     ax
        iret
ms      dw 0
old8    dd 0
timer_done:
`),
  S('pit-restore', 'Restore the 18.2 Hz timer and INT 8', 'timer pit interrupt', `
        cli
        mov     al, 36h         ; PIT channel 0, low then high byte, mode 3
        out     43h, al
        xor     al, al          ; count 0 = 65536: 18.2 Hz
        out     40h, al
        out     40h, al
        push    ds
        lds     dx, [old8]
        mov     ax, 2508h
        int     21h
        pop     ds
        sti
`, ['old8']),
  S('bda-ticks', 'Read the BIOS tick counter (0040:006C)', 'timing bios', `
        push    es
        mov     ax, 40h
        mov     es, ax
        mov     ax, [es:6Ch]    ; low word of the ticks since midnight (18.2 per second)
        pop     es
`),
  S('sb-reset', 'Sound Blaster: reset and detect the DSP', 'sound blaster dsp', `
        mov     dx, 226h        ; DSP reset: write 1, then 0
        mov     al, 1
        out     dx, al
        xor     al, al
        out     dx, al
        mov     dx, 22Eh
.sbwait: in     al, dx          ; bit 7: a byte is ready at 22Ah
        test    al, 80h
        jz      .sbwait
        mov     dx, 22Ah
        in      al, dx          ; AAh: a Sound Blaster answered
`),
  S('sb-write', 'Sound Blaster: write to the DSP', 'sound blaster dsp function', `
; in: al = command or data byte
dsp_write:
        push    dx
        push    ax
        mov     dx, 22Ch
.busy:  in      al, dx          ; bit 7 set: the DSP is busy
        test    al, 80h
        jnz     .busy
        pop     ax
        out     dx, al
        pop     dx
        ret
`),
  S('opl-write', 'AdLib: write an OPL2 register', 'sound adlib opl fm function', `
; in: al = register, ah = value
opl_write:
        push    ax
        push    cx
        push    dx
        mov     dx, 388h
        out     dx, al          ; register index
        mov     cx, 6           ; short delay for real hardware
.d1:    in      al, dx
        loop    .d1
        inc     dx
        mov     al, ah
        out     dx, al          ; value
        dec     dx
        mov     cx, 35          ; longer delay after the value
.d2:    in      al, dx
        loop    .d2
        pop     dx
        pop     cx
        pop     ax
        ret
`),
  S('mpu-uart', 'MIDI: MPU-401 UART mode and send a byte', 'sound midi mpu function', `
        mov     dx, 331h
        mov     al, 0FFh        ; reset
        out     dx, al
        mov     al, 3Fh         ; UART mode: bytes written to 330h go to MIDI out
        out     dx, al
        jmp     short mpu_done
; in: al = MIDI byte
midi_out:
        push    dx
        push    ax
        mov     dx, 331h
.busy:  in      al, dx          ; bit 6 set: not ready
        test    al, 40h
        jnz     .busy
        pop     ax
        dec     dx
        out     dx, al
        pop     dx
        ret
mpu_done:
`),
  S('copy', 'Copy memory (rep movsw)', 'memory string', `
        ; ds:si -> es:di, cx words
        cld
        rep movsw
`),
  S('fill', 'Fill memory (rep stosb)', 'memory string', `
        ; es:di, cx bytes, al = value
        cld
        rep stosb
`),
  S('ticks', 'Read BIOS timer ticks (18.2 Hz)', 'timing', `
        xor     ah, ah
        int     1Ah             ; cx:dx = ticks since midnight
`),
  S('delay', 'Delay for N timer ticks', 'timing', `
        xor     ah, ah
        int     1Ah
        mov     bx, dx
        add     bx, 18          ; about one second
.wait: xor     ah, ah
        int     1Ah
        cmp     dx, bx
        jb      .wait
`),
  S('random', 'Pseudo random numbers (LCG)', 'math function', `
; returns ax = next pseudo random number
rand:
        mov     ax, [seed]
        mov     dx, 25173
        mul     dx
        add     ax, 13849
        mov     [seed], ax
        ret
seed    dw 1234h
`),
  S('fixmul', 'Fixed point 8.8 multiply', 'math function', `
; in: ax, bx = signed 8.8 numbers   out: ax = ax * bx
fixmul:
        imul    bx              ; dx:ax = ax * bx
        shrd    ax, dx, 8
        ret
`),
  S('mul32', '32-bit multiply and divide', 'math 386', `
        mov     eax, 100000
        mov     ebx, 3000
        mul     ebx             ; edx:eax = eax * ebx
        mov     ecx, 7
        div     ecx             ; eax = quotient, edx = remainder
`),
  S('itoa', 'Print AX as decimal', 'dos print function', `
; in: ax = number   prints via INT 21h/02h
print_ax:
        push    ax
        push    bx
        push    cx
        push    dx
        mov     bx, 10
        xor     cx, cx
.div:   xor     dx, dx
        div     bx
        push    dx
        inc     cx
        test    ax, ax
        jnz     .div
.out:   pop     dx
        add     dl, '0'
        mov     ah, 02h
        int     21h
        loop    .out
        pop     dx
        pop     cx
        pop     bx
        pop     ax
        ret
`),
  S('text-poke', 'Write to the text screen directly', 'text video', `
        mov     ax, 0B800h
        mov     es, ax
        mov     word [es:0], 0x1F41     ; 'A' white on blue at the top left
`),
  S('save-regs', 'Save and restore all registers', 'stack', `
        pushad
        pushf
        ; ...
        popf
        popad
`),
];

const KEY = 'pocketasm.snippets';

export function loadUserSnippets() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((s) => s && typeof s.name === 'string' && typeof s.code === 'string') : [];
  } catch { return []; }
}

export function saveUserSnippets(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage unavailable */ }
}

export function newSnippetId() { return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

// Program header directives: only wanted when a snippet starts a new program.
const HEADER = /^\s*(org|bits|use16|use32|format|cpu)\b/i;

/**
 * The text to insert for a snippet. Into an empty editor, the whole snippet (a starter template) goes in.
 * Otherwise, header directives like `org 100h` / `bits 16` are removed, because the program already has its own.
 */
export function snippetText(code, editorText) {
  if (!editorText.trim()) return code;
  const lines = code.split('\n').filter((l) => !HEADER.test(l));
  while (lines.length && !lines[0].trim()) lines.shift();
  return lines.join('\n');
}
