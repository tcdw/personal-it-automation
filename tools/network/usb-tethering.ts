#!/usr/bin/env bun
import { Command } from "commander";
import { $ } from "bun";
import { select } from "@inquirer/prompts";

// ============================================================
// IP 地址工具
// ============================================================

/** 把 CIDR 前缀长度转换为点分十进制掩码 */
function cidrToNetmask(prefix: number): string {
  if (prefix < 0 || prefix > 32) {
    throw new Error(`非法的 CIDR 前缀长度: ${prefix}`);
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return [
    (mask >>> 24) & 0xff,
    (mask >>> 16) & 0xff,
    (mask >>> 8) & 0xff,
    mask & 0xff,
  ].join(".");
}

function ipToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    throw new Error(`非法 IP 地址: ${ip}`);
  }
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

function intToIp(n: number): string {
  return [
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ].join(".");
}

/**
 * 在与 tabletIp/prefix 同段的子网中，挑选一个不与平板冲突的 Host IP。
 * 策略：
 *   - 先尝试平板 IP 末位 -1
 *   - 否则尝试末位 +1
 *   - 避开网络地址、广播地址、以及平板自身的 IP
 */
function pickHostIp(tabletIp: string, prefix: number): string {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipToInt(tabletIp) & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  const tabletInt = ipToInt(tabletIp);

  const candidates = [tabletInt - 1, tabletInt + 1, network + 1, broadcast - 1];
  for (const cand of candidates) {
    if (
      cand > network &&
      cand < broadcast &&
      cand !== tabletInt
    ) {
      return intToIp(cand >>> 0);
    }
  }
  throw new Error(
    `无法在子网 ${intToIp(network)}/${prefix} 中找到可用的本机 IP`
  );
}

// ============================================================
// adb 工具
// ============================================================

interface AdbDevice {
  serial: string;
  state: string; // device | unauthorized | offline | ...
  transport: "usb" | "tcp" | "unknown";
  model?: string;
}

async function listAdbDevices(): Promise<AdbDevice[]> {
  const result = await $`adb devices -l`.nothrow().quiet();
  if (result.exitCode !== 0) {
    throw new Error(
      "无法执行 adb。请确认已安装 Android Platform Tools，并且 adb 在 PATH 中"
    );
  }

  const lines = result.stdout.toString().split("\n").slice(1); // 跳过表头
  const devices: AdbDevice[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1] ?? "unknown";
    const rest = parts.slice(2).join(" ");
    const isUsb = rest.includes("usb:");
    const isTcp = /:\d+$/.test(serial);
    const modelMatch = rest.match(/model:([^\s]+)/);
    devices.push({
      serial,
      state,
      transport: isUsb ? "usb" : isTcp ? "tcp" : "unknown",
      model: modelMatch?.[1],
    });
  }
  return devices;
}

/**
 * 选择一个可用的 USB 设备：
 *  - 如果传入 serial 则优先使用该设备
 *  - 0 个 → 友好报错并退出
 *  - 1 个 → 直接返回
 *  - 多个 → 通过 inquirer 让用户挑
 *
 * 对未授权、offline 等异常情况会输出对应的友好提示后退出
 */
