import { Command } from "commander";
import { $ } from "bun";
import { parse, join, basename } from "node:path";

export interface StickerOptions {
  grid: string;
  clean: boolean;
  outPng?: string;
  outputTelegram?: string;
}

/**
 * 核心业务逻辑：处理贴纸切片和转换
 */
export async function processSticker(
  inputFile: string,
  options: StickerOptions
) {
  // 1. 准备路径和变量
  const fileInfo = parse(inputFile);
  // 根据输入文件名自动生成输出目录，防止覆盖
  const outDirPng = options.outPng || `out_${fileInfo.name}`;
  const outDirTelegram =
    options.outputTelegram || `out_${fileInfo.name}_telegram`;

  console.log(`🖼️  正在处理: ${inputFile}`);
  console.log(`🎛️  网格设置: ${options.grid}`);

  // 2. 切割图片
  // 这里的 temp_ 前缀加上文件名 hash 或 ID 会更安全，这里简单处理
  const tempPrefix = `temp_${Date.now()}_`;

  console.log("✂️  正在切割...");
  await $`mkdir -p ${outDirPng}`;

  // ImageMagick 命令
  await $`magick ${inputFile} -crop ${options.grid}@ +repage +adjoin ${tempPrefix}%d.png`;

  // 3. 并行处理：标准化 (1024px)
  console.log("📏 正在标准化尺寸...");
  const tempGlob = new Bun.Glob(`${tempPrefix}*.png`);
  const resizePromises = [];

  for await (const file of tempGlob.scan()) {
    const cleanName = basename(file).replace(tempPrefix, "");
    const outputPath = join(outDirPng, cleanName);

    resizePromises.push(
      $`magick ${file} -trim -gravity center -background none -extent 1024x1024 ${outputPath}`
    );
  }
  await Promise.all(resizePromises);

  // 4. 并行处理：转 512px PNG
  console.log("🎨 正在转换为满足 Telegram Stickers 要求的格式...");
  await $`mkdir -p ${outDirTelegram}`;
  const pngGlob = new Bun.Glob(`${outDirPng}/*.png`);
  const webpPromises = [];

  for await (const file of pngGlob.scan()) {
    const nameNoExt = parse(file).name;
    const outputPath = join(outDirTelegram, `${nameNoExt}.png`);

    webpPromises.push($`magick ${file} -resize 512x512 ${outputPath}`);
  }
  await Promise.all(webpPromises);

  // 5. 清理
  if (options.clean) {
    console.log("🧹 清理临时文件...");
    await $`rm ${tempPrefix}*.png`;
  }

  console.log(`✅ 完成！输出目录: 
  📂 ${outDirPng}
  📂 ${outDirTelegram}`);
}

const program = new Command();

program
  .name("sticker")
  .description("将大图切片并处理成 Telegram 贴纸格式")
  .version("1.0.0")
  // 核心参数：输入文件
  .argument("<input-file>", "输入的原始拼图文件路径")
  // 选项：网格布局，默认 6x3
  .option("-g, --grid <size>", "切片网格布局 (例如 6x3)", "6x3")
  // 选项：是否清理临时文件，默认 true (不加 flag 则清理)
  .option("--no-clean", "保留临时文件用于调试")
  // 选项：自定义输出目录
  .option("--out-png <path>", "PNG 输出目录")
  .option("--out-telegram <path>", "Telegram PNG 输出目录")
  .action(async (inputFile, options) => {
    try {
      await processSticker(inputFile, options as StickerOptions);
    } catch (error) {
      console.error("❌ 发生错误:", error);
      process.exit(1);
    }
  });

program.parse();
