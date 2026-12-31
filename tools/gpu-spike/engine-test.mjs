// node tools/gpu-spike/engine-test.mjs [program.com] [instructions]: the GPU loops against the CPU, in Chrome.
import { readFileSync } from 'node:fs';
import { startServer, chromiumPath } from '../../test/e2e/harness.mjs';
import { assemble } from '../../js/asm.js';
const { chromium } = await import('playwright-core');

// every pixel on its own, on the FPU: sqrt, atan2 and cos of its coordinates; with a BIOS call every 4096 pixels
const OWN = `org 100h
        mov ax, 13h
        int 10h
        mov ax, 0a000h
        mov es, ax
        fninit
frame:  xor di, di
pixel:  mov ax, di
        xor dx, dx
        mov bx, 320
        div bx
        nop
        jmp short .a
.a:     mov [x], dx
        mov [y], ax
        fild word [x]
        fmul dword [k]
        fild word [y]
        fmul dword [k]
        fpatan
        fcos
        fild word [x]
        fild word [y]
        fmulp st1, st0
        fsqrt
        faddp st1, st0
        fild word [t]
        faddp st1, st0
        fistp word [c]
        mov al, byte [c]
        stosb
        cmp di, 64000
        jb pixel
        inc word [t]
        jmp frame
k dd 0.0137
x dw 0
y dw 0
t dw 1
c dw 0`;
const file = process.argv[2];
const bytes = file ? [...readFileSync(file)] : [...assemble(OWN).bytes];
const server = await startServer();
const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--enable-unsafe-webgpu', '--enable-gpu', ...(process.env.DAWN ? [`--enable-dawn-features=${process.env.DAWN}`] : [])] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('page error:', e.message));
page.on('console', (m) => { if (m.type() === 'error' || m.text().startsWith('DBG')) console.log(m.text().slice(0, 900)); });
await page.goto(server.url.replace('index.html', 'tools/gpu-spike/test.html'));
const r = await page.evaluate(async ({ bytes, total }) => (await import('./engine-page.js')).compare(new Uint8Array(bytes), total), { bytes, total: +process.argv[3] || 20e6 });
console.log(JSON.stringify(r, null, 1));
await browser.close();
await server.close();