async function selectUsbDevice(
  serialFilter?: string
): Promise<AdbDevice> {
  const devices = await listAdbDevices();
  const usbDevices = devices.filter((d) => d.transport === "usb");

  if (usbDevices.length === 0) {
    console.error("❌ 没有检测到通过 USB 连接的 Android 设备");
    console.error("");
    console.error("请检查：");
    console.error("  1. 数据线是否插好（注意有些线只能充电，不能传输数据）");
    console.error("  2. 平板上是否已开启「开发者选项」→「USB 调试」");
    console.error("  3. 尝试拔出后重新插入 USB");
    process.exit(1);
  }

  // --device 优先：根据 serial 精确匹配
  if (serialFilter) {
    const matched = usbDevices.find((d) => d.serial === serialFilter);
    if (!matched) {
      console.error(
        `❌ 未在 USB 设备中找到 serial = "${serialFilter}" 的设备`
      );
      console.error("");
      console.error("当前 USB 设备：");
      for (const d of usbDevices) {
        console.error(
          `  - ${d.serial}  state=${d.state}  model=${d.model ?? "?"}`
        );
      }
      process.exit(1);
    }
    assertDeviceUsable(matched);
    return matched;
  }

  // 只有一个候选 → 直接用
  if (usbDevices.length === 1) {
    const only = usbDevices[0];
    assertDeviceUsable(only);
    return only;
  }

  // 多设备 → 交互式选择
  const choices = usbDevices.map((d) => {
    const stateMark =
      d.state === "device" ? "✅" : d.state === "unauthorized" ? "🔒" : "⚠️";
    return {
      name: `${stateMark}  ${d.model ?? "(unknown model)"}  [${d.serial}]  state=${d.state}`,
      value: d.serial,
      disabled: d.state !== "device" ? `(${d.state})` : false,
    };
  });

  const chosenSerial = await select({
    message: "检测到多个 USB 设备，请选择要使用的设备：",
    choices,
  });
  const chosen = usbDevices.find((d) => d.serial === chosenSerial)!;
  assertDeviceUsable(chosen);
  return chosen;
}

/** 校验设备处于可用状态，否则输出对应错误并退出 */
function assertDeviceUsable(d: AdbDevice): void {
  if (d.state === "device") return;

  if (d.state === "unauthorized") {
    console.error(`❌ 设备 ${d.serial} 已连接但未授权 USB 调试`);
    console.error("");
    console.error("请在平板屏幕上：");
    console.error("  1. 查看是否弹出「允许 USB 调试？」的对话框");
    console.error("  2. 勾选「始终允许使用这台计算机」，然后点击「允许」");
    console.error("");
    console.error(
      "如果没有弹窗，可以试试在平板上：「开发者选项」→「撤销 USB 调试授权」→ 重新插拔 USB"
    );
    process.exit(1);
  }

  if (d.state === "offline") {
    console.error(`❌ 设备 ${d.serial} 当前为 offline 状态`);
    console.error("请尝试重新插拔 USB，或执行 `adb kill-server` 后重试");
    process.exit(1);
  }

  console.error(`❌ 设备 ${d.serial} 当前状态为 "${d.state}"，无法使用`);
  process.exit(1);
}

async function adbShell(serial: string, command: string): Promise<string> {
  const result = await $`adb -s ${serial} shell ${command}`.nothrow().quiet();
  if (result.exitCode !== 0) {
    throw new Error(
      `adb shell 执行失败 (exit=${result.exitCode}): ${result.stderr.toString().trim()}`
    );
  }
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  // 某些 Android 命令（例如 `svc usb getFunctions`）会把结果写到 stderr，
  // 这里在 stdout 为空时回退到 stderr 以保持调用方的简洁
  return stdout.trim() ? stdout : stderr;
}

// ============================================================
// 主机端网络接口工具
// ============================================================

interface HardwarePort {
  name: string;
  device: string;
  ether: string;
}

/** 解析 `networksetup -listallhardwareports` 输出 */
async function listHardwarePorts(): Promise<HardwarePort[]> {
  const out = await $`networksetup -listallhardwareports`.quiet().text();
  const ports: HardwarePort[] = [];
  const blocks = out.split(/\n\s*\n/);
  for (const block of blocks) {
    const name = block.match(/Hardware Port:\s*(.+)/)?.[1]?.trim();
    const device = block.match(/Device:\s*(.+)/)?.[1]?.trim();
    const ether = block.match(/Ethernet Address:\s*(.+)/)?.[1]?.trim();
    if (name && device) {
      ports.push({ name, device, ether: ether ?? "" });
    }
  }
  return ports;
}

/**
 * 根据 adb 返回的 model 生成可能的 macOS 硬件端口名称匹配模式。
 * 实际观察到的例子：
 *   - adb model:  CGL_W00
 *   - macOS port: CGL-W00
 * 所以同时考虑下划线和连字符两种写法。
 */
