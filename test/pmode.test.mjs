// Protected mode, step 1 (ring 0, GDT/IDT, 32-bit code, no paging), unreal mode and the A20 gate.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run as runAt } from './helpers.mjs';

const at = (m, r, name) => (m.loadSeg << 4) + r.symbols.get(name).v;
const dword = (m, a) => (m.physMem[a] | (m.physMem[a + 1] << 8) | (m.physMem[a + 2] << 16) | (m.physMem[a + 3] << 24)) >>> 0;

const run = (src, opts) => runAt(src, { ...opts, load: { segment: 0x1000 } });
// a .COM at 1000:0100 (the segment is fixed, see run.segment): the GDT's bases are linear, so the code works with offsets from 10000h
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

  it('a fault without an IDT for it is a triple fault: the machine stops and says why', () => {
    const { m, res } = run(`org 100h
        cli
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        mov ax, 0Ch              ; TI = 1: the LDT (there is none): #GP(000Ch)
        mov ds, ax
        ret
${GDT}`);
    assert.equal(res, 'error');
    assert.match(m.cpu.error, /Triple fault .*LDT/);
  });

  // 32-bit protected mode with an IDT whose gates 6, 11, 13 lead to one handler per vector; each handler records the
  // error code and the EIP of the faulting instruction, then skips it (by the length in skip) and returns
  const FAULTS = (body) => `org 100h
        cli
        lgdt [gdtr2]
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
${body}
        mov dword [10000h + done], 1
        hlt
isr6:   mov dword [10000h + vec], 6
        mov eax, [esp]
        mov [10000h + eipv], eax
        add eax, [10000h + skip]
        mov [esp], eax
        iretd
isr11:  mov dword [10000h + vec], 11
        jmp short witherr
isr13:  mov dword [10000h + vec], 13
witherr: pop eax                 ; the error code
        mov [10000h + errv], eax
        mov eax, [esp]
        mov [10000h + eipv], eax
        add eax, [10000h + skip]
        mov [esp], eax
        mov ax, 10h              ; DS may be the bad one
        mov ds, ax
        iretd
vec     dd 0
errv    dd -1
eipv    dd 0
skip    dd 0
done    dd 0
idt:    times 6 dq 0
        dw (10000h + isr6) & 0FFFFh, 08h, 8E00h, (10000h + isr6) >> 16
        times 4 dq 0
        dw (10000h + isr11) & 0FFFFh, 08h, 8E00h, (10000h + isr11) >> 16
        dq 0
        dw (10000h + isr13) & 0FFFFh, 08h, 8E00h, (10000h + isr13) >> 16
idt_end:
idtr:   dw idt_end - idt - 1
        dd 10000h + idt
gdt2:   dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh       ; 08h: code, 4 GB, 32-bit
        dw 0FFFFh, 0, 9200h, 0CFh       ; 10h: data, 4 GB
        dw 0FFFh, 0, 9200h, 0           ; 18h: data, base 0, limit 0FFFh (4 KB)
        dw 0FFFFh, 0, 1200h, 0CFh       ; 20h: data, not present
        dw 0FFFFh, 0, 9000h, 0CFh       ; 28h: data, read-only
gdt2_end:
gdtr2:  dw gdt2_end - gdt2 - 1
        dd 10000h + gdt2`;
  const faults = (body) => {
    const { m, r, res } = run(FAULTS(body), { budget: 100000 });
    const v = (n) => dword(m, at(m, r, n));
    return { m, res, vec: v('vec'), err: v('errv'), eip: v('eipv'), done: v('done'), r };
  };

  it('faults go through the IDT with their error code and the faulting instruction\'s address: #GP for an LDT selector', () => {
    const f = faults(`        mov dword [10000h + skip], 2
here:   mov ds, word [10000h + sel]   ; (7 bytes: skip set below)
        jmp short over
sel     dw 0Ch
over:`.replace('mov dword [10000h + skip], 2', 'mov dword [10000h + skip], here_end - here').replace('jmp short over', 'here_end: jmp short over'));
    assert.equal(f.res, 'halt', f.m.cpu.error);
    assert.equal(f.vec, 13);
    assert.equal(f.err, 0x0c, 'error code: the selector');
    assert.equal(f.eip, 0x10000 + f.r.symbols.get('here').v, 'EIP: the faulting instruction, not the next one');
    assert.equal(f.done, 1, 'and it went on after the handler');
  });

  it('#GP(0) beyond a segment\'s limit and for a write to a read-only segment; #NP(selector) for a segment not present', () => {
    let f = faults(`        mov ax, 18h
        mov es, ax
        mov dword [10000h + skip], here_end - here
here:   mov byte [es:1000h], 1       ; limit 0FFFh
here_end:`);
    assert.equal(f.vec, 13); assert.equal(f.err, 0); assert.equal(f.done, 1);
    f = faults(`        mov ax, 28h
        mov es, ax
        mov al, [es:0]               ; reading is fine
        mov dword [10000h + skip], here_end - here
here:   mov [es:0], al
here_end:`);
    assert.equal(f.vec, 13); assert.equal(f.err, 0);
    f = faults(`        mov dword [10000h + skip], here_end - here
        mov ax, 20h
here:   mov es, ax
here_end:`);
    assert.equal(f.vec, 11); assert.equal(f.err, 0x20);
  });

  it('#UD for an invalid opcode in protected mode; in real mode a hooked INT 6 gets it (CPU detection)', () => {
    const f = faults(`        mov dword [10000h + skip], 2
here:   db 0Fh, 0FFh                 ; ud0-like: invalid`);
    assert.equal(f.vec, 6); assert.equal(f.err >>> 0, 0xffffffff, 'no error code');
    assert.equal(f.done, 1);
    const { m, r, res } = run(`org 100h
        xor ax, ax
        mov es, ax
        mov word [es:6 * 4], handler
        mov [es:6 * 4 + 2], cs
        db 0Fh, 0FFh                  ; invalid
        mov byte [after], 1
        ret
handler: mov byte [hit], 1
        mov bp, sp
        add word [bp], 2              ; skip it
        iret
hit     db 0
after   db 0`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(m.mem[at(m, r, 'hit')], 1);
    assert.equal(m.mem[at(m, r, 'after')], 1);
  });

  it('real mode without a handler for INT 6: stops with the message at the instruction', () => {
    const { m, res } = run('org 100h\n  nop\n  db 0Fh, 0FFh\n');
    assert.equal(res, 'error');
    assert.match(m.cpu.error, /Invalid or unsupported opcode 0F FF at 1000:0101/);
  });
});

