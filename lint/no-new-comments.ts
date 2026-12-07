import { $ } from "bun";
import type { Comment } from "yuku-parser";
import { langFromPath, parse } from "yuku-parser";

const root = `${import.meta.dir}/..`;
const sourceFiles = ["*.ts", "*.tsx"];
const toolDirective = /^\s*(?:biome-ignore|@ts-expect-error|\/ <reference)/u;
const diffHunk = /^@@ .* \+(?<start>\d+)(?:,(?<count>\d+))? @@/u;
const staged = Bun.argv.includes("--staged");
const trailingTab = /\t$/u;
const gitEscape = /\\(?<octal>[0-7]{3})|\\(?<escaped>.)|(?<plain>[^\\]+)/gsu;
const gitEscapeBytes: Record<string, number> = {
  '"': 34,
  "\\": 92,
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

const baseCommit = await baseRef();
const files = await addedLinesByFile(baseCommit);
const perFile = await Promise.all(
  files.map(async ([path, addedLines]) => {
    const source = await read(path);
    const existing = await commentsAtBase(baseCommit, path);
    return comments(path, source)
      .filter(
        (comment) =>
          !(isToolDirective(comment) || existing.has(comment.value.trim())) &&
          touches(comment, source, addedLines),
      )
      .map(
        (comment) =>
          `${path}:${lineOf(source, comment.start)} new comment: name things so the code explains itself`,
      );
  }),
);
const newComments = perFile.flat();
for (const newComment of newComments) {
  console.error(newComment);
}
process.exit(newComments.length > 0 ? 1 : 0);

async function addedLinesByFile(base: string) {
  const [diff, untracked] = await Promise.all([
    $`git -c core.quotePath=false diff ${staged ? ["--cached"] : []} --unified=0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --diff-filter=d ${base} -- ${sourceFiles}`
      .cwd(root)
      .text(),
    staged
      ? ""
      : $`git -c core.quotePath=false ls-files --others --exclude-standard -- ${sourceFiles}`
          .cwd(root)
          .text(),
  ]);
  const created = await Promise.all(
    untracked
      .split("\n")
      .filter(Boolean)
      .map(async (path): Promise<[string, Set<number>]> => {
        const lineCount = (await read(path)).split("\n").length;
        return [path, new Set(range(1, lineCount))];
      }),
  );
  return [...addedLinesInDiff(diff), ...created];
}

function addedLinesInDiff(diff: string) {
  const added = new Map<string, Set<number>>();
  let currentFile = "";
  let inHunk = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) {
      inHunk = false;
    }
    if (!inHunk && row.startsWith("+++ b/")) {
      currentFile = row.slice("+++ b/".length).replace(trailingTab, "");
      added.set(currentFile, new Set());
    }
    if (!inHunk && row.startsWith('+++ "b/')) {
      currentFile = unquoteGitPath(row.slice('+++ "'.length, -1)).slice("b/".length);
      added.set(currentFile, new Set());
    }
    const hunk = diffHunk.exec(row)?.groups;
    if (hunk) {
      inHunk = true;
      const lines = range(Number(hunk.start), Number(hunk.count ?? 1));
      for (const line of lines) {
        added.get(currentFile)?.add(line);
      }
    }
  }
  return added;
}

async function baseRef() {
  if (Bun.env.COMMENTS_BASE) {
    return Bun.env.COMMENTS_BASE;
  }
  const merging = await $`git rev-parse -q --verify MERGE_HEAD`.cwd(root).nothrow().quiet();
  const heads = merging.exitCode === 0 ? ["HEAD", "MERGE_HEAD"] : ["HEAD"];
  const mergeBases = await Promise.all(
    ["origin/main", "main"].map((branch) =>
      $`git merge-base ${branch} ${heads}`.cwd(root).nothrow().quiet(),
    ),
  );
  const found = mergeBases.find(({ exitCode }) => exitCode === 0);
  return found ? found.text().trim() : "HEAD";
}

async function commentsAtBase(base: string, path: string) {
  const shown = await $`git show ${`${base}:${path}`}`.cwd(root).nothrow().quiet();
  const source = shown.exitCode === 0 ? shown.text() : "";
  return new Set(comments(path, source).map(({ value }) => value.trim()));
}

function comments(path: string, source: string) {
  return parse(source, { lang: langFromPath(path) }).comments;
}

function isToolDirective(comment: Comment) {
  return toolDirective.test(comment.value);
}

function touches(comment: Comment, source: string, lines: Set<number>) {
  const first = lineOf(source, comment.start);
  const last = lineOf(source, comment.end);
  return [...lines].some((line) => line >= first && line <= last);
}

function lineOf(source: string, offset: number) {
  return source.slice(0, offset).split("\n").length;
}

function unquoteGitPath(quoted: string) {
  const bytes: number[] = [];
  for (const { groups } of quoted.matchAll(gitEscape)) {
    const { escaped, octal, plain } = groups ?? {};
    if (octal) {
      bytes.push(Number.parseInt(octal, 8));
    } else if (escaped) {
      bytes.push(gitEscapeBytes[escaped] ?? escaped.charCodeAt(0));
    } else if (plain) {
      bytes.push(...new TextEncoder().encode(plain));
    }
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

function range(start: number, count: number) {
  return Array.from({ length: count }, (_, index) => start + index);
}

function read(path: string) {
  return staged ? $`git show ${`:${path}`}`.cwd(root).text() : Bun.file(`${root}/${path}`).text();
}
