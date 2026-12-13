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
