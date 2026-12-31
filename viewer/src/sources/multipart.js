// The parts of a multipart answer (PS3.18: single frames of an image).

const latin = new TextDecoder("latin1"); // one character for each byte

/** bytes, and the answer's Content-Type -> [{type: the part's Content-Type, bytes}]. Throws for one that can't be read or was cut short. */
export function partsOf(bytes, type) {
  const [, quoted, plain] = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type) || [];
  if (!quoted && !plain) throw new Error("the server's answer can't be read");
  const boundary = `--${quoted || plain}`;
  const text = latin.decode(bytes);
  const parts = [];
  let at = text.indexOf(boundary);
  if (at < 0) throw new Error("the server's answer can't be read");
  for (;;) {
    at += boundary.length;
    if (text.startsWith("--", at)) return parts;
    const from = text.indexOf("\r\n\r\n", at) + 4;
    if (from < 4) throw new Error("the server's answer was cut short");
    const head = text.slice(at, from);
    const [, length] = /\r\ncontent-length:\s*(\d+)/i.exec(head) || [];
    // Its length, where it is said and holds, else up to the next boundary.
    const said = from + Number(length);
    const to = length && text.startsWith(`\r\n${boundary}`, said) ? said : text.indexOf(`\r\n${boundary}`, from);
    if (to < 0) throw new Error("the server's answer was cut short");
    const [, own] = /\r\ncontent-type:\s*([^\r]+)/i.exec(head) || [];
    parts.push({ type: own || "", bytes: bytes.slice(from, to) });
    at = to + 2;
  }
}