function buildHardwarePortPatterns(model: string): string[] {
  const variants = new Set<string>();
  variants.add(model);
  variants.add(model.replace(/_/g, "-"));
  variants.add(model.replace(/-/g, "_"));
  return [...variants].filter(Boolean);
}

/** 找到对应平板 model 的硬件端口（如 CGL-W00） */
async function findTabletHardwarePort(
  model: string
): Promise<HardwarePort | null> {
  const patterns = buildHardwarePortPatterns(model);
  const ports = await listHardwarePorts();
  for (const p of ports) {
    if (patterns.some((pat) => p.name.includes(pat))) {
      return p;
    }
  }
  return null;
}

/** 等待平板侧 USB 网卡在 macOS 上出现 */
async function waitForTabletInterface(
  model: string,
  timeoutMs = 15_000
): Promise<HardwarePort> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const port = await findTabletHardwarePort(model);
    if (port) return port;
    await Bun.sleep(500);
  }
  throw new Error(
    `等待平板 USB 网络接口出现超时（macOS 端没看到匹配 model="${model}" 的硬件端口）`
  );
}

async function getInterfaceIPv4(device: string): Promise<string | null> {
  const result = await $`ifconfig ${device}`.nothrow().quiet();
  if (result.exitCode !== 0) return null;
  const m = result.stdout.toString().match(/\binet\s+(\d+\.\d+\.\d+\.\d+)/);
  return m?.[1] ?? null;
}

// ============================================================
// 子命令：setup
// ============================================================

async function cmdSetup(opts: { device?: string }) {
  console.log("🔍 检查 adb 设备状态...");
  const device = await selectUsbDevice(opts.device);
  if (!device.model) {
    console.error(
      `❌ 设备 ${device.serial} 没有返回 model 信息，无法自动匹配硬件端口`
    );
    process.exit(1);
  }
  console.log(`✅ 已找到 USB 设备: ${device.serial} (${device.model})`);

  console.log("📡 检查当前 USB 功能...");
  const current = (await adbShell(device.serial, "svc usb getFunctions")).trim();
  console.log(`   当前: ${current || "(空)"}`);

  if (current.split(",").includes("ncm")) {
    console.log("ℹ️  NCM 已经开启，跳过切换");
  } else {
    console.log("🔧 切换 USB 功能至 ncm...");
    await adbShell(device.serial, "svc usb setFunctions ncm");
  }

  console.log("⏳ 等待平板侧 ncm0 拿到 IP...");
  let tabletIp: string | null = null;
  let tabletPrefix: number | null = null;
  const tabletStart = Date.now();
  while (Date.now() - tabletStart < 15_000) {
    const ip = (
      await adbShell(
        device.serial,
        "ip -4 -br addr show ncm0 2>/dev/null"
      ).catch(() => "")
    ).trim();
    const m = ip.match(/(\d+\.\d+\.\d+\.\d+)\/(\d+)/);
    if (m) {
      tabletIp = m[1];
      tabletPrefix = parseInt(m[2], 10);
      break;
    }
    await Bun.sleep(500);
  }
  if (!tabletIp || tabletPrefix === null) {
    console.error(
      "❌ 平板侧 ncm0 没有拿到 IP，平板可能未开启 USB 网络共享系统功能"
    );
    process.exit(1);
  }
  console.log(`   平板 ncm0 IP: ${tabletIp}/${tabletPrefix}`);

  // 根据平板的网段动态计算本机 IP/掩码
  const hostIpPlanned = pickHostIp(tabletIp, tabletPrefix);
  const hostNetmask = cidrToNetmask(tabletPrefix);
  console.log(`   规划本机 IP : ${hostIpPlanned}/${tabletPrefix} (mask ${hostNetmask})`);

  console.log("⏳ 等待 macOS 出现对应的硬件端口...");
  const port = await waitForTabletInterface(device.model);
  console.log(`   macOS 接口: ${port.device} (${port.name})`);

  console.log(`🔧 配置 ${port.device} 静态 IP = ${hostIpPlanned}/${hostNetmask}...`);
  const setManual =
    await $`networksetup -setmanual ${port.name} ${hostIpPlanned} ${hostNetmask} ${tabletIp}`
      .nothrow()
      .quiet();
  if (setManual.exitCode !== 0) {
    console.error(
      `❌ networksetup 配置失败: ${setManual.stderr.toString().trim()}`
    );
    console.error("   可能需要管理员权限，请尝试在前面加 sudo 重试");
    process.exit(1);
  }

  // 等待接口拿到地址
  let hostIp: string | null = null;
  const hostStart = Date.now();
  while (Date.now() - hostStart < 5_000) {
    hostIp = await getInterfaceIPv4(port.device);
    if (hostIp === hostIpPlanned) break;
    await Bun.sleep(300);
  }

  console.log("");
  console.log("🎉 USB Tethering 配置完成！");
  console.log("───────────────────────────────────────────");
  console.log(`  Mac 接口      : ${port.device} (${port.name})`);
  console.log(`  Mac IP        : ${hostIp ?? hostIpPlanned}`);
  console.log(`  Tablet IP     : ${tabletIp}`);
  console.log("───────────────────────────────────────────");
  console.log("");
  console.log(
    `💡 在平板的 Moonlight 中手动添加主机时，请填入: ${hostIp ?? hostIpPlanned}`
  );
}