describe('protected mode: privilege levels (round 7)', () => {
  // ring 0 sets up a TSS (with an I/O bitmap: port 80h allowed, 60h not) and an LDT, then IRETs to ring 3; ring 3 uses
  // the LDT, calls ring 0 through a call gate (one parameter), INT 40h (a DPL 3 gate), and causes #GP: cli, in al, 60h,
  // loading a ring 0 data segment; the #GP handler (ring 0) records error code and the faulting CS, skips it
  const SRC = `org 100h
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
        mov es, ax
        mov ss, ax
        mov esp, 90000h
        mov ax, 28h
        ltr ax
        mov ax, 38h
        lldt ax
        str word [10000h + trv]
        push dword 23h           ; ring 3: SS, ESP, EFLAGS (IOPL 0), CS, EIP
        push dword 80000h
        push dword 2
        push dword 1Bh
        push dword 10000h + ring3
        iretd
ring3:  mov ax, 23h
        mov ds, ax
        mov [10000h + cs3], cs
        mov ax, 0Fh              ; LDT entry 1, RPL 3
        mov es, ax
        mov dword [es:10000h + ldtval], 55AA55AAh
        push dword 1234h         ; the gate's parameter
        call 33h:0               ; the call gate (RPL 3)
        mov [10000h + backcs], cs
        int 40h
        mov dword [10000h + skip], 1
        cli                      ; #GP(0): CPL 3 > IOPL 0
        mov al, 1
        out 80h, al              ; allowed by the I/O bitmap
        mov dword [10000h + skip], 2
        in al, 60h               ; #GP(0): not allowed
        mov dword [10000h + skip], 2
        mov bx, 10h
        mov dword [10000h + gp3sel], 0
        mov dword [10000h + skip], 2
        mov ds, bx               ; #GP(10h): DPL 0 data from ring 3
        lar eax, [10000h + sel3data]
        mov [10000h + larv], eax
        mov ax, 10h
        verw ax                  ; not writable from ring 3: ZF = 0
        setz [10000h + verwv]
        mov ax, 10h
        mov bx, 23h
        arpl ax, bx              ; RPL 0 -> 3
        mov [10000h + arplv], ax
        int 41h                  ; ring 0 halts
gate0:  mov [10000h + gatecs], cs
        mov [10000h + gatess], ss
        mov eax, [esp + 8]       ; EIP, CS, the parameter, old ESP, old SS
        mov [10000h + param], eax
        mov eax, [esp + 16]
        mov [10000h + oldss], eax
        retf 4
isr40:  mov [10000h + isrss], ss
        mov eax, [esp + 4]
        mov [10000h + isrcs], eax
        iretd
isr41:  mov dword [10000h + done], 1
        hlt
gp:     inc dword [10000h + gps]
        pop eax                  ; the error code
        mov [10000h + gperr], eax
        cmp eax, 10h
        jne .n
        mov [10000h + gp3sel], eax
.n:     mov eax, [esp + 4]
        mov [10000h + gpcs], eax
        mov eax, [10000h + skip]
        add [esp], eax
        iretd
trv     dw 0
cs3     dw 0
backcs  dw 0
gatecs  dw 0
gatess  dw 0
param   dd 0
oldss   dd 0
isrss   dw 0
isrcs   dd 0
gps     dd 0
gperr   dd 0
gpcs    dd 0
gp3sel  dd 0
skip    dd 0
larv    dd 0
verwv   db 9
arplv   dw 0
done    dd 0
ldtval  dd 0
sel3data dw 23h
align 8
gdt:    dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh            ; 08h: ring 0 code, 32-bit
        dw 0FFFFh, 0, 9200h, 0CFh            ; 10h: ring 0 data
        dw 0FFFFh, 0, 0FA00h, 0CFh           ; 18h: ring 3 code
        dw 0FFFFh, 0, 0F200h, 0CFh           ; 20h: ring 3 data
        dw tss_end - tss - 1, (10000h + tss) & 0FFFFh, 8901h, 0    ; 28h: 386 TSS (base 1xxxxh)
        dw (10000h + gate0) & 0FFFFh, 08h, 0EC01h, (10000h + gate0) >> 16 ; 30h: call gate, DPL 3, 1 parameter
        dw ldt_end - ldt - 1, (10000h + ldt) & 0FFFFh, 8201h, 0    ; 38h: LDT
gdt_end:
gdtr:   dw gdt_end - gdt - 1
        dd 10000h + gdt
ldt:    dq 0
        dw 0FFFFh, 0, 0F200h, 0CFh           ; LDT 08h: ring 3 data
ldt_end:
tss:    dd 0, 70000h, 10h                    ; ESP0, SS0
        times 22 dd 0
        dw 0, iomap - tss
iomap:  times 0Ch db 0                       ; ports 00h-5Fh allowed
        db 1                                 ; 60h denied (61h-67h allowed)
        times 3 db 0
        db 0                                 ; 80h allowed
        times 1Fh db 0FFh
        db 0FFh
tss_end:
idt:    times 13 dq 0
        dw (10000h + gp) & 0FFFFh, 08h, 8E00h, (10000h + gp) >> 16
        times 40h - 14 dq 0
        dw (10000h + isr40) & 0FFFFh, 08h, 0EE00h, (10000h + isr40) >> 16   ; DPL 3
        dw (10000h + isr41) & 0FFFFh, 08h, 0EE00h, (10000h + isr41) >> 16
idt_end:
idtr:   dw idt_end - idt - 1
        dd 10000h + idt`;

  it('IRET to ring 3; a call gate with a parameter and RETF back; INT through a DPL 3 gate gets the TSS stack; #GP for cli, I/O and a ring 0 data segment; lar, verw, arpl', () => {
    const { m, r, res } = run(SRC, { budget: 200000 });
    const v = (n) => dword(m, at(m, r, n)), w = (n) => v(n) & 0xffff;
    assert.equal(res, 'halt', m.cpu.error);
    assert.equal(v('done'), 1);
    assert.equal(w('trv'), 0x28, 'str');
    assert.equal(w('cs3'), 0x1b, 'ring 3: CS RPL 3');
    assert.equal(dword(m, 0x10000 + r.symbols.get('ldtval').v), 0x55aa55aa, 'the LDT segment');
    assert.equal(w('gatecs'), 0x08, 'the gate went to ring 0');
    assert.equal(w('gatess'), 0x10, 'with SS0 from the TSS');
    assert.equal(v('param'), 0x1234, 'the parameter was copied');
    assert.equal(v('oldss'), 0x23, "the caller's SS on the inner stack");
    assert.equal(w('backcs'), 0x1b, 'RETF back to ring 3');
    assert.equal(w('isrss'), 0x10, 'INT 40h: the TSS stack');
    assert.equal(v('isrcs'), 0x1b);
    assert.equal(v('gps'), 3, 'cli, in, mov ds: three #GP');
    assert.equal(v('gp3sel'), 0x10, '#GP(10h) for the ring 0 data segment');
    assert.equal(v('gpcs'), 0x1b, 'raised in ring 3');
    assert.equal(v('larv'), 0x00c0f300, 'lar: the access rights of 23h (accessed: DS used it; bits 16-19 cleared like QEMU, Intel: undefined)');
    assert.equal(m.mem[at(m, r, 'verwv')] & 0xff, 0, 'verw 10h from ring 3: not writable');
    assert.equal(w('arplv'), 0x13);
  });
});

