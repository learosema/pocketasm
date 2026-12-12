# Runs test cases (JSON on stdin) in Unicorn (16-bit mode) and prints final states as JSON.
import sys, json, hashlib
from unicorn import *
from unicorn.x86_const import *

def xorshift_bytes(n, seed=0x1234567):
    x = seed; out = bytearray(n)
    for i in range(n):
        x ^= (x << 13) & 0xFFFFFFFF; x ^= x >> 17; x ^= (x << 5) & 0xFFFFFFFF
        out[i] = x >> 24
    return bytes(out)
BASE = xorshift_bytes(0x10000)
BASE2 = BASE + BASE
def pattern(seed, n): off = (seed * 131) & 0xFFFF; return BASE2[off:off+n]

REGS = [UC_X86_REG_EAX, UC_X86_REG_ECX, UC_X86_REG_EDX, UC_X86_REG_EBX, UC_X86_REG_ESP, UC_X86_REG_EBP, UC_X86_REG_ESI, UC_X86_REG_EDI]
SEGS = [UC_X86_REG_ES, UC_X86_REG_CS, UC_X86_REG_SS, UC_X86_REG_DS, UC_X86_REG_FS, UC_X86_REG_GS]
cases = json.load(sys.stdin)
uc = Uc(UC_ARCH_X86, UC_MODE_16)
uc.mem_map(0, 0x100000)
res = []
ZERO = bytes(0x30000)
for c in cases:
    uc.mem_write(0x20000, ZERO)
    uc.mem_write(0x20000, pattern(c['seed'], 0x1000))          # DS window
    uc.mem_write(0x30000, pattern(c['seed'] + 1, 0x1000))      # ES window
    uc.mem_write(0x47000, pattern(c['seed'] + 2, 0x2000))      # SS window 0x7000..0x9000
    uc.mem_write(0x10100, bytes(c['code']) + b'\xf4' * 4)
    for r, v in zip(REGS, c['regs']): uc.reg_write(r, v)
    for r, v in zip(SEGS, c['segs']): uc.reg_write(r, v)
    uc.reg_write(UC_X86_REG_EFLAGS, c['fl'])
    uc.reg_write(UC_X86_REG_EIP, 0x100)
    fault = False
    try:
        uc.emu_start(0x10100, 0x10100 + len(c['code']), count=c.get('count', 1000000))
    except UcError as e:
        fault = True
    out = {'fault': fault}
    if not fault:
        out['regs'] = [uc.reg_read(r) for r in REGS]
        out['segs'] = [uc.reg_read(r) for r in SEGS]
        out['fl'] = uc.reg_read(UC_X86_REG_EFLAGS)
        out['ip'] = uc.reg_read(UC_X86_REG_EIP) & 0xFFFF
        out['m'] = [hashlib.md5(bytes(uc.mem_read(a, n))).hexdigest() for a, n in ((0x20000, 0x1000), (0x30000, 0x1000), (0x47000, 0x2000))]
    res.append(out)
json.dump(res, sys.stdout)