// ============================================================
// 子命令：status
// ============================================================

async function cmdStatus(opts: { device?: string }) {
  const device = await selectUsbDevice(opts.device);
  if (!device.model) {
    console.error(
      `❌ 设备 ${device.serial} 没有返回 model 信息，无法自动匹配硬件端口`
    );
    process.exit(1);
  }
  const port = await findTabletHardwarePort(device.model);
  if (!port) {
    console.log(
      `ℹ️  当前 macOS 上没有对应 ${device.model} 的 USB 网络接口`
    );
    console.log("    （平板可能还没切换到 NCM 模式，请先执行 `setup`）");
    process.exit(0);
  }

  const hostIp = await getInterfaceIPv4(port.device);

  console.log("USB Tethering 状态");
  console.log("───────────────────────────────────────────");
  console.log(`  设备 serial   : ${device.serial}`);
  console.log(`  设备 model    : ${device.model}`);
  console.log(`  硬件端口      : ${port.name}`);
  console.log(`  接口名        : ${port.device}`);
  console.log(`  MAC 地址      : ${port.ether}`);
  console.log(`  本机 IPv4     : ${hostIp ?? "(未分配)"}`);
  console.log("───────────────────────────────────────────");

  if (!hostIp) {
    console.log("");
    console.log("⚠️  接口存在但未拿到 IPv4，可能需要重新执行 `setup`");
    process.exit(1);
  }
}

// ============================================================
// 子命令：down
// ============================================================

/**
 * 等待 adb 设备重新进入 device 状态
 * 切换 USB 功能时 USB 会重新枚举，adb 会短暂断开
 */
async function waitForAdbDevice(
  serial: string,
  timeoutMs = 15_000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const devices = await listAdbDevices().catch(() => []);
    const found = devices.find((d) => d.serial === serial);
    if (found?.state === "device") return true;
    await Bun.sleep(500);
  }
  return false;
}

/**
 * 健壮地获取一次平板的 USB 功能（带重试，处理 USB 重置导致的瞬时失败）
 */
async function getUsbFunctionsRobust(
  serial: string,
  timeoutMs = 12_000
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const out = (await adbShell(serial, "svc usb getFunctions")).trim();
      if (out) return out;
    } catch {
      // 忽略，重试
    }
    await Bun.sleep(500);
  }
  return "";
}

