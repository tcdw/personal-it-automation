import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  isCurrentMonth,
  organizeDownloads,
  shouldSkipName,
  yearMonthPath,
} from "./organize-downloads.ts";

const root = join(
  tmpdir(),
  `organize-downloads-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
const source = join(root, "Downloads");
const archive = join(root, "Archive");

async function touch(path: string, when: Date) {
  await utimes(path, when, when);
}

beforeAll(async () => {
  await mkdir(source, { recursive: true });
  await mkdir(archive, { recursive: true });
});

afterAll(async () => {
  await Bun.$`rm -rf ${root}`.quiet();
});

describe("yearMonthPath / isCurrentMonth", () => {
  test("pads month and joins year", () => {
    const d = new Date(2026, 4, 15); // May
    expect(yearMonthPath(d).replaceAll("\\", "/")).toBe("2026/05");
  });

  test("current month match is local year+month", () => {
    const now = new Date(2026, 6, 31);
    expect(isCurrentMonth(new Date(2026, 6, 1), now)).toBe(true);
    expect(isCurrentMonth(new Date(2026, 5, 30), now)).toBe(false);
    expect(isCurrentMonth(new Date(2025, 6, 31), now)).toBe(false);
  });
});

describe("shouldSkipName", () => {
  test("skips OS junk case-insensitively", () => {
    expect(shouldSkipName("desktop.ini")).toBe(true);
    expect(shouldSkipName("Thumbs.db")).toBe(true);
    expect(shouldSkipName(".DS_Store")).toBe(true);
    expect(shouldSkipName("report.pdf")).toBe(false);
  });
});

describe("organizeDownloads", () => {
  test("moves non-current-month files into YYYY/MM", async () => {
    const now = new Date(2026, 6, 31); // 2026-07
    const oldA = join(source, "old-may.pdf");
    const oldB = join(source, "old-june.zip");
    const current = join(source, "this-month.txt");
    const junk = join(source, "desktop.ini");
    const nestedDir = join(source, "keep-dir");

    await writeFile(oldA, "may");
    await writeFile(oldB, "june");
    await writeFile(current, "july");
    await writeFile(junk, "junk");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "inside.txt"), "x");

    await touch(oldA, new Date(2026, 4, 10)); // May
    await touch(oldB, new Date(2026, 5, 20)); // June
    await touch(current, new Date(2026, 6, 5)); // July
    await touch(junk, new Date(2025, 0, 1));

    const result = await organizeDownloads({
      source,
      destination: archive,
      now,
    });

    expect(result.errors).toEqual([]);
    expect(result.moved.map((m) => m.source).sort()).toEqual(
      [oldA, oldB].sort()
    );

    const mayStat = await stat(join(archive, "2026", "05", "old-may.pdf"));
    const juneStat = await stat(join(archive, "2026", "06", "old-june.zip"));
    expect(mayStat.isFile()).toBe(true);
    expect(juneStat.isFile()).toBe(true);

    // 本月与目录仍在源
    expect((await stat(current)).isFile()).toBe(true);
    expect((await stat(nestedDir)).isDirectory()).toBe(true);
    expect((await stat(junk)).isFile()).toBe(true);

    const remaining = await readdir(source);
    expect(remaining.sort()).toEqual(
      ["desktop.ini", "keep-dir", "this-month.txt"].sort()
    );
  });

  test("dry-run does not move", async () => {
    const file = join(source, "dry-old.bin");
    await writeFile(file, "bin");
    await touch(file, new Date(2025, 11, 1));

    const result = await organizeDownloads({
      source,
      destination: archive,
      dryRun: true,
      now: new Date(2026, 6, 31),
    });

    expect(result.moved.some((m) => m.source === file)).toBe(true);
    expect((await stat(file)).isFile()).toBe(true);
  });

  test("name collision gets numeric suffix", async () => {
    const file = join(source, "clash.txt");
    await writeFile(file, "new");
    await touch(file, new Date(2026, 0, 15)); // Jan

    const destDir = join(archive, "2026", "01");
    await mkdir(destDir, { recursive: true });
    await writeFile(join(destDir, "clash.txt"), "existing");

    const result = await organizeDownloads({
      source,
      destination: archive,
      now: new Date(2026, 6, 31),
    });

    const moved = result.moved.find((m) => m.source === file);
    expect(moved?.destination).toBe(join(destDir, "clash_1.txt"));
    expect((await stat(join(destDir, "clash_1.txt"))).isFile()).toBe(true);
    expect((await Bun.file(join(destDir, "clash.txt")).text())).toBe("existing");
  });
});
