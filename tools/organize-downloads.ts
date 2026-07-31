#!/usr/bin/env bun
import { Command } from "commander";
import { homedir } from "node:os";
import {
  copyFile,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

/** 系统默认的 Downloads 路径（Windows / macOS / 其它 POSIX） */
export function defaultDownloadsPath(): string {
  return join(homedir(), "Downloads");
}

/** 从 Date 得到 `YYYY/MM` 分段 */
export function yearMonthPath(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return join(String(year), month);
}

/** 是否属于「本月」（本地时区，按年+月比较） */
export function isCurrentMonth(date: Date, now: Date = new Date()): boolean {
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth()
  );
}

const SKIP_NAMES: Record<string, true> = {
  ".ds_store": true,
  "desktop.ini": true,
  "thumbs.db": true,
  ".localized": true,
};

export function shouldSkipName(name: string): boolean {
  return SKIP_NAMES[name.toLowerCase()] === true;
}

export interface PlanItem {
  source: string;
  destination: string;
  mtime: Date;
  yearMonth: string;
}

export interface OrganizeOptions {
  source: string;
  destination: string;
  dryRun?: boolean;
  /** 是否处理顶层目录（默认只处理文件） */
  includeDirs?: boolean;
  now?: Date;
}

export interface OrganizeResult {
  planned: PlanItem[];
  moved: PlanItem[];
  skipped: Array<{ path: string; reason: string }>;
  errors: Array<{ path: string; error: string }>;
}

function isPathInside(child: string, parent: string): boolean {
  const resolvedChild = resolve(child).toLowerCase();
  const resolvedParent = resolve(parent).toLowerCase();
  return (
    resolvedChild === resolvedParent ||
    resolvedChild.startsWith(resolvedParent + sep)
  );
}

/** 跨盘符也可用的移动 */
export async function movePath(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await rename(src, dest);
  } catch (err) {
    let code = "";
    if (err && typeof err === "object" && "code" in err) {
      const raw = err.code;
      code = typeof raw === "string" ? raw : String(raw);
    }
    if (code !== "EXDEV") throw err;

    const info = await stat(src);
    if (info.isDirectory()) {
      // 目录跨设备：递归复制后删除源
      await copyDirRecursive(src, dest);
      await rm(src, { recursive: true, force: true });
    } else {
      await copyFile(src, dest);
      await unlink(src);
    }
  }
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    }
  }
}

