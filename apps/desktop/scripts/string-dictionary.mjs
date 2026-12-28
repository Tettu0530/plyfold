// Reads a dictionary (`name={key:"text",...}`) out of a minified bundle. Bundle text is data here and is never run: the
// object may hold only strings written out in full, and anything else is an error.

const ESCAPES = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", 0: "\0", "\\": "\\", '"': '"', "'": "'" };
const SPACE = /\s*/y;
const NAME = /[A-Za-z_$][\w$]*/y;
const PLAIN = { '"': /[^"\\\r\n]+/y, "'": /[^'\\\r\n]+/y };
const CODE = /\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\})/y;

/** The dictionary assigned to `name`, as an object of strings */
export function readStringDictionary(source, name) {
  const marker = `${name}={`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Could not locate ${name} dictionary in Open Artifact bundle`);
  let at = start + marker.length;

  const fail = (wanted) => {
    throw new Error(`${name} dictionary in Open Artifact bundle: expected ${wanted} at ${JSON.stringify(source.slice(at, at + 40))}`);
  };
  const take = (pattern) => {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (match) at = pattern.lastIndex;
    return match;
  };
  const string = () => {
    const quote = source[at];
    if (quote !== '"' && quote !== "'") fail("a string");
    at++;
    let text = "";
    while (source[at] !== quote) {
      const plain = take(PLAIN[quote]);
      if (plain) {
        text += plain[0];
        continue;
      }
      if (source[at] !== "\\") fail("the end of a string");
      const code = take(CODE);
      if (code) {
        const point = parseInt(code[1] ?? code[2] ?? code[3], 16);
        if (point > 0x10ffff) fail("a character");
        text += String.fromCodePoint(point);
        continue;
      }
      const escaped = source[at + 1];
      // "\0" before a digit is another, outdated escape
      if (!Object.hasOwn(ESCAPES, escaped ?? "") || (escaped === "0" && /\d/.test(source[at + 2] ?? ""))) fail("a known escape");
      text += ESCAPES[escaped];
      at += 2;
    }
    at++;
    return text;
  };

  const entries = [];
  for (;;) {
    take(SPACE);
    if (source[at] === "}") break;
    const key = take(NAME)?.[0] ?? string();
    take(SPACE);
    if (source[at] !== ":") fail('":"');
    at++;
    take(SPACE);
    entries.push([key, string()]);
    take(SPACE);
    if (source[at] === ",") at++;
    else if (source[at] !== "}") fail('"," or "}"');
  }
  return Object.fromEntries(entries);
}