describe('protected mode: task switches (round 7)', () => {
  // a 386 TSS: back link, ESP0/SS0 .. CR3, EIP, EFLAGS, the general registers, the segments, LDT, I/O map base
  const tss = (name, eip, esp) => `${name}: dd 0, 0, 0, 0, 0, 0, 0, 0, ${eip}, 2, 0, 0, 0, 0, ${esp}, 0, 0, 0, 10h, 08h, 10h, 10h, 10h, 10h, 0, 0`;
  const SRC = `org 100h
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
        mov es, ax
        mov fs, ax                ; (the real-mode values would go into the TSS and fail to load back)
        mov gs, ax
        mov ss, ax
        mov esp, 90000h
        mov ax, 18h
        ltr ax
        jmp 20h:0                 ; a task switch to task B (JMP: not nested)
        mov dword [10000h + back1], 1
        call 38h:0                ; through a task gate to task B again (CALL: nested)
        mov dword [10000h + back2], 1
        int 50h                   ; an interrupt task
        mov dword [10000h + skip], here_end - here
        mov ax, 0Ch
here:   mov ds, ax                ; #GP(000Ch): handled by a task
here_end:
        mov eax, cr0
        mov [10000h + cr0v], eax  ; TS set by the switches
        mov dword [10000h + skip], 2
        fld1                      ; #NM (CR0.TS): its handler does clts
        fld1
        mov dword [10000h + done], 1
        hlt
taskB:  str word [10000h + trB]
        pushfd
        pop dword [10000h + flB1]
        jmp 18h:0                 ; back to the first task
        pushfd                    ; (the CALL came in here)
        pop dword [10000h + flB2]
        mov ax, [10000h + tss1]   ; the back link
        mov [10000h + linkB], ax
        iretd                     ; NT: back to the caller
isr50:  inc dword [10000h + hits50]
        iretd
        jmp isr50
gptask: pop eax                   ; the error code, on this task's stack
        mov [10000h + gperr], eax
        mov eax, [10000h + skip]
        add [10000h + tss0 + 20h], eax   ; the faulting task continues after the instruction
        iretd
isr7:   clts
        inc dword [10000h + nmhits]
        iretd
back1   dd 0
back2   dd 0
trB     dw 0
flB1    dd 0
flB2    dd 0
linkB   dw 0
hits50  dd 0
gperr   dd -1
skip    dd 0
cr0v    dd 0
nmhits  dd 0
done    dd 0
align 4
${tss('tss0', 0, 0)}
${tss('tss1', '10000h + taskB', '80000h')}
${tss('tss2', '10000h + isr50', '7F000h')}
${tss('tss3', '10000h + gptask', '7E000h')}
align 8
gdt:    dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh                          ; 08h: code
        dw 0FFFFh, 0, 9200h, 0CFh                          ; 10h: data
        dw 67h, (10000h + tss0) & 0FFFFh, 8901h, 0         ; 18h: TSS 0
        dw 67h, (10000h + tss1) & 0FFFFh, 8901h, 0         ; 20h: TSS 1 (task B)
        dw 67h, (10000h + tss2) & 0FFFFh, 8901h, 0         ; 28h: TSS 2 (INT 50h)
        dw 67h, (10000h + tss3) & 0FFFFh, 8901h, 0         ; 30h: TSS 3 (#GP)
        dw 0, 20h, 8500h, 0                                ; 38h: task gate to TSS 1
gdt_end:
gdtr:   dw gdt_end - gdt - 1
        dd 10000h + gdt
idt:    times 7 dq 0
        dw (10000h + isr7) & 0FFFFh, 08h, 8E00h, (10000h + isr7) >> 16
        times 5 dq 0
        dw 0, 30h, 8500h, 0                                ; 13: a task gate
        times 50h - 14 dq 0
        dw 0, 28h, 8500h, 0                                ; 50h: a task gate
idt_end:
idtr:   dw idt_end - idt - 1
        dd 10000h + idt`;

  it('JMP to a task and back, CALL through a task gate (nested: NT, back link) and IRET back, an interrupt task, #GP in a task of its own, #NM after the switch', () => {
    const { m, r, res } = run(SRC, { budget: 200000 });
    const v = (n) => dword(m, at(m, r, n)), w = (n) => v(n) & 0xffff;
    assert.equal(res, 'halt', m.cpu.error);
    assert.equal(v('done'), 1);
    assert.equal(w('trB'), 0x20, 'task B runs with TR = 20h');
    assert.equal(v('back1'), 1, 'JMP back went on after the first task\'s jmp');
    assert.equal(v('flB1') & 0x4000, 0, 'JMP: not nested (NT = 0)');
    assert.equal(v('flB2') & 0x4000, 0x4000, 'CALL: nested (NT = 1)');
    assert.equal(w('linkB'), 0x18, 'the back link is the caller\'s TSS');
    assert.equal(v('back2'), 1, 'IRET went back to the caller');
    assert.equal(v('hits50'), 1, 'the interrupt task ran');
    assert.equal(v('gperr'), 0x0c, '#GP\'s error code on the handler task\'s stack');
    assert.equal(v('cr0v') & 8, 8, 'CR0.TS after a task switch');
    assert.equal(v('nmhits'), 1, '#NM once, then clts');
  });
});

