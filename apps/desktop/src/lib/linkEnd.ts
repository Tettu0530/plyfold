// Where a bare URL in a message ends. GFM lets one run on to the next space, but Japanese and Chinese put none after
// it: "**https://example.com/a**（see" became one link, and the bold was lost. Used right after remark-gfm
import type { Processor } from "unified";

type Code = number | null;
type State = (code: Code) => State | undefined;
type Try = (construct: Construct, ok: State, nok?: State) => State;
type Effects = { attempt: Try; check: Try };
type Tokenize = (this: unknown, effects: Effects, ok: State, nok: State) => State;
interface Construct {
  name?: string;
  tokenize: Tokenize;
}
type Extension = { text?: Record<string, Construct | Construct[]> };

/** CJK punctuation (、。「」【】), full-width signs (（）！，：) and curly quotes, dashes and the ellipsis */
const isWidePunctuation = (c: number) =>
  (c >= 0x3001 && c <= 0x3003) ||
  (c >= 0x3008 && c <= 0x3011) ||
  (c >= 0x3014 && c <= 0x301f) ||
  (c >= 0xff01 && c <= 0xff0f) ||
  (c >= 0xff1a && c <= 0xff20) ||
  (c >= 0xff3b && c <= 0xff40) ||
  (c >= 0xff5b && c <= 0xff65) ||
  (c >= 0x2010 && c <= 0x2027);

/** Letters stay: a path may hold them (/wiki/日本語). Right after a "*" they are the text after the bold */
const endsUrl = (code: Code, before: Code) => code !== null && (isWidePunctuation(code) || (before === 42 && code > 0x7f));

/** The same construct, told that the text is over where the URL should end */
function ending(construct: Construct): Construct {
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      let real: Code = null;
      let done = false;
      // Whatever goes on after a part of the link gets the character that is really there
      const truthful = (part: Construct): Construct => ({
        ...part,
        tokenize(inner, yes, no) {
          return part.tokenize.call(
            this,
            within(inner),
            () => yes(real),
            () => no(real),
          );
        },
      });
      const within = (outer: Effects): Effects => ({
        ...outer,
        attempt: (part, yes, no) => outer.attempt(truthful(part), yes, no),
        check: (part, yes, no) => outer.check(truthful(part), yes, no),
      });
      const leave =
        (to: State): State =>
        () => {
          done = true;
          return to(real);
        };
      const wrap =
        (state: State): State =>
        (code) => {
          const before = real;
          real = code;
          const next = state(endsUrl(code, before) ? null : code);
          return done || !next ? next : wrap(next);
        };
      return wrap(construct.tokenize.call(this, within(effects), leave(ok), leave(nok)));
    },
  };
}

const isLink = (c: Construct) => c.name === "protocolAutolink" || c.name === "wwwAutolink";

export function remarkLinkEnd(this: Processor) {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  data.micromarkExtensions = data.micromarkExtensions?.map((extension) =>
    extension.text
      ? {
          ...extension,
          text: Object.fromEntries(
            Object.entries(extension.text).map(([code, constructs]) => [code, [constructs].flat().map((c) => (isLink(c) ? ending(c) : c))]),
          ),
        }
      : extension,
  );
}
