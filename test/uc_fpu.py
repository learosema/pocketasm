# Runs FPU test programs (JSON on stdin: [{code: [bytes], out: [offset, length]}]) in Unicorn (16-bit real mode, the
# program at 1000:0100 like a .COM) and prints the bytes of each program's result area (hex) as JSON.
import sys, json
from unicorn import *
from unicorn.x86_const import *

cases = json.load(sys.stdin)
res = []
for c in cases:
    uc = Uc(UC_ARCH_X86, UC_MODE_16)
    uc.mem_map(0, 0x100000)
    code = bytes(c['code'])
    uc.mem_write(0x10100, code)
    for r in (UC_X86_REG_CS, UC_X86_REG_DS, UC_X86_REG_ES, UC_X86_REG_SS):
        uc.reg_write(r, 0x1000)
    uc.reg_write(UC_X86_REG_ESP, 0xfffe)
    try:
        uc.emu_start(0x10100, 0x10100 + c['end'], count=100000)
        off, n = c['out']
        res.append(bytes(uc.mem_read(0x10000 + off, n)).hex())
    except UcError as e:
        res.append('fault: ' + str(e))
json.dump(res, sys.stdout)
