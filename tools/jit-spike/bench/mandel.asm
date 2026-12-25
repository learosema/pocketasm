; integer Mandelbrot (8.8 fixed point) over 320x200, iterations counted into a buffer
org 100h
        cli
again:  mov word [y], -100
yl:     mov word [x], -160
xl:     mov ax, [x]
        mov cx, 13
        imul cx            ; cr = x * 13 (about -2..2 in 8.8)
        mov [cr], ax
        mov ax, [y]
        imul cx
        mov [ci], ax
        xor si, si         ; zr
        xor di, di         ; zi
        mov cx, 32
it:     mov ax, si
        imul si
        mov al, ah
        mov ah, dl         ; zr^2 >> 8
        mov bx, ax
        mov ax, di
        imul di
        mov al, ah
        mov ah, dl         ; zi^2 >> 8
        mov bp, ax
        add ax, bx
        cmp ax, 1024       ; |z|^2 > 4
        jg done
        mov ax, si
        imul di
        mov al, ah
        mov ah, dl
        shl ax, 1
        add ax, [ci]
        mov di, ax         ; zi = 2 zr zi + ci
        mov ax, bx
        sub ax, bp
        add ax, [cr]
        mov si, ax         ; zr = zr^2 - zi^2 + cr
        loop it
done:   mov bx, [x]
        add bx, 160
        mov [count + bx], cl
        inc word [x]
        cmp word [x], 160
        jl xl
        inc word [y]
        cmp word [y], 100
        jl yl
        jmp again
x  dw 0
y  dw 0
cr dw 0
ci dw 0
count: times 320 db 0