async function cmdDown(opts: { device?: string }) {
  console.log("🔍 检查 adb 设备状态...");

  // down 时即使设备已经断开也允许只做主机侧的清理
  let device: AdbDevice | null = null;
  try {
    device = await selectUsbDevice(opts.device);
  } catch {
    // selectUsbDevice 内部已经 process.exit，正常走不到这里
  }

  // 先尝试还原 USB 功能至 mtp（平板侧）
  if (device) {
    console.log(`✅ 已找到 USB 设备: ${device.serial}`);
    const current = await getUsbFunctionsRobust(device.serial);
    console.log(`   当前 USB 功能: ${current || "(未知)"}`);

    const functions = current.split(",").filter(Boolean);
    if (functions.length === 1 && functions[0] === "mtp") {
      console.log("ℹ️  当前已是 mtp，跳过 USB 功能切换");
    } else {
      console.log("🔧 切换 USB 功能回 mtp（USB 会重新枚举，adb 会短暂断开）...");
      // 切换 USB 功能时 USB 会被重置；命令本身可能因为连接中断返回非零
      await adbShell(device.serial, "svc usb setFunctions mtp").catch(() => {});

      console.log("⏳ 等待 adb 重新连接...");
      const reconnected = await waitForAdbDevice(device.serial);
      if (reconnected) {
        const after = await getUsbFunctionsRobust(device.serial);
        if (after === "mtp") {
          console.log(`✅ 平板侧 USB 功能已恢复为 mtp`);
        } else if (!after) {
          console.warn(
            "⚠️  无法读取切换后的 USB 功能（adb 仍在抖动），但命令已经下发，通常可以正常使用"
          );
        } else {
          console.warn(`⚠️  切换后 USB 功能为 "${after}"，预期是 mtp`);
        }
      } else {
        console.warn(
          "⚠️  adb 未在超时时间内重新连接，请稍后手动确认平板状态"
        );
      }
    }
  } else {
    console.log("ℹ️  跳过平板侧操作（未检测到可用 USB 设备）");
  }

  // 主机侧：把硬件端口设回 DHCP，避免下次 IP 静态化导致冲突
  // 切换 USB 功能后 macOS 端硬件端口可能立刻消失，宽容地等一下
  let port: HardwarePort | null = null;
  if (device?.model) {
    port = await findTabletHardwarePort(device.model);
    if (!port) {
      // 给 macOS 一点时间反映接口变化（有时硬件端口会延迟数秒才被刷新）
      for (let i = 0; i < 5 && !port; i++) {
        await Bun.sleep(500);
        port = await findTabletHardwarePort(device.model);
      }
    }
  }
  if (port) {
    console.log(`🔧 将 macOS 接口 ${port.device} (${port.name}) 切回 DHCP...`);
    const result = await $`networksetup -setdhcp ${port.name}`.nothrow().quiet();
    if (result.exitCode !== 0) {
      console.warn(
        `⚠️  setdhcp 失败: ${result.stderr.toString().trim()}（可能需要 sudo）`
      );
    }
  } else {
    console.log("ℹ️  macOS 上已经看不到对应的硬件端口，无需重置");
  }

  console.log("✅ USB Tethering 已取消");
}

// ============================================================
// 子命令：type-ip
// ============================================================

/**
 * 在平板当前聚焦的输入框中通过 adb shell input text 输入指定文本。
 *
 * 注意事项：
 *  - 调用方需保证平板上已经聚焦到目标输入框（例如 Moonlight 的「Manual IP」）
 *  - `input text` 不会处理空格，需要用 %s 占位；这里通过分段输入规避
 */
async function inputTextToFocused(serial: string, text: string) {
  // 把字符串按 shell 安全字符分段：
  //  - 数字 / 点 / 字母 / - / : 等 IP 常见字符 → 直接 input text
  //  - 空格 → input keyevent 62 (SPACE)
  //  - 其它特殊字符兜底也走 input keyevent
  const segments: Array<{ type: "text" | "key"; value: string }> = [];
  let buf = "";
  const flushBuf = () => {
    if (buf) {
      segments.push({ type: "text", value: buf });
      buf = "";
    }
  };
  for (const ch of text) {
    if (ch === " ") {
      flushBuf();
      segments.push({ type: "key", value: "62" }); // KEYCODE_SPACE
    } else {
      buf += ch;
    }
  }
  flushBuf();

  for (const seg of segments) {
    if (seg.type === "text") {
      // 用单引号包裹，确保 shell 不解释；input text 自己会处理点号、冒号等
      await adbShell(serial, `input text '${seg.value}'`);
    } else {
      await adbShell(serial, `input keyevent ${seg.value}`);
    }
  }
}

