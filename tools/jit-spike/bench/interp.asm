; a tiny bytecode interpreter (a jump table, like BASIC runtimes and game scripts): a loop that sums and branches
org 100h
        cli
again:  mov si, prog
        xor ax, ax
        mov cx, 1000
disp:   lodsb
        xor bh, bh
        mov bl, al
        shl bx, 1
        jmp [table + bx]
op_inc: inc ax
        jmp disp
op_add: add ax, cx
        jmp disp
op_xor: xor ax, 5555h
        jmp disp
op_dec: dec cx
        jz again
        mov si, prog
        jmp disp
table   dw op_inc, op_add, op_xor, op_dec
prog    db 0, 1, 0, 2, 1, 0, 2, 0, 1, 3
