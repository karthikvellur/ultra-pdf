/**
 * Count digital signatures in a PDF without parsing it: every signed field
 * has a signature dictionary with a /ByteRange, and those dictionaries are
 * stored uncompressed (their byte offsets have to be readable), so a raw
 * scan finds them. Unsigned, empty signature fields have no /ByteRange and
 * aren't counted.
 */
export function countSignatures(bytes: Uint8Array): number {
  // latin1 maps every byte to one char, so binary content can't throw.
  const text = new TextDecoder('latin1').decode(bytes);
  return text.match(/\/ByteRange\s*\[/g)?.length ?? 0;
}
