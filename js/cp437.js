// cp437.js - DOS code page 437 <-> Unicode tables

// Glyphs for 0x00..0x1F (control codes drawn as symbols by the VGA text mode)
const LOW = ' ☺☻♥♦♣♠•◘○◙♂♀♪♫☼►◄↕‼¶§▬↨↑↓→←∟↔▲▼';
// 0x20..0x7E are plain ASCII, 0x7F is a house
const HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** CP437 byte -> Unicode character used for display. */
export const CP437 = [];
for (let i = 0; i < 256; i++) {
  if (i < 32) CP437.push([...LOW][i]);
  else if (i < 127) CP437.push(String.fromCharCode(i));
  else if (i === 127) CP437.push('⌂');
  else CP437.push([...HIGH][i - 128]);
}

/** Unicode character -> CP437 byte (used for string literals in source code). */
export const UNI_TO_CP437 = new Map();
for (let i = 255; i >= 0; i--) {
  // iterate downwards so that plain ASCII wins over the glyph aliases of control codes
  UNI_TO_CP437.set(CP437[i], i);
}
for (let i = 32; i < 127; i++) UNI_TO_CP437.set(String.fromCharCode(i), i);
