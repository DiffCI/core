// SPDX-License-Identifier: MIT
/**
 * Jest `testRegex` as globs, so one definition of "is this a test?" covers it.
 *
 * Jest tests the regex against a file's ABSOLUTE path. The globs returned match every repository file the
 * regex can match, and sometimes a few more: a negated class, a lookaround or a repeated group is read as
 * "anything". Wider costs compute; narrower would hide a test. Whatever cannot be bounded that way
 * returns undefined, and the caller keeps the full run.
 */

/** Tokens inside an expanded sequence; every other character is literal. */
const ANY = "\u0001";
const ONE = "\u0002";
const END = "\u0003";
const START = "\u0004";
const SINGLE = [ONE, "/"];
const MAX_SEQUENCES = 512;
/** A class with more members than this is read as any one character. */
const MAX_CLASS_MEMBERS = 4;

class Unread extends Error {}

/** Every token sequence `source` can match, or a throw of `Unread`. */
function expand(source: string): string[] {
  let at = 0;
  const bounded = (values: Iterable<string>): string[] => {
    const unique = [...new Set(values)];
    if (unique.length > MAX_SEQUENCES) throw new Unread();
    return unique;
  };
  const escape = (inClass: boolean): string[] => {
    const char = source[at++];
    if (char === undefined) throw new Unread();
    if (/[dwsDWS]/.test(char)) return SINGLE;
    if (!inClass && /[bB]/.test(char)) return [""];
    // Back-references, code points and control characters.
    if (/[A-Za-z0-9]/.test(char)) throw new Unread();
    return [char];
  };
  const characterClass = (): string[] => {
    const negated = source[at] === "^";
    if (negated) at++;
    const members = new Set<string>();
    while (source[at] !== "]") {
      if (at >= source.length) throw new Unread();
      let from = [source[at++]!];
      if (from[0] === "\\") from = escape(true);
      if (source[at] === "-" && source[at + 1] !== undefined && source[at + 1] !== "]") {
        // A range is never listed; "/" lies inside some of them (`[+-9]`).
        at++;
        if (source[at++] === "\\") at++;
        from = SINGLE;
      }
      for (const member of from) members.add(member);
    }
    at++;
    if (!members.size && !negated) throw new Unread();
    return negated || members.size > MAX_CLASS_MEMBERS ? SINGLE : [...members];
  };
  const alternatives = (): string[] => {
    const all: string[] = [];
    let sequence = [""];
    for (;;) {
      const char = source[at];
      if (char === undefined || char === ")" || char === "|") {
        all.push(...sequence);
        if (char !== "|") return bounded(all);
        at++;
        sequence = [""];
        continue;
      }
      at++;
      let atom: string[];
      if (char === "(") {
        // Dropping a lookaround can only widen what is matched.
        const look = /^\?<?[=!]/.exec(source.slice(at))?.[0];
        const prefix = look ?? /^\?(?::|<[A-Za-z_$][\w$]*>)/.exec(source.slice(at))?.[0];
        if (prefix) at += prefix.length;
        else if (source[at] === "?") throw new Unread();
        const inner = alternatives();
        if (source[at++] !== ")") throw new Unread();
        atom = look ? [""] : inner;
      } else if (char === "[") atom = characterClass();
      else if (char === ".") atom = SINGLE;
      else if (char === "\\") atom = escape(false);
      else if (char === "^") atom = [START];
      else if (char === "$") atom = [END];
      else if (/[*+?]/.test(char)) throw new Unread();
      else atom = [char];
      const quantifier = /^(?:[*+?]|\{\d+(?:,\d*)?\})\??/.exec(source.slice(at))?.[0];
      if (quantifier) {
        at += quantifier.length;
        atom = quantifier.startsWith("?") ? [...atom, ""] : [ANY];
      }
      sequence = bounded(sequence.flatMap((head) => atom.map((tail) => head + tail)));
    }
  };
  const sequences = alternatives();
  if (at < source.length) throw new Unread();
  return sequences;
}

/** The sequence for a whole absolute path, "" when it can match none, or a throw of `Unread`. */
function wholePath(sequence: string): string {
  if (sequence.startsWith(START)) {
    const rest = sequence.replace(/^\u0004+/, "");
    // `^/home/ci/app/...` names the checkout's own location, which is not known here.
    if (rest.startsWith("/")) throw new Unread();
    if (rest[0] !== ANY && rest[0] !== ONE) return "";
    sequence = rest;
  }
  const end = sequence.indexOf(END);
  if (end >= 0 && /[^\u0001\u0003]/.test(sequence.slice(end))) return "";
  if (sequence.includes(START)) return "";
  const body = end >= 0 ? sequence.slice(0, end) : sequence + ANY;
  return (ANY + body).replace(/\u0001+/g, ANY);
}

function toGlob(sequence: string): string {
  // A literal that is glob syntax becomes the one-character wildcard.
  return sequence.replace(/[*?[\]{}()!|\\]/g, "?").replaceAll(ONE, "?").replaceAll(ANY, "**/*");
}

/**
 * Globs, relative to the config's directory, covering every file `regex` matches there.
 * `directory` is that directory as Jest's absolute path ends, from the repository's own folder name on
 * (`/app/packages/api/`): `packages/api/.*\.it\.ts$` in that package's config matches all its files.
 */
export function jestTestRegexGlobs(regex: string, directory: string): string[] | undefined {
  try {
    void new RegExp(regex);
    const globs = new Set<string>();
    for (const sequence of expand(regex)) {
      const path = wholePath(sequence);
      if (!path) continue;
      globs.add(toGlob(path));
      const rest = path.slice(1);
      // The part before the first wildcard may match inside, or run out of, the directory's own path.
      const literal = /^[^\u0001\u0002]*/.exec(rest)![0];
      for (let length = 1; length <= literal.length; length++) {
        if (directory.endsWith(literal.slice(0, length)) && rest.length > length) globs.add(toGlob(rest.slice(length)));
      }
      if (rest[0] === ONE && rest.length > 1) globs.add(toGlob(rest.slice(1)));
      if (literal && rest[literal.length] === ANY && directory.includes(literal)) globs.add(toGlob(rest.slice(literal.length)));
    }
    return globs.size ? [...globs] : undefined;
  } catch {
    return undefined;
  }
}
