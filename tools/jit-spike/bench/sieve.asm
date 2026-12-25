; primes below 60000, again and again (byte array at ES:0)
org 100h
        cli
        mov ax, cs
        add ax, 1000h
        mov es, ax
again:  xor di, di
        mov cx, 30000
        mov ax, 0101h
        rep stosw
        mov bx, 2
outer:  cmp byte [es:bx], 0
        je next
        mov si, bx
        add si, bx
        jc next
inner:  mov byte [es:si], 0
        add si, bx
        jnc inner
next:   inc bx
        cmp bx, 245
        jb outer
        inc word [rounds]
        jmp again
rounds  dw 0
