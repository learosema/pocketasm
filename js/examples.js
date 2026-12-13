// examples.js - complete example programs (FASM syntax)

export const EXAMPLES = [
  {
    id: 'hello',
    name: 'Hello, DOS',
    file: 'hello.asm',
    code: `; Hello world for DOS (COM program)
org 100h
bits 16

start:
        mov     ah, 09h         ; print $-terminated string
        mov     dx, msg
        int     21h

        xor     ah, ah          ; wait for a key
        int     16h

        ret                     ; back to DOS (a COM program can simply return)

msg     db 'Hello from PocketASM!', 13, 10
        db 'Press any key...', 13, 10, '$'
`,
  },
  {
    id: 'bars',
    name: 'Palette bars (mode 13h)',
    file: 'bars.asm',
    code: `; Mode 13h: build a palette through the DAC ports and draw 256 colour bars
org 100h
bits 16

start:
        mov     ax, 13h
        int     10h

        ; palette: colour i = (i/4, 63 - i/4, (i*2) mod 64)
        mov     dx, 3C8h
        xor     al, al
        out     dx, al
        inc     dx
        xor     cx, cx
.pal:   mov     al, cl
        shr     al, 2
        out     dx, al          ; red
        neg     al
        add     al, 63
        out     dx, al          ; green
        mov     al, cl
        add     al, al
        and     al, 63
        out     dx, al          ; blue
        inc     cx
        cmp     cx, 256
        jb      .pal

        ; one scanline: 320 pixels, colour = x * 256 / 320 (approximated by x * 4 / 5)
        mov     ax, 0A000h
        mov     es, ax
        xor     di, di
        xor     bx, bx          ; y
.row:   xor     cx, cx          ; x
.col:   mov     ax, cx
        shl     ax, 2
        xor     dx, dx
        mov     si, 5
        div     si              ; ax = x*4/5
        add     al, bl          ; shift colours with y for a diagonal look
        stosb
        inc     cx
        cmp     cx, 320
        jb      .col
        inc     bx
        cmp     bx, 200
        jb      .row

        xor     ah, ah          ; wait for a key
        int     16h
        mov     ax, 3
        int     10h
        ret                     ; back to DOS
`,
  },
  {
    id: 'xor',
    name: 'XOR texture with palette cycling',
    file: 'xor.asm',
    code: `; XOR texture in mode 13h, animated by rotating the VGA palette every frame.
; ESC quits. Uses: DAC ports 3C8h/3C9h, retrace status 3DAh, keyboard port 60h.
org 100h
bits 16

start:
        mov     ax, 13h
        int     10h
        mov     ax, 0A000h
        mov     es, ax

        ; draw texture: colour = (x xor y) and 255
        xor     di, di
        xor     bx, bx          ; y
.row:   xor     cx, cx          ; x
.col:   mov     ax, cx
        xor     ax, bx
        stosb
        inc     cx
        cmp     cx, 320
        jb      .col
        inc     bx
        cmp     bx, 200
        jb      .row

        ; build a palette (r, g, b per colour) twice in a row, so that an upload
        ; can start at any colour without wrapping
        push    ds
        pop     es
        mov     di, pal
        xor     cx, cx
.mk:    mov     al, cl
        shr     al, 2
        stosb                   ; red   = i / 4
        mov     al, cl
        add     al, al
        shr     al, 2
        stosb                   ; green = (2i mod 256) / 4
        mov     al, cl
        neg     al
        shr     al, 2
        stosb                   ; blue  = (256 - i) / 4
        inc     cx
        cmp     cx, 256
        jb      .mk
        mov     si, pal
        mov     cx, 256*3
        cld
        rep movsb               ; di already points behind the first copy

        xor     bx, bx          ; palette rotation
.frame:
        mov     dx, 3DAh
.w1:    in      al, dx
        test    al, 8
        jnz     .w1
.w2:    in      al, dx
        test    al, 8
        jz      .w2

        mov     dx, 3C8h
        xor     al, al
        out     dx, al
        inc     dx
        mov     si, bx
        add     si, bx
        add     si, bx          ; si = bx * 3
        add     si, pal
        mov     cx, 256*3
        rep outsb

        inc     bx
        and     bx, 255

        in      al, 60h
        cmp     al, 01h         ; ESC
        jne     .frame

        mov     ax, 3
        int     10h
        ret                     ; back to DOS

pal     times 256*3*2 db 0
`,
  },
  {
    id: 'modex',
    name: 'Mode X: smooth scrolling',
    file: 'modex.asm',
    code: `; Mode X (320x240, unchained VGA): an 800-line picture in video memory, scrolled smoothly by moving
; the CRTC start address on every vertical retrace. Any key quits.
; Uses: sequencer map mask (3C4h), CRTC (3D4h), retrace status (3DAh).
org 100h
bits 16

start:
        mov     ax, 13h
        int     10h
        ; unchain: chain-4 off, byte addressing
        mov     dx, 3C4h
        mov     ax, 0604h
        out     dx, ax
        mov     dx, 3D4h
        mov     ax, 0E317h
        out     dx, ax
        mov     ax, 0014h
        out     dx, ax
        ; 480 scan lines -> 240 rows (CRTC timing for 60 Hz)
        mov     dx, 3C2h
        mov     al, 0E3h
        out     dx, al
        mov     dx, 3D4h
        mov     si, crtc
        mov     cx, 9
.crtc:  lodsw
        out     dx, ax
        loop    .crtc

        ; draw 800 lines, one plane at a time: plane p holds the pixels x = 4 * i + p
        mov     ax, 0A000h
        mov     es, ax
        xor     bp, bp                  ; plane
.plane: mov     dx, 3C4h
        mov     al, 2                   ; map mask
        mov     ah, 1
        mov     cx, bp
        shl     ah, cl
        out     dx, ax
        xor     di, di
        xor     bx, bx                  ; y
.row:   xor     si, si                  ; i
.col:   mov     ax, si
        shl     ax, 2
        add     ax, bp                  ; x
        xor     ax, bx                  ; x xor y
        shr     ax, 2
        and     al, 63
        add     al, 32                  ; the rainbow part of the default palette
        stosb
        inc     si
        cmp     si, 80
        jb      .col
        inc     bx
        cmp     bx, 800
        jb      .row
        inc     bp
        cmp     bp, 4
        jb      .plane

        ; scroll: start address = y * 80, y bounces between 0 and 800 - 240
        xor     bx, bx
        mov     cx, 1                   ; direction
.frame: mov     ax, bx
        mov     dx, 80
        mul     dx
        mov     si, ax
        mov     dx, 3D4h
        mov     ax, si
        mov     al, 0Ch                 ; AH = high byte of the start address, AL = index 0Ch
        out     dx, ax
        mov     ax, si
        mov     ah, al                  ; AH = low byte, AL = index 0Dh
        mov     al, 0Dh
        out     dx, ax
        ; wait for the start of the next retrace (the new start address takes effect then)
        mov     dx, 3DAh
.wend:  in      al, dx
        test    al, 8
        jnz     .wend
.wbeg:  in      al, dx
        test    al, 8
        jz      .wbeg
        add     bx, cx
        cmp     bx, 800 - 240
        jb      .keep
        neg     cx
        add     bx, cx
.keep:  mov     ah, 1                   ; a key?
        int     16h
        jz      .frame
        xor     ah, ah
        int     16h
        mov     ax, 3
        int     10h
        ret

crtc:   dw      2C11h                   ; unprotect CRTC 0-7
        dw      0D06h, 3E07h, 4109h, 0EA10h, 0AC11h, 0DF12h, 0E715h, 0616h
`,
  },
  {
    id: 'sprite',
    name: 'Keyboard sprite (arrow keys)',
    file: 'sprite.asm',
    code: `; Move a square with the arrow keys; reads scan codes straight from port 60h.
; ESC quits.
org 100h
bits 16

SPEED equ 2

start:
        mov     ax, 13h
        int     10h
        mov     ax, 0A000h
        mov     es, ax

.loop:
        ; wait for vertical retrace
        mov     dx, 3DAh
.w1:    in      al, dx
        test    al, 8
        jnz     .w1
.w2:    in      al, dx
        test    al, 8
        jz      .w2

        xor     al, al
        call    box             ; erase

        ; update the key state table from the last scan code
        in      al, 60h
        movzx   bx, al
        and     bx, 7Fh
        test    al, 80h
        setz    byte [keys+bx]

        cmp     byte [keys+4Bh], 0      ; left
        je      .nl
        sub     word [px], SPEED
.nl:    cmp     byte [keys+4Dh], 0      ; right
        je      .nr
        add     word [px], SPEED
.nr:    cmp     byte [keys+48h], 0      ; up
        je      .nu
        sub     word [py], SPEED
.nu:    cmp     byte [keys+50h], 0      ; down
        je      .nd
        add     word [py], SPEED
.nd:
        ; keep the square on screen
        cmp     word [px], 312
        jbe     .okx
        mov     word [px], 312          ; also catches negative values (unsigned compare)
        cmp     word [px], 0
.okx:   cmp     word [py], 192
        jbe     .oky
        mov     word [py], 192
.oky:
        mov     al, 14          ; yellow
        call    box

        cmp     byte [keys+1], 0
        je      .loop

        mov     ax, 3
        int     10h
        ret                     ; back to DOS

; draw an 8x8 box at (px, py) with colour al
box:
        mov     dx, [py]
        mov     di, dx
        shl     di, 6
        shl     dx, 8
        add     di, dx
        add     di, [px]
        mov     cx, 8
        cld
.l:     push    cx
        mov     cx, 8
        rep stosb
        add     di, 312
        pop     cx
        loop    .l
        ret

px      dw 156
py      dw 96
keys    times 128 db 0
`,
  },
  {
    id: 'music',
    name: 'PC speaker melody',
    file: 'music.asm',
    code: `; PC speaker: play a melody. PIT channel 2 makes the tone, INT 15h/86h waits.
org 100h
bits 16

start:
        mov     dx, msg
        mov     ah, 09h
        int     21h
        mov     si, melody
.next:  lodsw                   ; ax = PIT count for the note (0 = end of the melody)
        test    ax, ax
        jz      .done
        mov     bx, ax
        lodsw                   ; ax = duration in milliseconds
        push    ax
        mov     al, 0B6h        ; PIT channel 2, low then high byte, mode 3 (square wave)
        out     43h, al
        mov     ax, bx          ; frequency = 1193182 Hz / count
        out     42h, al
        mov     al, ah
        out     42h, al
        in      al, 61h
        or      al, 3           ; bit 0: timer 2 gate, bit 1: speaker on
        out     61h, al
        pop     cx
        call    wait_ms
        in      al, 61h
        and     al, 0FCh        ; speaker off: a short gap between the notes
        out     61h, al
        mov     cx, 40
        call    wait_ms
        jmp     .next
.done:  ret

; in: cx = milliseconds
wait_ms:
        mov     ax, 1000
        mul     cx              ; dx:ax = microseconds
        mov     cx, dx
        mov     dx, ax
        mov     ah, 86h         ; BIOS: wait cx:dx microseconds
        int     15h
        ret

msg     db 'Playing a melody on the PC speaker...', 13, 10, '$'

; PIT counts (1193182 / frequency in Hz) and durations in ms
C4 equ 1193182 / 262
D4 equ 1193182 / 294
E4 equ 1193182 / 330
F4 equ 1193182 / 349
G4 equ 1193182 / 392
A4 equ 1193182 / 440
melody  dw C4, 250, D4, 250, E4, 250, F4, 250, G4, 500, G4, 500
        dw A4, 250, A4, 250, A4, 250, A4, 250, G4, 1000
        dw A4, 250, A4, 250, A4, 250, A4, 250, G4, 1000
        dw F4, 250, F4, 250, F4, 250, F4, 250, E4, 500, E4, 500
        dw D4, 250, D4, 250, D4, 250, D4, 250, C4, 1000
        dw 0
`,
  },
  {
    id: 'adlib',
    name: 'AdLib FM melody (OPL2)',
    file: 'adlib.asm',
    code: `; AdLib / Sound Blaster FM: play a melody with an FM instrument on OPL2 channel 0.
org 100h
bits 16

start:
        mov     dx, msg
        mov     ah, 09h
        int     21h
        mov     si, instrument  ; register, value pairs for channel 0
.inst:  lodsw                   ; al = register, ah = value (0 = end)
        test    al, al
        jz      .play
        call    opl_write
        jmp     .inst
.play:  mov     si, melody
.note:  lodsw                   ; ax = block and F-number of the note (0 = end)
        test    ax, ax
        jz      .done
        mov     bx, ax
        mov     al, 0A0h        ; F-number, low 8 bits
        mov     ah, bl
        call    opl_write
        mov     al, 0B0h        ; key on + block + F-number bits 8-9
        mov     ah, bh
        or      ah, 20h
        call    opl_write
        lodsw                   ; duration in ms
        mov     cx, ax
        call    wait_ms
        mov     al, 0B0h        ; key off: the note fades out with the release rate
        mov     ah, bh
        call    opl_write
        mov     cx, 40
        call    wait_ms
        jmp     .note
.done:  ret

; al = register, ah = value
opl_write:
        push    ax
        push    cx
        push    dx
        mov     dx, 388h
        out     dx, al          ; register index
        mov     cx, 6           ; a real OPL2 needs a short delay after the index...
.d1:    in      al, dx
        loop    .d1
        inc     dx
        mov     al, ah
        out     dx, al          ; value
        dec     dx
        mov     cx, 35          ; ... and a longer one after the value
.d2:    in      al, dx
        loop    .d2
        pop     dx
        pop     cx
        pop     ax
        ret

; in: cx = milliseconds
wait_ms:
        push    ax
        push    dx
        mov     ax, 1000
        mul     cx              ; dx:ax = microseconds
        mov     cx, dx
        mov     dx, ax
        mov     ah, 86h         ; BIOS: wait cx:dx microseconds
        int     15h
        pop     dx
        pop     ax
        ret

msg     db 'AdLib FM: playing a melody on the OPL2...', 13, 10, '$'

; channel 0 (operators 0 and 3): an electric piano-like FM sound
instrument:
        db 01h, 20h             ; enable waveform select
        db 20h, 01h             ; modulator: frequency multiple 1
        db 23h, 01h             ; carrier: frequency multiple 1
        db 40h, 1Ah             ; modulator level (lower = brighter)
        db 43h, 00h             ; carrier level: loud
        db 60h, 0F4h            ; modulator: attack 15, decay 4
        db 63h, 0F2h            ; carrier: attack 15, decay 2
        db 80h, 55h             ; modulator: sustain level 5, release 5
        db 83h, 0A5h            ; carrier: sustain level 10, release 5
        db 0C0h, 06h            ; feedback 3, FM
        dw 0

; block 4 and F-number = frequency * 2^20 / 49716 / 2^4, packed as F-number + block * 1024
C4 equ 345 + 4 * 1024
D4 equ 388 + 4 * 1024
E4 equ 435 + 4 * 1024
F4 equ 460 + 4 * 1024
G4 equ 517 + 4 * 1024
melody  dw E4, 300, E4, 300, F4, 300, G4, 300, G4, 300, F4, 300, E4, 300, D4, 300
        dw C4, 300, C4, 300, D4, 300, E4, 300, E4, 450, D4, 150, D4, 600
        dw 0
`,
  },
  {
    id: 'sb-dma',
    name: 'Sound Blaster DMA playback',
    file: 'sbdma.asm',
    code: `; Sound Blaster: play a tone through DMA channel 1 (auto-init), with an IRQ 7 after every block.
org 100h
bits 16

BUFLEN  equ 1100                ; samples in the DMA buffer (a multiple of the wave's period, 25)

start:
        mov     dx, 226h        ; DSP reset: write 1, then 0; the DSP answers AAh
        mov     al, 1
        out     dx, al
        xor     al, al
        out     dx, al
        call    dsp_read
        cmp     al, 0AAh
        jne     no_sb
        ; fill the buffer with a sawtooth wave: 25 samples per period = 441 Hz at 11025 Hz
        mov     di, buffer
        mov     cx, BUFLEN
        xor     bl, bl
.fill:  mov     al, bl
        mov     ah, 6
        mul     ah              ; 0..144
        add     al, 56
        stosb
        inc     bl
        cmp     bl, 25
        jb      .next
        xor     bl, bl
.next:  loop    .fill
        ; IRQ 7 (INT 0Fh): save the old vector, install ours, unmask IRQ 7 at the PIC
        mov     ax, 350Fh
        int     21h
        mov     word [old_irq], bx
        mov     word [old_irq+2], es
        mov     ax, 250Fh
        mov     dx, irq_handler
        int     21h
        in      al, 21h
        and     al, 7Fh
        out     21h, al
        ; DMA channel 1: buffer address (page:offset of the linear address), length, auto-init
        mov     al, 5
        out     0Ah, al         ; mask channel 1
        xor     al, al
        out     0Ch, al         ; clear the address flip-flop
        mov     al, 59h         ; single mode, auto-init, read (memory -> Sound Blaster), channel 1
        out     0Bh, al
        mov     ax, cs
        mov     dx, ax
        shl     ax, 4
        shr     dx, 12
        add     ax, buffer      ; dx:ax = linear address
        adc     dx, 0
        out     02h, al         ; address, low byte
        mov     al, ah
        out     02h, al         ; high byte
        mov     al, dl
        out     83h, al         ; page
        mov     ax, BUFLEN - 1
        out     03h, al         ; length - 1
        mov     al, ah
        out     03h, al
        mov     al, 1
        out     0Ah, al         ; unmask channel 1
        ; DSP: speaker on, 11025 Hz, block size = half the buffer, start auto-init 8-bit output
        mov     al, 0D1h
        call    dsp_write
        mov     al, 40h         ; time constant = 256 - 1000000 / rate
        call    dsp_write
        mov     al, 256 - 1000000 / 11025
        call    dsp_write
        mov     al, 48h         ; block size - 1: low byte, then high byte
        call    dsp_write
        mov     ax, BUFLEN / 2 - 1
        call    dsp_write
        mov     al, ah
        call    dsp_write
        mov     al, 1Ch         ; auto-init 8-bit DMA output
        call    dsp_write
        mov     dx, playing
        mov     ah, 09h
        int     21h
.wait:  hlt                     ; sleep until the next interrupt
        cmp     word [irqs], 40 ; 40 blocks of 50 ms = 2 s
        jb      .wait
        mov     al, 0DAh        ; leave auto-init mode after the current block
        call    dsp_write
        mov     al, 0D3h        ; speaker off
        call    dsp_write
        ; restore IRQ 7
        cli
        in      al, 21h
        or      al, 80h
        out     21h, al
        sti
        push    ds
        lds     dx, [old_irq]
        mov     ax, 250Fh
        int     21h
        pop     ds
        mov     dx, done
        mov     ah, 09h
        int     21h
        ret
no_sb:  mov     dx, nosb
        mov     ah, 09h
        int     21h
        ret

irq_handler:
        push    ax
        push    dx
        inc     word [cs:irqs]
        mov     dx, 22Eh        ; acknowledge the IRQ at the DSP
        in      al, dx
        mov     al, 20h         ; EOI at the PIC
        out     20h, al
        pop     dx
        pop     ax
        iret

; write al to the DSP (waits until it accepts data)
dsp_write:
        push    dx
        push    ax
        mov     dx, 22Ch
.busy:  in      al, dx
        test    al, 80h
        jnz     .busy
        pop     ax
        out     dx, al
        pop     dx
        ret

; read a byte from the DSP into al (waits until one is available)
dsp_read:
        push    dx
        mov     dx, 22Eh
.wait:  in      al, dx
        test    al, 80h
        jz      .wait
        mov     dx, 22Ah
        in      al, dx
        pop     dx
        ret

irqs    dw 0
old_irq dd 0
playing db 'Playing a 441 Hz sawtooth through DMA...', 13, 10, '$'
done    db 'Done.', 13, 10, '$'
nosb    db 'No Sound Blaster found.', 13, 10, '$'
buffer:                         ; BUFLEN bytes of free memory after the program (a COM program owns its 64 KiB segment)
`,
  },
  {
    id: 'midi',
    name: 'MIDI melody (MPU-401)',
    file: 'midi.asm',
    code: `; MIDI: send a melody with drums to the MPU-401 (UART mode at 330h). It plays on the built-in OPL2
; General MIDI synth, or on a MIDI device chosen under "MIDI" in the Run tab.
org 100h
bits 16

start:
        mov     dx, msg
        mov     ah, 09h
        int     21h
        mov     dx, 331h
        mov     al, 0FFh        ; reset
        out     dx, al
        mov     al, 3Fh         ; UART mode: every byte written to 330h goes to MIDI out
        out     dx, al
        mov     al, 0C0h        ; program change on channel 1 ...
        call    midi
        mov     al, 0           ; ... to 0: acoustic grand piano
        call    midi
        mov     si, melody
.note:  lodsb                   ; al = note (0 = end)
        test    al, al
        jz      .done
        mov     bl, al
        mov     al, 90h         ; note on, channel 1: note, velocity
        call    midi
        mov     al, bl
        call    midi
        mov     al, 100
        call    midi
        mov     al, 99h         ; note on, channel 10 (drums): closed hi-hat
        call    midi
        mov     al, 42
        call    midi
        mov     al, 80
        call    midi
        lodsb                   ; duration in 10 ms
        mov     ah, 10
        mul     ah
        mov     cx, ax
        call    wait_ms
        mov     al, 80h         ; note off
        call    midi
        mov     al, bl
        call    midi
        xor     al, al
        call    midi
        jmp     .note
.done:  ret

; send al to the MPU-401 (waits until it is ready)
midi:
        push    dx
        push    ax
        mov     dx, 331h
.busy:  in      al, dx
        test    al, 40h         ; bit 6 set: not ready for data
        jnz     .busy
        pop     ax
        dec     dx
        out     dx, al
        pop     dx
        ret

; in: cx = milliseconds
wait_ms:
        push    ax
        push    dx
        mov     ax, 1000
        mul     cx              ; dx:ax = microseconds
        mov     cx, dx
        mov     dx, ax
        mov     ah, 86h         ; BIOS: wait cx:dx microseconds
        int     15h
        pop     dx
        pop     ax
        ret

msg     db 'Sending a melody to the MPU-401...', 13, 10, '$'
; MIDI note numbers (60 = middle C) and durations in 10 ms
melody  db 64, 30, 64, 30, 65, 30, 67, 30, 67, 30, 65, 30, 64, 30, 62, 30
        db 60, 30, 60, 30, 62, 30, 64, 30, 64, 45, 62, 15, 62, 60
        db 0
`,
  },
  {
    id: 'midi-in',
    name: 'MIDI in monitor + AdLib synth',
    file: 'midimon.asm',
    code: `; MIDI in monitor and AdLib synth: shows the bytes arriving at the MPU-401 (330h) in hex, one MIDI message
; per line, and plays the notes on the OPL2 (388h), on its 9 channels in turn.
; Choose a device under "MIDI in" in the Run tab, then play. Press Esc to quit.
org 100h
bits 16

start:
        mov     dx, msg
        mov     ah, 09h
        int     21h
        call    opl_init
        mov     dx, 331h
        mov     al, 0FFh        ; reset
        out     dx, al
        mov     al, 3Fh         ; UART mode: MIDI in bytes can be read from 330h
        out     dx, al
        dec     dx
        in      al, dx          ; the acknowledge (FEh)
.poll:  mov     ah, 01h         ; a key pressed?
        int     16h
        jz      .midi
        xor     ah, ah
        int     16h
        cmp     al, 27          ; Esc: quit
        je      .done
.midi:  mov     dx, 331h
        in      al, dx
        test    al, 80h         ; status bit 7 clear: a byte is waiting at 330h
        jnz     .idle
        dec     dx
        in      al, dx
        cmp     al, 0F8h        ; skip the timing clock and active sensing, which many devices send all the time
        je      .poll
        cmp     al, 0FEh
        je      .poll
        test    al, 80h         ; a status byte starts a new line
        jz      .data
        call    newline
.data:  call    print_hex
        push    ax
        mov     dl, ' '
        mov     ah, 02h
        int     21h
        pop     ax
        call    midi_byte
        jmp     .poll
.idle:  hlt                     ; nothing there: sleep until the next interrupt
        jmp     .poll
.done:  mov     dx, 331h
        mov     al, 0FFh        ; reset the MPU-401 (leaves UART mode)
        out     dx, al
        mov     cx, 9           ; all notes off
        xor     bx, bx
.off:   mov     al, 0B0h
        add     al, bl
        mov     ah, [keyoff + bx]
        call    opl_write
        inc     bx
        loop    .off
        ret

; MIDI parser: al = byte. Note on/off (any channel, also with running status) play on the OPL2.
midi_byte:
        test    al, 80h
        jz      .data
        cmp     al, 0F0h        ; system messages: no running status
        jb      .status
        mov     byte [status], 0
        ret
.status:
        mov     [status], al
        mov     byte [count], 0
        ret
.data:  mov     ah, [status]
        and     ah, 0F0h
        jz      .ret            ; no status yet
        cmp     ah, 0C0h        ; program change, channel pressure: one data byte
        je      .ret
        cmp     ah, 0D0h
        je      .ret
        inc     byte [count]
        cmp     byte [count], 1
        jne     .second
        mov     [data1], al
.ret:   ret
.second:
        mov     byte [count], 0
        mov     bl, [data1]     ; bl = note, al = velocity
        cmp     ah, 80h
        je      note_off
        cmp     ah, 90h
        jne     .ret
        test    al, al          ; note on with velocity 0 = note off
        jz      note_off
        ; fall through

; bl = MIDI note: key on the next OPL channel
note_on:
        mov     di, [next]
        mov     al, 0B0h        ; key off whatever this channel played
        add     ax, di
        mov     ah, [keyoff + di]
        call    opl_write
        mov     [notes + di], bl
        mov     al, bl          ; octave and note: al = note / 12, ah = note mod 12
        xor     ah, ah
        mov     cl, 12
        div     cl
        mov     cl, al          ; block = note / 12 - 1 (MIDI octave), 0..7
        sub     cl, 1
        jnc     .b1
        xor     cl, cl
.b1:    cmp     cl, 7
        jbe     .b2
        mov     cl, 7
.b2:    mov     al, ah
        xor     ah, ah
        mov     si, ax
        shl     si, 1
        mov     dx, [fnums + si] ; F-number of the note in its octave
        mov     al, 0A0h
        add     ax, di
        mov     ah, dl
        call    opl_write       ; F-number, low 8 bits
        shl     cl, 1
        shl     cl, 1
        or      cl, dh          ; block << 2 | F-number bits 8-9
        mov     [keyoff + di], cl
        mov     al, 0B0h
        add     ax, di
        mov     ah, cl
        or      ah, 20h         ; key on
        call    opl_write
        inc     di              ; the next note goes to the next channel
        cmp     di, 9
        jb      .n
        xor     di, di
.n:     mov     [next], di
        ret

; bl = MIDI note: key off the channels playing it
note_off:
        xor     di, di
.l:     cmp     [notes + di], bl
        jne     .next
        mov     byte [notes + di], 0FFh
        mov     al, 0B0h
        add     ax, di
        mov     ah, [keyoff + di]
        call    opl_write
.next:  inc     di
        cmp     di, 9
        jb      .l
        ret

; the same instrument (an electric piano) on all 9 channels
opl_init:
        mov     al, 01h         ; waveform select on
        mov     ah, 20h
        call    opl_write
        xor     bx, bx
.ch:    mov     si, instrument
.reg:   lodsw                   ; al = register (for operator 0), ah = value; 0 = end
        test    al, al
        jz      .feedback
        add     al, [ops + bx]  ; the channel's modulator; carrier registers are listed with +3
        call    opl_write
        jmp     .reg
.feedback:
        mov     al, 0C0h
        add     al, bl
        mov     ah, 06h         ; feedback 3, FM
        call    opl_write
        inc     bx
        cmp     bx, 9
        jb      .ch
        ret

; al = register, ah = value
opl_write:
        push    ax
        push    cx
        push    dx
        mov     dx, 388h
        out     dx, al
        mov     cx, 6           ; delays for real hardware
.d1:    in      al, dx
        loop    .d1
        inc     dx
        mov     al, ah
        out     dx, al
        dec     dx
        mov     cx, 35
.d2:    in      al, dx
        loop    .d2
        pop     dx
        pop     cx
        pop     ax
        ret

newline:
        push    dx
        push    ax
        mov     dx, crlf
        mov     ah, 09h
        int     21h
        pop     ax
        pop     dx
        ret

; print al as two hex digits
print_hex:
        push    ax
        push    cx
        push    dx
        mov     dh, al
        mov     cl, 4
        shr     al, cl
        call    .digit
        mov     al, dh
        and     al, 0Fh
        call    .digit
        pop     dx
        pop     cx
        pop     ax
        ret
.digit: add     al, '0'
        cmp     al, '9'
        jbe     .out
        add     al, 'A' - '9' - 1
.out:   mov     dl, al
        mov     ah, 02h
        int     21h
        ret

msg     db 'MIDI in monitor + AdLib synth - play on the device chosen under "MIDI in". Esc quits.', 13, 10, '$'
crlf    db 13, 10, '$'
status  db 0
count   db 0
data1   db 0
next    dw 0
notes   times 9 db 0FFh     ; the note each channel plays (FFh = none)
keyoff  times 9 db 0        ; register B0h value of each channel without the key-on bit
ops     db 0, 1, 2, 8, 9, 10, 16, 17, 18 ; modulator operator of each channel (carrier = +3)
; F-numbers of C, C#, D ... B for "block = octave" (frequency * 2^20 / 49716 / 2^block)
fnums   dw 345, 365, 387, 410, 435, 460, 488, 517, 547, 580, 614, 651
instrument:
        db 20h, 01h, 23h, 01h   ; modulator, carrier: frequency multiple 1
        db 40h, 1Ah, 43h, 00h   ; levels: modulator (brightness), carrier (loud)
        db 60h, 0F4h, 63h, 0F2h ; attack 15, decay 4 / 2
        db 80h, 55h, 83h, 0A5h  ; sustain level, release 5
        db 0E0h, 00h, 0E3h, 00h ; sine waves
        dw 0
`,
  },
  {
    id: 'files',
    name: 'DOS files: write, read, list',
    file: 'files.asm',
    code: `; DOS files: write a text file to drive C:, read it back, then list the files. See the Files tab afterwards.
org 100h
bits 16

start:
        mov     ah, 3Ch         ; create (or truncate) a file: DS:DX = name, CX = attributes
        xor     cx, cx
        mov     dx, fname
        int     21h
        jc      error
        mov     bx, ax          ; the file handle
        mov     ah, 40h         ; write CX bytes from DS:DX
        mov     cx, textlen
        mov     dx, text
        int     21h
        mov     ah, 3Eh         ; close
        int     21h

        mov     ax, 3D00h       ; open for reading
        mov     dx, fname
        int     21h
        jc      error
        mov     bx, ax
        mov     ah, 3Fh         ; read up to CX bytes into DS:DX; AX = bytes read
        mov     cx, 200
        mov     dx, buf
        int     21h
        mov     cx, ax
        mov     ah, 3Eh
        int     21h
        mov     dx, readmsg
        call    print
        mov     ah, 40h         ; write what was read to standard output (handle 1)
        mov     bx, 1
        mov     dx, buf
        int     21h

        mov     dx, listmsg
        call    print
        mov     ah, 1Ah         ; the DTA receives the find results
        mov     dx, dta
        int     21h
        mov     ah, 4Eh         ; find first: CX = attributes, DS:DX = pattern
        xor     cx, cx
        mov     dx, pattern
.next:  int     21h
        jc      .done           ; no more files
        mov     si, dta + 1Eh   ; the file name (ASCIIZ)
.name:  lodsb
        test    al, al
        jz      .eol
        mov     dl, al
        mov     ah, 02h
        int     21h
        jmp     .name
.eol:   mov     dx, crlf
        call    print
        mov     ah, 4Fh         ; find next
        jmp     .next
.done:  ret

error:  mov     dx, errmsg
print:  mov     ah, 09h
        int     21h
        ret

fname   db 'C:\\HELLO.TXT', 0
text    db 'Hello from a DOS program!', 13, 10, 'This file is on drive C:.', 13, 10
textend:
textlen equ textend - text
pattern db 'C:\\*.*', 0
readmsg db 'Read back:', 13, 10, '$'
listmsg db 'Files on C:', 13, 10, '$'
errmsg  db 'File error', 13, 10, '$'
crlf    db 13, 10, '$'
dta:    times 43 db 0
buf:
`,
  },
  {
    id: 'upper',
    name: 'Standard input: upper case',
    file: 'upper.asm',
    code: `; A filter: copies standard input to standard output in upper case, until the end of the input.
; Type text in "Standard input" in the Run tab (like upper < file.txt), or leave it empty and type lines;
; Ctrl+Z (or an empty input) ends.
org 100h
bits 16

start:
.next:  mov     ah, 3Fh         ; read from handle 0 (standard input)
        xor     bx, bx
        mov     cx, 128
        mov     dx, buf
        int     21h
        jc      .done
        test    ax, ax          ; 0 bytes: end of the input
        jz      .done
        mov     cx, ax
        mov     si, buf
.conv:  mov     al, [si]
        cmp     al, 1Ah         ; Ctrl+Z: end of file
        je      .done
        cmp     al, 'a'
        jb      .keep
        cmp     al, 'z'
        ja      .keep
        sub     al, 'a' - 'A'
        mov     [si], al
.keep:  inc     si
        loop    .conv
        mov     cx, si          ; write the converted bytes to handle 1 (standard output)
        sub     cx, buf
        mov     ah, 40h
        mov     bx, 1
        mov     dx, buf
        int     21h
        jmp     .next
.done:  ret

buf:
`,
  },
  {
    id: 'qb-fill',
    name: 'QBasic routine: fill screen',
    file: 'qbfill.asm',
    code: `; For QBasic: CALL ABSOLUTE(colour%, offs%)  - use the QBasic export formats.
; The routine fills mode 13h video memory with the given colour.
; (Running it here only demonstrates the code, the stack arguments are garbage.)
org 0
bits 16

        push    bp
        mov     bp, sp
        push    es
        push    di
        mov     bx, [bp+6]      ; near pointer to colour%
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
        retf    2
`,
  },
];
