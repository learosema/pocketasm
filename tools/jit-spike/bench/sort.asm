; bubble sort of 300 words with a compare subroutine, then scramble them again (calls, push/pop, memory)
org 100h
        cli
again:  mov cx, 300
        mov di, data
        mov ax, [seed]
fill:   imul ax, ax, 25173
        add ax, 13849
        mov [di], ax
        add di, 2
        loop fill
        mov [seed], ax
        mov dx, 299
pass:   mov si, data
        mov cx, dx
cmpl:   call cmpswap
        add si, 2
        loop cmpl
        dec dx
        jnz pass
        jmp again
cmpswap:
        push ax
        push bx
        mov ax, [si]
        mov bx, [si + 2]
        cmp ax, bx
        jle .ok
        mov [si], bx
        mov [si + 2], ax
.ok:    pop bx
        pop ax
        ret
seed dw 1
data: times 300 dw 0
