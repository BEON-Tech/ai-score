import { isAbsolute, resolve } from "node:path";

// Recognize only literal edit destinations. Never interpret scripts, expand
// shell variables or infer writes from a command printed in a quoted string.
export function shellEdits(
  command: string,
  cwd: string | null,
): { paths: string[]; opaqueTail: boolean } {
  const paths: string[] = [];
  let dir = cwd;
  for (const line of command.trim().split(/&&|\r?\n/)) {
    const text = line.trim();
    const cd = /^cd\s+(?:--\s+)?([^\s;&|]+)$/.exec(text);
    const edit =
      /^(?:(?:cat|echo|printf)\b(?:[^<>;&|"'$`]|'[^']*'|"[^"$`]*")* >{1,2}\s*|(?:sed|perl)\s+-[a-z]*i[a-z]*\s+(?:''\s+)?(?:'[^']*'|"[^"]*")\s+)([^\s;&|<>]+)$/.exec(
        text,
      );
    // Additional commands may follow a literal heredoc. Only retain
    // leading writes, never inspect the body of an opaque script.
    if (!cd && !edit) return { paths, opaqueTail: paths.length > 0 };
    const literal = (cd ?? edit)![1].replace(/^(['"])(.*)\1$/, "$2");
    if (!/^[a-zA-Z0-9_./@+-]+$/.test(literal) || literal.startsWith("-"))
      return { paths, opaqueTail: paths.length > 0 };
    const target = dir && isAbsolute(dir) ? resolve(dir, literal) : literal;
    if (cd) dir = target;
    else if (target !== "/dev/null" && /\.[a-z0-9]+$/i.test(target)) paths.push(target);
  }
  return { paths, opaqueTail: false };
}
