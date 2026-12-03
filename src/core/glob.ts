/**
 * パスの除外指定に使う最小限の glob。
 * "**\/" は0個以上のディレクトリ、"**" は何でも、"*" と "?" は / をまたがない。"{a,b}" はどちらか（, を含むときだけ。入れ子は不可）。
 * .gitignore と同じく、ディレクトリに一致すればその中身もすべて一致する（"legacy" や "generated/" と書ける）
 */

function escapeRegExp(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** glob[at] から始まる1つの記号を正規表現にし、[正規表現, 読み進めた文字数] を返す */
function token(glob: string, at: number): [string, number] {
  const char = glob[at];
  if (char === "*") {
    if (glob[at + 1] !== "*") return ["[^/]*", 1];
    return glob[at + 2] === "/" ? ["(?:.*/)?", 3] : [".*", 2];
  }
  if (char === "?") return ["[^/]", 1];
  // { } は , を含むときだけ選択肢として読む（{name} のような文字どおりの { } はそのまま。bash と同じ）
  const end = char === "{" ? glob.indexOf("}", at) : -1;
  const inner = end > at ? glob.slice(at + 1, end) : "";
  if (inner.includes(",")) return [`(?:${inner.split(",").map(globBody).join("|")})`, end - at + 1];
  return [escapeRegExp(char), 1];
}

/** glob を、前後の ^ $ を付けない正規表現の本体にする */
function globBody(glob: string): string {
  let re = "";
  let at = 0;
  while (at < glob.length) {
    const [part, used] = token(glob, at);
    re += part;
    at += used;
  }
  return re;
}

/** 末尾の / はディレクトリを表す（中身はディレクトリへの一致で拾うので、/ は外して比べる） */
export function globToRegExp(glob: string): RegExp {
  const trimmed = glob.length > 1 && glob.endsWith("/") ? glob.slice(0, -1) : glob;
  return new RegExp(`^${globBody(trimmed)}$`);
}

const cache = new Map<string, RegExp>();

/** relPath か、その親ディレクトリのどれかが glob に一致するか */
export function matchesGlob(relPath: string, glob: string): boolean {
  let re = cache.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    cache.set(glob, re);
  }
  if (re.test(relPath)) return true;
  for (let i = relPath.indexOf("/"); i > 0; i = relPath.indexOf("/", i + 1)) {
    if (re.test(relPath.slice(0, i))) return true;
  }
  return false;
}

export function matchesAny(relPath: string, globs: readonly string[]): boolean {
  return globs.some((g) => matchesGlob(relPath, g));
}