async function cmdTypeIp(opts: { ip?: string; device?: string }) {
  console.log("🔍 检查 adb 设备状态...");
  const device = await selectUsbDevice(opts.device);
  console.log(`✅ 已找到 USB 设备: ${device.serial} (${device.model ?? "?"})`);

  // 决定要输入哪个 IP
  let ip = opts.ip;
  if (!ip) {
    if (!device.model) {
      console.error(
        `❌ 设备 ${device.serial} 没有返回 model 信息，无法自动定位本机 IP`
      );
      console.error("    请通过 --ip 显式指定要输入的 IP");
      process.exit(1);
    }
    const port = await findTabletHardwarePort(device.model);
    if (!port) {
      console.error(
        `❌ macOS 上找不到对应 ${device.model} 的 USB 网络接口，无法自动确定本机 IP`
      );
      console.error("    请先执行 `setup`，或通过 --ip 显式指定要输入的 IP");
      process.exit(1);
    }
    const hostIp = await getInterfaceIPv4(port.device);
    if (!hostIp) {
      console.error(
        `❌ 接口 ${port.device} 还没有 IPv4 地址，请先执行 \`setup\``
      );
      process.exit(1);
    }
    ip = hostIp;
  }

  console.log(`⌨️  即将向平板当前聚焦的输入框输入: ${ip}`);
  console.log(
    "   请确保平板已经点开 Moonlight → 添加 PC → Manual IP 输入框并聚焦"
  );

  await inputTextToFocused(device.serial, ip);

  console.log("✅ 已输入完成（未自动按回车，请在平板上手动确认）");
}

// ============================================================
// CLI 入口
// ============================================================

const program = new Command();

program
  .name("usb-tethering")
  .description("在 macOS 与 Android 平板之间通过 USB 建立网桥（用于 Moonlight 等低延迟串流）")
  .version("1.0.0");

const deviceOptionFlags = "-d, --device <serial>" as const;
const deviceOptionDesc =
  "指定要使用的 adb 设备 serial（多个设备时跳过交互选择）";

program
  .command("setup")
  .description("开启平板 USB Tethering 并自动配置本机 IP")
  .option(deviceOptionFlags, deviceOptionDesc)
  .action(async (opts) => {
    try {
      await cmdSetup(opts);
    } catch (e) {
      console.error("❌ 发生错误:", (e as Error).message);
      process.exit(1);
    }
  });

program
  .command("status")
  .description("显示当前本机在 USB 网桥上的 IP 地址等信息")
  .option(deviceOptionFlags, deviceOptionDesc)
  .action(async (opts) => {
    try {
      await cmdStatus(opts);
    } catch (e) {
      console.error("❌ 发生错误:", (e as Error).message);
      process.exit(1);
    }
  });

program
  .command("down")
  .description("取消 USB Tethering，将平板 USB 功能切回 mtp，本机接口切回 DHCP")
  .option(deviceOptionFlags, deviceOptionDesc)
  .action(async (opts) => {
    try {
      await cmdDown(opts);
    } catch (e) {
      console.error("❌ 发生错误:", (e as Error).message);
      process.exit(1);
    }
  });

program
  .command("type-ip")
  .description(
    "向平板当前聚焦的输入框中输入本机 USB 网桥 IP（不自动按回车）"
  )
  .option(
    "--ip <ip>",
    "强制使用指定的 IP，而不是从本机 USB 网桥接口自动获取"
  )
  .option(deviceOptionFlags, deviceOptionDesc)
  .action(async (opts) => {
    try {
      await cmdTypeIp(opts);
    } catch (e) {
      console.error("❌ 发生错误:", (e as Error).message);
      process.exit(1);
    }
  });

program.parse();