describe('protected mode: paging (round 7)', () => {
  const SRC = `org 100h
        cli
        in al, 92h               ; A20 on
        or al, 2
        out 92h, al
        lgdt [gdtr]
        lidt [idtr]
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
        ; page directory at 40000h: 0-4 MB identity (page table 41000h), 8-12 MB: page table 42000h
        mov edi, 40000h
        xor eax, eax
        mov ecx, 3 * 1024
        rep stosd
        mov dword [40000h], 41000h | 7
        mov dword [40008h], 42000h | 7
        mov edi, 41000h
        mov eax, 7
        mov ecx, 1024
.id:    stosd
        add eax, 1000h
        loop .id
        mov dword [42000h], 50000h | 7          ; 800000h -> 50000h
        mov dword [42004h], 51000h | 5          ; 801000h -> 51000h, read-only
                                                 ; 802000h: not present
        mov dword [42000h + 256 * 4], 60000h | 7 ; 900000h -> 60000h
        mov dword [42004h + 256 * 4], 58000h | 7 ; 901000h -> 58000h (not after it)
        mov eax, 40000h
        mov cr3, eax
        mov eax, cr0
        or eax, 80000000h        ; paging on
        mov cr0, eax
        mov dword [800000h], 12345678h
        mov dword [10000h + skip], here1_end - here1
here1:  mov eax, [802000h]       ; #PF: not present
here1_end:
        mov eax, cr0
        or eax, 10000h           ; WP: supervisor writes honour read-only pages
        mov cr0, eax
        mov dword [10000h + skip], here2_end - here2
here2:  mov dword [801000h], 1   ; #PF: read-only
here2_end:
        mov eax, [42000h]
        mov [10000h + pte0], eax ; accessed + dirty
        mov dword [42000h], 52000h | 7
        invlpg [800000h]
        mov eax, [800000h]       ; now from 52000h
        mov [10000h + remap], eax
        ; an instruction across two pages that don't follow each other physically
        mov word [60FFEh], 78B8h ; mov eax, 12345678h: B8 78 | 56 34 12, then ret
        mov dword [58000h], 0C3123456h
        mov byte [61000h], 0AAh  ; (the bytes after page 60000h: borrowed for a moment, put back)
        xor eax, eax
        mov ebx, 900FFEh
        call ebx
        mov [10000h + cross], eax
        mov al, [61000h]
        mov [10000h + kept], al
        mov dword [10000h + done], 1
        hlt
pf:     pop eax
        mov [10000h + pferr], eax
        mov eax, cr2
        mov [10000h + pfcr2], eax
        inc dword [10000h + pfs]
        mov eax, [10000h + skip]
        add [esp], eax
        iretd
skip    dd 0
pferr   dd -1
pfcr2   dd 0
pfs     dd 0
pte0    dd 0
remap   dd 0
cross   dd 0
kept    db 0
done    dd 0
align 8
gdt:    dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh
        dw 0FFFFh, 0, 9200h, 0CFh
gdt_end:
gdtr:   dw gdt_end - gdt - 1
        dd 10000h + gdt
idt:    times 14 dq 0
        dw (10000h + pf) & 0FFFFh, 08h, 8E00h, (10000h + pf) >> 16
idt_end:
idtr:   dw idt_end - idt - 1
        dd 10000h + idt`;

  it('translates through the page tables; #PF with CR2 and its error code; WP; accessed/dirty bits; invlpg; an instruction across two pages', () => {
    const { m, r, res } = run(SRC, { budget: 300000 });
    const v = (n) => dword(m, at(m, r, n));
    assert.equal(res, 'halt', m.cpu.error);
    assert.equal(v('done'), 1);
    assert.equal(dword(m, 0x50000), 0x12345678, '800000h is physical 50000h');
    assert.equal(v('pfs'), 2, 'two page faults');
    assert.equal(v('pferr'), 3, 'the last: a write to a present page (P + W)');
    assert.equal(v('pfcr2'), 0x801000, 'CR2: the address');
    assert.equal(v('pte0') & 0x60, 0x60, 'accessed and dirty');
    assert.equal(v('remap'), dword(m, 0x52000), 'after invlpg: the new page');
    assert.equal(v('cross'), 0x12345678, 'the instruction across the pages');
    assert.equal(m.mem[at(m, r, 'kept')], 0xaa, 'the borrowed bytes are back');
  });
});

