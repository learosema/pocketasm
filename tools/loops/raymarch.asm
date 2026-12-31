; raymarch.asm - raymarch.glsl for DOS: VESA 320x200 in 65,536 colours, one FPU raymarcher per pixel (FASM).
; A benchmark for the GPU and worker experiments (#227). Every pixel stands alone: EDI counts them, PUSHA/POPA keep the
; registers, and the values in memory are written before they're read. Esc ends it.
org 100h

STEPS = 48
PIXELS = 64000

        mov     ax, 4F02h
        mov     bx, 10Eh                ; 320x200, 5:6:5
        int     10h
        push    0A000h
        pop     es
        fninit

frame:  fild    [ticks]                 ; the ball: 0.9 + 0.3 cos(2 time), a tick is 0.075 s
        fmul    [rate]
        fcos
        fmul    [bob]
        fadd    [rest]
        fstp    [sy]
        xor     edi, edi

pixel:  test    di, 7FFFh               ; the first pixel of each 64 KB bank
        jnz     inbank
        pusha
        mov     ax, 4F05h
        xor     bx, bx
        mov     dx, di
        shr     dx, 15
        int     10h
        popa
inbank: pusha
        mov     ax, di                  ; x, y
        xor     dx, dx
        mov     bx, 320
        div     bx
        sub     dx, 160
        mov     [ix], dx
        mov     bx, 100
        sub     bx, ax
        mov     [iy], bx

        ; rd = normalize(x / 200, y / 200 - 0.25, 1.2)
        fild    [ix]
        fmul    [inv200]
        fild    [iy]
        fmul    [inv200]
        fsub    [tilt]
        fld     [focal]                 ; z y x
        fld     st2
        fmul    st0, st0
        fld     st2
        fmul    st0, st0
        faddp   st1, st0
        fld     st1
        fmul    st0, st0
        faddp   st1, st0
        fsqrt                           ; len z y x
        fdiv    st3, st0
        fdiv    st2, st0
        fdivp   st1, st0                ; z y x
        fstp    [dz]
        fstp    [dy]
        fstp    [dx_]

        fldz
        fstp    [t]
        mov     cx, STEPS
march:  call    along                   ; p = ro + rd t
        call    map                     ; d
        fld     [eps]                   ; eps d
        fcomip  st0, st1
        ja      hit
        fadd    [t]
        fst     [t]
        fld     [far_]                  ; far t
        fcomip  st0, st1
        fstp    st0
        jb      sky
        loop    march

sky:    fld     [skyr]
        fld     [skyg]
        fld     [skyb]                  ; b g r
        jmp     store

hit:    fstp    st0
        ; the normal: four samples around the point (a tetrahedron)
        fld     [px]
        fstp    [hx]
        fld     [py]
        fstp    [hy]
        fld     [pz]
        fstp    [hz]
        mov     si, corners
        mov     bx, d0
        mov     cx, 4
sample: fld     [hx]
        fadd    dword [si]
        fstp    [px]
        fld     [hy]
        fadd    dword [si+4]
        fstp    [py]
        fld     [hz]
        fadd    dword [si+8]
        fstp    [pz]
        call    map
        fstp    dword [bx]
        add     si, 12
        add     bx, 4
        loop    sample

        fld     [d0]                    ; nx = a - b - c + d
        fsub    [d1]
        fsub    [d2]
        fadd    [d3]
        fld     [d2]                    ; ny = c + d - a - b
        fadd    [d3]
        fsub    [d0]
        fsub    [d1]
        fld     [d1]                    ; nz = b + d - a - c
        fadd    [d3]
        fsub    [d0]
        fsub    [d2]                    ; z y x
        fld     st2
        fmul    st0, st0
        fld     st2
        fmul    st0, st0
        faddp   st1, st0
        fld     st1
        fmul    st0, st0
        faddp   st1, st0
        fsqrt                           ; len z y x
        fxch    st3                     ; x z y len
        fmul    [lx]
        fxch    st2                     ; y z x len
        fmul    [ly]
        faddp   st2, st0                ; z (x+y) len
        fmul    [lz]
        faddp   st1, st0                ; dot len
        fdivrp  st1, st0                ; dot / len
        fldz                            ; 0 v
        fcomi   st0, st1
        fcmovb  st0, st1                ; max(0, v)
        fstp    st1
        fmul    [kd]
        fadd    [ka]                    ; diffuse

        ; the colour: orange, or the floor's squares
        fld     [hy]
        fld     [flat]                  ; 0.01 y diffuse
        fcomip  st0, st1
        fstp    st0
        jbe     object
        fld     [hx]
        fsub    [half]
        fistp   [ix]
        fld     [hz]
        fsub    [half]
        fistp   [iy]
        mov     ax, [ix]
        add     ax, [iy]
        fld     [light]
        test    al, 1
        jz      @f
        fstp    st0
        fld     [darkc]
@@:     fmulp   st1, st0                ; grey
        fld     st0
        fld     st0                     ; b g r
        jmp     fog
object: fld     st0
        fmul    [orangeg]               ; g d
        fld     st1
        fmul    [orangeb]               ; b g r(=d)

fog:    fld     [one]
        fld     [t]
        fdiv    [far_]
        fsubp   st1, st0                ; f b g r, f = 1 - t / far
        ; c = sky + (c - sky) f, for b, g, r in turn
        fxch    st1                     ; b f g r
        fsub    [skyb]
        fmul    st0, st1
        fadd    [skyb]
        fxch    st2                     ; g f b r
        fsub    [skyg]
        fmul    st0, st1
        fadd    [skyg]
        fxch    st3                     ; r f b g
        fsub    [skyr]
        fmul    st0, st1
        fadd    [skyr]
        fxch    st1                     ; f r b g
        fstp    st0                     ; r b g
        fxch    st2                     ; g b r
        fxch    st1                     ; b g r

store:  fmul    [c31]                   ; b g r -> 5:6:5
        fistp   [ib]
        fmul    [c63]
        fistp   [ig]
        fmul    [c31]
        fistp   [ir]
        popa
        pusha
        mov     ax, [ir]
        shl     ax, 11
        mov     bx, [ig]
        shl     bx, 5
        or      ax, bx
        or      ax, [ib]
        mov     bx, di
        shl     bx, 1
        mov     [es:bx], ax
        popa

        inc     edi
        cmp     edi, [limit]           ; PIXELS; the worker experiment (workers.js) sets it to run a slice
        jb      pixel
done:   nop                             ; (where that experiment stops a machine)
        nop

        inc     [ticks]
        in      al, 60h
        cmp     al, 1
        jne     frame
        mov     ax, 3
        int     10h
        ret

; p = ro + rd t
along:  fld     [dx_]
        fmul    [t]
        fstp    [px]
        fld     [dy]
        fmul    [t]
        fadd    [roy]
        fstp    [py]
        fld     [dz]
        fmul    [t]
        fadd    [roz]
        fstp    [pz]
        ret

; st0 = the distance from p to the scene: ball, ring and floor (needs two free FPU registers more)
map:    fld     [px]
        fmul    st0, st0
        fld     [pz]
        fmul    st0, st0
        faddp   st1, st0                ; xz2
        fld     [py]
        fsub    [sy]
        fmul    st0, st0
        fadd    st0, st1
        fsqrt
        fsub    [radius]                ; ball xz2
        fxch    st1
        fsqrt
        fsub    [ringr]
        fmul    st0, st0
        fld     [py]
        fsub    [ringy]
        fmul    st0, st0
        faddp   st1, st0
        fsqrt
        fsub    [tube]                  ; ring ball
        fcomi   st0, st1
        fcmovnb st0, st1
        fstp    st1
        fld     [py]                    ; y d
        fcomi   st0, st1
        fcmovnb st0, st1
        fstp    st1
        ret

rate    dd 0.15
bob     dd 0.3
rest    dd 0.9
inv200  dd 0.005
tilt    dd 0.25
focal   dd 1.2
roy     dd 1.5
roz     dd -3.5
eps     dd 0.002
far_    dd 20.0
radius  dd 0.6
ringr   dd 1.2
ringy   dd 0.3
tube    dd 0.25
corners dd 0.002, -0.002, -0.002,  -0.002, -0.002, 0.002,  -0.002, 0.002, -0.002,  0.002, 0.002, 0.002
lx      dd 0.597
ly      dd 0.697
lz      dd -0.398
kd      dd 0.85
ka      dd 0.15
flat    dd 0.01
half    dd 0.5
light   dd 0.9
darkc   dd 0.35
orangeg dd 0.55
orangeb dd 0.2
one     dd 1.0
skyr    dd 0.35
skyg    dd 0.55
skyb    dd 0.9
c31     dd 31.0
c63     dd 63.0

limit   dd PIXELS
ticks   dw 0
ix      dw ?
iy      dw ?
ir      dw ?
ig      dw ?
ib      dw ?
sy      dd ?
dx_     dd ?
dy      dd ?
dz      dd ?
t       dd ?
px      dd ?
py      dd ?
pz      dd ?
hx      dd ?
hy      dd ?
hz      dd ?
d0      dd ?
d1      dd ?
d2      dd ?
d3      dd ?
