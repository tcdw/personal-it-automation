#!/usr/bin/env bun
import { $ } from "bun";

// 检查是否以 sudo/root 运行
if (process.getuid?.() !== 0) {
  console.error("❌ 错误: 此脚本必须使用 sudo 运行。");
  console.error("用法: sudo bun run wg-manager.ts [down|up4|up6]");
  process.exit(1);
}

// 获取命令行参数
const action = process.argv[2];

// 定义需要管理的接口
const INTERFACES = {
  home4: "home4",
  home6: "home6",
  nantong: "nantong",
};

/**
 * 停止指定接口
 * 使用 .nothrow() 防止接口本身已经关闭时报错导致脚本停止
 */
async function stopInterface(name: string) {
  console.log(`🔽 正在停止 ${name}...`);
  // wg-quick down 如果接口不存在会返回非0退出码，我们忽略这个错误
  await $`wg-quick down ${name}`.nothrow().quiet();
}

/**
 * 启动指定接口
 */
async function startInterface(name: string) {
  console.log(`🔼 正在启动 ${name}...`);
  try {
    await $`wg-quick up ${name}`;
    console.log(`✅ ${name} 启动成功`);
  } catch (error) {
    console.error(`❌ ${name} 启动失败：`, error);
    process.exit(1);
  }
}

/**
 * 逻辑：wg-down-all.sh
 */
async function downAll() {
  console.log("--- 执行全部停止 ---");
  await stopInterface(INTERFACES.home4);
  await stopInterface(INTERFACES.home6);
  await stopInterface(INTERFACES.nantong);
}

/**
 * 主逻辑路由
 */
switch (action) {
  case "down":
    await downAll();
    break;

  case "up4":
    // 逻辑: wg-up-all4.sh (先全停，再开 home4 和 nantong)
    await downAll();
    console.log("\n--- 执行 IPv4 模式启动 ---");
    await startInterface(INTERFACES.home4);
    await startInterface(INTERFACES.nantong);
    break;

  case "up6":
    // 逻辑: wg-up-all6.sh (先全停，再开 home6 和 nantong)
    await downAll();
    console.log("\n--- 执行 IPv6 模式启动 ---");
    await startInterface(INTERFACES.home6);
    await startInterface(INTERFACES.nantong);
    break;

  default:
    console.log("用法: sudo wg-manager [命令]");
    console.log("命令列表:");
    console.log("  down  - 关闭所有接口 (home4, home6, nantong)");
    console.log("  up4   - 重置并开启 home4 + nantong");
    console.log("  up6   - 重置并开启 home6 + nantong");
    process.exit(1);
}
