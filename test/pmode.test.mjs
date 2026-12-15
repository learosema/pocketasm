// Protected mode, step 1 (ring 0, GDT/IDT, 32-bit code, no paging), unreal mode and the A20 gate.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';

const at = (m, r, name) => (m.loadSeg << 4) + r.symbols.get(name).v;
const dword = (m, a) => (m.physMem[a] | (m.physMem[a + 1] << 8) | (m.physMem[a + 2] << 16) | (m.physMem[a + 3] << 24)) >>> 0;

// a .COM at 1000:0100: the GDT's bases are linear, so the code works with offsets from 10000h
const GDT = `
gdt:    dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh       ; 08h: code, base 0, 4 GB, 32-bit
        dw 0FFFFh, 0, 9200h, 0CFh       ; 10h: data, base 0, 4 GB
        dw 0FFFFh, 0, 9A01h, 0          ; 18h: code, base 10000h, 64 KB, 16-bit (to go back)
gdt_end:
gdtr:   dw gdt_end - gdt - 1
        dd 10000h + gdt`;

describe('protected mode', () => {
  it('switches to 32-bit protected mode, writes above 1 MB, and comes back to real mode', () => {
    const { m, r, res } = run(`org 100h
        cli
        in al, 92h               ; A20 on
        or al, 2
        out 92h, al
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        jmp dword 08h:10000h + pm32
bits 32
pm32:   mov ax, 10h
        mov ds, ax
        mov es, ax
        mov ss, ax
        mov esp, 90000h
        mov dword [200000h], 12345678h   ; 2 MB: above the first MB
        mov eax, [200000h]
        add eax, 1
        mov [10000h + result], eax
        jmp 18h:back16          ; a 16-bit code segment, base 10000h
bits 16
back16: mov eax, cr0
        and al, 0FEh
        mov cr0, eax
        jmp 1000h:real
real:   mov ax, cs
        mov ds, ax
        mov ss, ax
        mov sp, 0FFFEh
        mov word [back], 1
        ret
result  dd 0
back    dw 0
${GDT}`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(dword(m, 0x200000), 0x12345678);
    assert.equal(dword(m, at(m, r, 'result')), 0x12345679);
    assert.equal(m.mem[at(m, r, 'back')], 1, 'back in real mode');
  });

  it('runs interrupts through the IDT (an INT instruction and a divide error)', () => {
    const { m, r, res } = run(`org 100h
        cli
        lgdt [gdtr]
        lidt [idtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        jmp dword 08h:10000h + pm32
bits 32
pm32:   mov ax, 10h
        mov ds, ax
        mov ss, ax
        mov esp, 90000h
        int 30h
        xor edx, edx
        xor ecx, ecx
        mov eax, 5
        div ecx                  ; divide error -> vector 0
        mov dword [10000h + done], 1
        hlt
isr30:  mov dword [10000h + hit30], 1
        iretd
isr0:   mov dword [10000h + hit0], 1
        add dword [esp], 2       ; skip the 2-byte div
        iretd
hit30   dd 0
hit0    dd 0
done    dd 0
idt:    dw (10000h + isr0) & 0FFFFh, 08h, 8E00h, (10000h + isr0) >> 16    ; vector 0: 32-bit interrupt gate
        times 30h - 1 dq 0
        dw (10000h + isr30) & 0FFFFh, 08h, 8E00h, (10000h + isr30) >> 16  ; vector 30h
idt_end:
idtr:   dw idt_end - idt - 1
        dd 10000h + idt
${GDT}`, { budget: 100000 });
    assert.equal(res, 'halt', m.cpu.error);
    assert.equal(dword(m, at(m, r, 'hit30')), 1);
    assert.equal(dword(m, at(m, r, 'hit0')), 1);
    assert.equal(dword(m, at(m, r, 'done')), 1);
  });

  it('unreal mode: back in real mode, a data segment keeps its 4 GB limit', () => {
    const { m, r, res } = run(`org 100h
        cli
        mov ax, 2401h            ; A20 on (BIOS style, through port 92h here)
        in al, 92h
        or al, 2
        out 92h, al
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        mov bx, 10h
        mov fs, bx               ; FS: 4 GB limit
        and al, 0FEh
        mov cr0, eax
        xor bx, bx
        mov fs, bx               ; real mode again: base 0, the limit stays
        mov dword [fs:300000h], 0CAFEBABEh
        mov eax, [fs:300000h]
        mov [cs:val], eax
        sti
        ret
val     dd 0
${GDT}`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(dword(m, 0x300000), 0xcafebabe);
    assert.equal(dword(m, at(m, r, 'val')), 0xcafebabe);
  });

  it('A20: off, addresses wrap at 1 MB (FFFF:0010 = 0); on, they reach the HMA', () => {
    const { m, r } = run(`org 100h
        push 0
        pop es
        push 0FFFFh
        pop fs
        mov byte [es:0], 11h
        mov al, [fs:10h]         ; A20 off: 0000:0000
        mov [wrapped], al
        in al, 92h
        or al, 2
        out 92h, al
        mov byte [fs:10h], 22h   ; A20 on: 100000h
        mov al, [es:0]
        mov [low], al
        ret
wrapped db 0
low     db 0`);
    assert.equal(m.mem[at(m, r, 'wrapped')], 0x11);
    assert.equal(m.mem[at(m, r, 'low')], 0x11, 'linear 0 unchanged');
    assert.equal(m.physMem[0x100000], 0x22);
  });

  it('stops with a message for what step 1 does not do (an LDT selector)', () => {
    const { m, res } = run(`org 100h
        cli
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        mov ax, 0Ch              ; TI = 1: the LDT
        mov ds, ax
        ret
${GDT}`);
    assert.equal(res, 'error');
    assert.match(m.cpu.error, /LDT selectors are not supported/);
  });
});
