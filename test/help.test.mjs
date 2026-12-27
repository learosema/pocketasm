// In-app help: the Markdown renderer and the F1 topic lookup.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, helpTopic, slug } from '../js/help.js';
import { MNEMONICS } from '../js/asm.js';

describe('help', () => {
  it('renders headings with ids, code, lists, tables with row keys and links', () => {
    const html = renderMarkdown('# INT 21h: DOS\n\nText with `code` and **bold** and [a link](machine.md#io-ports).\n\n- one\n- two\n\n| AH | Function |\n|----|----|\n| 09h | write a string |\n\n```nasm\nmov ax, 1 ; <x>\n```\n');
    assert.match(html, /<h1 id="int-21h-dos">INT 21h: DOS<\/h1>/);
    assert.match(html, /<code>code<\/code>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<a href="machine.md#io-ports">a link<\/a>/);
    assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
    assert.match(html, /<tr data-section="int-21h-dos" data-keys="09h">/);
    assert.match(html, /<pre><code>mov ax, 1 ; &lt;x&gt;<\/code><\/pre>/);
  });

  it('makes GitHub-style anchors', () => {
    assert.equal(slug('INT 21h: DOS'), 'int-21h-dos');
    assert.equal(slug('I/O ports'), 'io-ports');
  });

  describe('F1 finds the topic under the cursor', () => {
    const topic = (line, before = []) => helpTopic(line, before, MNEMONICS);
    it('an INT call, with AH from the lines above', () => {
      assert.deepEqual(topic('        int 21h', ['        mov dx, msg', '        mov ah, 09h']), { page: 'bios-dos.md', section: 'int-21h', key: '09h' });
      assert.deepEqual(topic('int 21h ; exit', ['mov ax, 4C00h']), { page: 'bios-dos.md', section: 'int-21h', key: '4ch' });
      assert.deepEqual(topic('int 10h', ['mov ax, 13h']), { page: 'bios-dos.md', section: 'int-10h', key: '00h' });
    });
    it('an instruction (conditional jumps go to jcc)', () => {
      assert.deepEqual(topic('.loop:  mov al, [si]'), { page: 'instructions.md', key: 'mov' });
      assert.deepEqual(topic('        jnz .loop'), { page: 'instructions.md', key: 'jcc' });
      assert.deepEqual(topic('        rep stosb'), { page: 'instructions.md', key: 'rep' });
    });
    it('a directive, also after a label', () => {
      assert.deepEqual(topic('org 100h'), { page: 'assembler.md', section: 'directives', key: 'org' });
      assert.deepEqual(topic('msg db "hi", 0'), { page: 'assembler.md', section: 'directives', key: 'db' });
      for (const l of ['%rep 4', '%endrep', 'repeat 4', 'rept 3 i {', 'match a+b, x {']) assert.equal(topic(l).key, '%rep', l);
      for (const l of ['struc point', 'endstruc', 'istruc point', 'virtual at 0']) assert.equal(topic(l).key, 'struc', l);
      assert.equal(topic("%substr c 'abc' 2").key, '%strlen');
      assert.equal(topic('%pop').key, '%push');
      assert.deepEqual(topic('%macro setdac 4'), { page: 'assembler.md', section: 'directives', key: '%macro' });
    });
    it('a port of in/out, also through dx', () => {
      assert.deepEqual(topic('in al, 60h'), { page: 'machine.md', section: 'io-ports', key: '60h' });
      assert.deepEqual(topic('out dx, al', ['mov dx, 3DAh']), { page: 'machine.md', section: 'io-ports', key: '3dah' });
    });
    it('anything else: the contents', () => {
      assert.deepEqual(topic('; just a comment'), { page: 'index.md' });
    });
  });
});
