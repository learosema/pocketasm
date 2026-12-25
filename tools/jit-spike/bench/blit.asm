; copy a 64000-byte picture to the VGA memory (rep movsw) and change it a little
org 100h
        cli
        mov ax, 13h
        int 10h
        mov ax, 0a000h
        mov es, ax
        mov ax, cs
        add ax, 1000h
        mov ds, ax
again:  xor si, si
        xor di, di
        mov cx, 32000
        rep movsw
        inc byte [ds:0]
        jmp again