// "32-bit real mode" (round 7): a 386 changes only the selector and the base of a segment register loaded in real
// mode, so CS stays 32-bit when a program leaves protected mode from 32-bit code (FASMLITE.EXE relies on it), and the
// real-mode interrupt table is where IDTR points (lidt moves it).
describe('32-bit real mode', () => {
  it('keeps CS 32-bit through a far jump in real mode, until a 16-bit code segment is loaded again', () => {
    const { m, r, res } = run(`org 100h
        cli
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        jmp dword 08h:10000h + pm32
bits 32
pm32:   mov eax, cr0
        and al, 0FEh
        mov cr0, eax             ; real mode, still in 32-bit code
        jmp dword 1000h:rm32     ; real mode: CS = 1000h, its 32-bit attribute stays
rm32:   mov ebx, 0FFFFh
        inc ebx                  ; 32-bit code: 10000h (16-bit code would wrap bx to 0)
        mov [result], ebx
        mov eax, cr0             ; back to 16-bit code through a 16-bit code segment
        or al, 1
        mov cr0, eax
        jmp dword 18h:pm16
bits 16
pm16:   mov eax, cr0
        and al, 0FEh
        mov cr0, eax
        jmp 1000h:rm16
rm16:   mov bx, 0FFFFh
        inc bx                   ; 16-bit again: 0
        mov [result16], bx
        ret
result   dd 0
result16 dw 1
${GDT}`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(dword(m, at(m, r, 'result')), 0x10000, '32-bit code in real mode');
    assert.equal(m.mem[at(m, r, 'result16')] | (m.mem[at(m, r, 'result16') + 1] << 8), 0, '16-bit code again');
  });

  it('takes real-mode interrupts from where lidt put the table', () => {
    const { m, r, res } = run(`org 100h
        cli
        mov ax, cs
        movzx eax, ax
        shl eax, 4
        add eax, table
        mov dword [idtr + 2], eax
        mov word [table + 60h * 4], handler
        mov [table + 60h * 4 + 2], cs
        lidt [idtr]
        int 60h
        lidt [idtr0]
        int 60h                  ; the table at 0 again: the BIOS's default handler
        sti
        ret
handler: inc byte [hit]
        iret
hit     db 0
idtr    dw 3FFh
        dd 0
idtr0   dw 3FFh
        dd 0
align 4
table:  times 1024 db 0`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(m.mem[at(m, r, 'hit')], 1);
  });
});

describe('bit tests on memory above 64 KB', () => {
  it('bt/bts/btr/btc with a register bit offset address 32-bit memory without wrapping at 64 KB', () => {
    const { m, res } = run(`org 100h
        cli
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        jmp dword 08h:10000h + pm32
bits 32
pm32:   mov ax, 10h
        mov ds, ax
        mov ebx, 123450h
        mov dword [ebx], 0
        mov dword [ebx + 4], 0
        mov eax, 37              ; dword 1, bit 5
        bts [ebx], eax
        mov eax, 2
        bts dword [ebx], eax
        bt dword [ebx], eax      ; CF = 1
        setc byte [ebx + 8]
        jmp $
${GDT}`, { budget: 20000 });
    assert.notEqual(res, 'error', m.cpu.error);
    const d = (a) => (m.physMem[a] | (m.physMem[a + 1] << 8) | (m.physMem[a + 2] << 16) | (m.physMem[a + 3] << 24)) >>> 0;
    assert.equal(d(0x123450), 4, 'bit 2 of the first dword');
    assert.equal(d(0x123454), 32, 'bit 37: bit 5 of the next dword');
    assert.equal(m.physMem[0x123458], 1);
  });
});