/** 目标已存在时生成不冲突的路径：file.txt → file_1.txt */
export async function uniqueDestination(dest: string): Promise<string> {
  try {
    await stat(dest);
  } catch {
    return dest;
  }

  const dir = dirname(dest);
  const base = basename(dest);
  const dot = base.lastIndexOf(".");
  // 隐藏文件（.gitignore）整名当 stem
  const hasExt = dot > 0;
  const stem = hasExt ? base.slice(0, dot) : base;
  const ext = hasExt ? base.slice(dot) : "";

  for (let i = 1; i < 10_000; i++) {
    const candidate = join(dir, `${stem}_${i}${ext}`);
    try {
      await stat(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error(`无法为 ${dest} 生成唯一文件名`);
}

/**
 * 扫描 source，把「非本月」的顶层条目规划到 destination/YYYY/MM/ 下。
 * 以修改时间（mtime）为准。
 */
export async function planOrganize(
  options: OrganizeOptions
): Promise<OrganizeResult> {
  const source = resolve(options.source);
  const destination = resolve(options.destination);
  const now = options.now ?? new Date();
  const includeDirs = options.includeDirs ?? false;

  const result: OrganizeResult = {
    planned: [],
    moved: [],
    skipped: [],
    errors: [],
  };

  if (isPathInside(destination, source)) {
    throw new Error(
      `归档路径不能位于源目录内：\n  source: ${source}\n  destination: ${destination}`
    );
  }

  let sourceStat;
  try {
    sourceStat = await stat(source);
  } catch {
    throw new Error(`源目录不存在: ${source}`);
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(`源路径不是目录: ${source}`);
  }

  const entries = await readdir(source, { withFileTypes: true });

  for (const entry of entries) {
    const full = join(source, entry.name);

    if (shouldSkipName(entry.name)) {
      result.skipped.push({ path: full, reason: "系统/元数据文件" });
      continue;
    }

    // 跳过符号链接，避免把链接目标挪走
    if (entry.isSymbolicLink()) {
      result.skipped.push({ path: full, reason: "符号链接" });
      continue;
    }

    const isDir = entry.isDirectory();
    const isFile = entry.isFile();

    if (isDir && !includeDirs) {
      result.skipped.push({ path: full, reason: "目录（默认不处理，可用 --include-dirs）" });
      continue;
    }
    if (!isDir && !isFile) {
      result.skipped.push({ path: full, reason: "非普通文件" });
      continue;
    }

    let info;
    try {
      info = await stat(full);
    } catch (err) {
      result.errors.push({
        path: full,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (isCurrentMonth(info.mtime, now)) {
      result.skipped.push({ path: full, reason: "本月文件，保留" });
      continue;
    }

    const ym = yearMonthPath(info.mtime);
    const dest = join(destination, ym, entry.name);
    result.planned.push({
      source: full,
      destination: dest,
      mtime: info.mtime,
      yearMonth: ym,
    });
  }

  return result;
}

/** 执行规划：移动文件 */
export async function executeOrganize(
  planned: PlanItem[],
  dryRun = false
): Promise<OrganizeResult> {
  const result: OrganizeResult = {
    planned,
    moved: [],
    skipped: [],
    errors: [],
  };

  for (const item of planned) {
    try {
      const finalDest = dryRun
        ? item.destination
        : await uniqueDestination(item.destination);

      if (dryRun) {
        result.moved.push({ ...item, destination: finalDest });
        continue;
      }

      await movePath(item.source, finalDest);
      result.moved.push({ ...item, destination: finalDest });
    } catch (err) {
      result.errors.push({
        path: item.source,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

export async function organizeDownloads(
  options: OrganizeOptions
): Promise<OrganizeResult> {
  const planned = await planOrganize(options);
  const executed = await executeOrganize(planned.planned, options.dryRun ?? false);
  return {
    planned: planned.planned,
    moved: executed.moved,
    skipped: planned.skipped,
    errors: [...planned.errors, ...executed.errors],
  };
}

function formatMtime(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function main() {
  const program = new Command();

  program
    .name("organize-downloads")
    .description(
      "整理 Downloads：把非本月文件按修改时间归档到 <archive>/YYYY/MM/"
    )
    .version("1.0.0")
    .argument(
      "<archive>",
      "归档根路径，例如 D:/Archives/Downloads → D:/Archives/Downloads/2026/05"
    )
    .option(
      "-s, --source <path>",
      "源 Downloads 目录",
      defaultDownloadsPath()
    )
    .option("-n, --dry-run", "只预览，不实际移动", false)
    .option(
      "--include-dirs",
      "同时处理顶层目录（按目录自身 mtime）",
      false
    )
    .action(async (archive: string, opts) => {
      const source = resolve(opts.source);
      const destination = resolve(archive);

      console.log(`📂 源目录:   ${source}`);
      console.log(`📦 归档到:   ${destination}/YYYY/MM/`);
      console.log(
        `🗓️  基准:     非本月（mtime），现在是 ${formatMtime(new Date())}`
      );
      if (opts.dryRun) console.log("👀 模式:     dry-run（不会移动）");
      console.log("");

      const result = await organizeDownloads({
        source,
        destination,
        dryRun: opts.dryRun,
        includeDirs: opts.includeDirs,
      });

      if (result.moved.length === 0 && result.errors.length === 0) {
        console.log("✨ 没有需要归档的条目");
      } else {
        const verb = opts.dryRun ? "将移动" : "已移动";
        for (const item of result.moved) {
          const rel = `${item.yearMonth}${sep}${basename(item.destination)}`;
          console.log(
            `  ${opts.dryRun ? "→" : "✓"} ${basename(item.source)}  (${formatMtime(item.mtime)})  ${verb}  ${rel}`
          );
        }
      }

      if (result.skipped.length > 0) {
        const keep = result.skipped.filter((s) => s.reason === "本月文件，保留");
        const other = result.skipped.length - keep.length;
        console.log("");
        console.log(
          `📌 跳过: 本月保留 ${keep.length}，其它 ${other}`
        );
      }

      if (result.errors.length > 0) {
        console.log("");
        console.log("❌ 错误:");
        for (const e of result.errors) {
          console.log(`  ${e.path}: ${e.error}`);
        }
        process.exitCode = 1;
      } else {
        console.log("");
        console.log(
          `✅ 完成：${opts.dryRun ? "预览" : "归档"} ${result.moved.length} 项`
        );
      }
    });

  program.parse();
}

if (import.meta.main) {
  await main();
}
