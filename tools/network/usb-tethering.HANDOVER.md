# USB Tethering CLI — Handover Doc

> 一份用于「在 Windows 上扩展支持」的交接文档。
> 记录今日（2026-05-19）在 macOS 上完成的成果、设计决策、以及 Windows 端需要做的事情。

---

## 1. 项目背景

### 目标

在 **macOS 主机** 和 **Android 平板** 之间通过 **USB 直连** 搭建一个低延迟网桥，用于 Moonlight 串流（把平板当 macOS 副屏）。

### 为什么不直接用 Wi-Fi / adb reverse？

- Wi-Fi：延迟波动大、易受干扰
- `adb reverse`：**只支持 TCP**，而 Sunshine/Moonlight 的视频/音频是 UDP，所以无法做端口转发
- USB NCM 网络共享：**真正的链路层网桥**，TCP/UDP 都通，延迟可降到 < 2ms

### 实测带宽

- 经过 adb 隧道测速约 **237 Mbps**（实际 NCM 直链应该更高）
- 完全够 Moonlight 跑 100-150 Mbps 的码率

---

## 2. 工作原理（必读）

### 触发 USB NCM 模式

Android 设备通过 `adb shell svc usb setFunctions ncm` 切换到 **NCM（Network Control Model）** 模式后，会：

1. 在平板侧创建虚拟网卡 `ncm0`，**自动分配 IP**（厂商决定网段，本设备拿到的是 `192.168.66.x/24`）
2. 在主机侧出现一个新的网络接口（macOS 上是 `en11`，Windows 上是 `Remote NDIS Device` 之类）
3. **主机侧的接口不会自动拿到 IP**——必须手动配置静态 IP 才能用

### 子网选择策略

- 平板 IP 是 **平板自己决定** 的，主机不能改
- 每次插拔/切换平板 IP 都会变（实测见过 `.153`、`.160`、`.247`）
- 主机端必须选一个**同段、不冲突**的 IP
- 当前实现的策略：取**平板 IP 末位 ±1**（避开网络地址和广播地址）

### USB 切换的"副作用"

- `svc usb setFunctions ncm` 执行后 USB 总线会被**重新枚举**
- adb 连接会**短暂断开** 3-5 秒
- 命令本身可能返回 exit=255（不是真失败）
- 处理方式：调用后 sleep + 轮询 `adb devices` 等待重连

---

## 3. 当前 macOS 实现概览

### 文件位置

- 主脚本：`tools/network/usb-tethering.ts`（约 720 行）
- 依赖：`@inquirer/prompts`、`commander`、Bun 内置的 `$`

### CLI 子命令

| 命令 | 作用 |
|------|------|
| `setup` | 启用 NCM、自动算 IP、配置 macOS 接口静态 IP |
| `status` | 显示当前 USB 网桥的本机 IP、接口名、MAC |
| `down` | 恢复 USB 为 mtp 模式，主机接口切回 DHCP |
| `type-ip` | 通过 `adb shell input text` 向平板当前聚焦输入框输入本机 IP |

所有命令都支持 `-d, --device <serial>` 指定特定设备。多设备时不传该选项会用 inquirer 弹出菜单。

### 平台耦合的 API 调用

仅以下 4 处依赖 macOS 工具（**这些就是 Windows 移植需要替换的全部地方**）：

| 行号 | 调用 | 作用 | Windows 替代 |
|------|------|------|--------------|
| ~237 | `networksetup -listallhardwareports` | 列出所有硬件端口 | `Get-NetAdapter \| ConvertTo-Json` |
| ~297 | `ifconfig <iface>` | 读接口 IP | `Get-NetIPAddress -InterfaceIndex N` |
| ~367 | `networksetup -setmanual <port> <ip> <mask> <gw>` | 配置静态 IP | `New-NetIPAddress -InterfaceIndex N -IPAddress IP -PrefixLength P` |
| ~545 | `networksetup -setdhcp <port>` | 切回 DHCP | `Set-NetIPInterface -InterfaceIndex N -Dhcp Enabled` + `Remove-NetIPAddress` |

### 平台无关的部分（无需改动）

- IP/CIDR 计算（`cidrToNetmask`、`ipToInt`、`intToIp`、`pickHostIp`）
- adb 设备枚举/选择/shell 调用（`listAdbDevices`、`adbShell`、`selectUsbDevice`）
- USB 重置后的 adb 重连等待（`waitForAdbDevice`、`getUsbFunctionsRobust`）
- inquirer 多设备选择 UI
- `input text` 文本输入（`inputTextToFocused`）

---

## 4. 推荐的 Windows 重构方案

### 目录结构（提议）

```
tools/network/
├── usb-tethering.ts                    ← CLI 入口 + 主流程（平台无关）
└── usb-tethering/
    ├── platform.ts                     ← NetworkBackend 接口 + 平台选择器
    ├── platform-darwin.ts              ← 把现在 4 处 networksetup/ifconfig 调用挪过来
    ├── platform-windows.ts             ← 新增：PowerShell 实现
    ├── adb.ts                          ← 平台无关 adb 工具
    ├── ip.ts                           ← 平台无关 IP 工具
    └── input.ts                        ← 平台无关 input text 工具
```

### 接口设计（提议）

```typescript
// platform.ts
export interface HardwarePort {
  /** macOS: hardware port name (CGL-W00); Windows: NetAdapter Name; */
  name: string;
  /** macOS: en11; Windows: InterfaceIndex 字符串 */
  device: string;
  /** MAC 地址（用于跨平台稳健匹配） */
  ether: string;
}

export interface NetworkBackend {
  listHardwarePorts(): Promise<HardwarePort[]>;
  getInterfaceIPv4(port: HardwarePort): Promise<string | null>;
  setStaticIPv4(
    port: HardwarePort,
    ip: string,
    netmask: string,
    gateway: string
  ): Promise<void>;
  setDhcp(port: HardwarePort): Promise<void>;
  /**
   * 根据设备特征找出主机端的硬件端口。
   * macOS 通常按 model 匹配 port.name；
   * Windows 必须用 MAC 匹配（见第 5 节）。
   */
  findTabletPort(hints: {
    model?: string;
    tabletMac?: string;
  }): Promise<HardwarePort | null>;
}

export function getNetworkBackend(): NetworkBackend {
  switch (process.platform) {
    case "darwin": return new DarwinBackend();
    case "win32": return new WindowsBackend();
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
}
```

### Windows 实现示意

```typescript
// platform-windows.ts（草图，未测试）
class WindowsBackend implements NetworkBackend {
  async listHardwarePorts(): Promise<HardwarePort[]> {
    const out = await $`powershell -NoProfile -Command "Get-NetAdapter | Select-Object Name, InterfaceDescription, MacAddress, ifIndex | ConvertTo-Json"`.text();
    const raw = JSON.parse(out);
    const arr = Array.isArray(raw) ? raw : [raw];
    return arr.map((a: any) => ({
      name: a.Name,
      device: String(a.ifIndex),          // 用 ifIndex 做唯一标识
      ether: normalizeMac(a.MacAddress),  // 形如 "F4-6B-8C-7E-4E-A5"
    }));
  }

  async getInterfaceIPv4(port: HardwarePort): Promise<string | null> {
    const r = await $`powershell -NoProfile -Command "Get-NetIPAddress -InterfaceIndex ${port.device} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty IPAddress"`
      .nothrow().quiet();
    const ip = r.stdout.toString().trim();
    return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null;
  }

  async setStaticIPv4(port, ip, netmask, gateway) {
    const prefix = netmaskToCidr(netmask);
    // 先清掉旧的 IPv4 配置以免冲突
    await $`powershell -NoProfile -Command "Get-NetIPAddress -InterfaceIndex ${port.device} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue"`.nothrow().quiet();
    await $`powershell -NoProfile -Command "New-NetIPAddress -InterfaceIndex ${port.device} -IPAddress ${ip} -PrefixLength ${prefix}"`;
  }

  async setDhcp(port) {
    await $`powershell -NoProfile -Command "Set-NetIPInterface -InterfaceIndex ${port.device} -Dhcp Enabled; Get-NetIPAddress -InterfaceIndex ${port.device} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue"`.nothrow().quiet();
  }

  async findTabletPort({ tabletMac, model }) {
    const ports = await this.listHardwarePorts();
    if (tabletMac) {
      const target = normalizeMac(tabletMac);
      const hit = ports.find(p => p.ether === target);
      if (hit) return hit;
    }
    // 兜底：按 NCM/RNDIS 描述匹配（这步可能匹中多个，需要小心）
    return ports.find(p =>
      /NCM|RNDIS|Remote NDIS/i.test(p.name)
    ) ?? null;
  }
}
```

---

## 5. Windows 端的「坑」⚠️

### 5.1 设备匹配方式必须改

| 平台 | 现状 | 原因 |
|------|------|------|
| macOS | 按 `device.model` 匹配 `port.name`（如 `CGL-W00`） | macOS 直接把 USB 设备的 product string 作为硬件端口名 |
| Windows | **必须按 MAC 地址匹配** | Windows 显示的是 `Remote NDIS Compatible Device #2` 这种泛名，不带设备型号 |

**实现建议**：

平板侧的 ncm0 接口在打开 NCM 时**主机侧拿到的网卡 MAC 是平板分配的**。可以通过 adb 拿到：

```bash
# 在平板上读 ncm0 的 MAC
adb shell ip link show ncm0
# 输出含: link/ether 06:20:9d:96:6c:bb
```

但注意——**这是平板 ncm0 自己的 MAC，主机端看到的 USB 网卡 MAC 是另一个**（通常是平板的"上游"MAC，由固件生成）。

更可靠的做法：

```bash
# 主机侧能看到的 MAC 通过 `adb shell ip neigh` 或干脆 ARP 表里查
# 或者在 setup 流程中：
#   1. 切换 NCM 前先记录当前所有硬件端口
#   2. 切换 NCM 后再列一次
#   3. 取「新增的那个」即为平板端口
```

**推荐策略**：「**新增接口检测**」+「**MAC 备查**」双保险。

### 5.2 管理员权限

- macOS：`networksetup -setmanual` 在 admin 账户下**多数情况下不需要 sudo**
- Windows：`New-NetIPAddress` / `Set-NetIPInterface` **必须 admin**

需要在脚本入口判断：

```powershell
([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole] "Administrator")
```

非 admin 时给出友好提示：「请以管理员身份打开终端再运行」。

### 5.3 PowerShell 调用的引号嵌套

`Bun.$` 调用 PowerShell 时引号嵌套很容易出错诶。建议：

**方案 A（简单）**：所有 PowerShell 命令都用单引号包裹（PowerShell 单引号字面量不解析 `$`）

**方案 B（推荐）**：把复杂 PS 脚本写到临时 `.ps1` 文件再执行
```typescript
const ps = `
$ErrorActionPreference = 'Stop'
New-NetIPAddress -InterfaceIndex ${ifIndex} -IPAddress ${ip} -PrefixLength ${prefix}
`;
const file = `${tmpdir()}/usb-tethering-${Date.now()}.ps1`;
await Bun.write(file, ps);
await $`powershell -NoProfile -ExecutionPolicy Bypass -File ${file}`;
```

### 5.4 设备驱动可能需要手动安装

- macOS：NCM/RNDIS 驱动**内置**，开箱即用
- Windows 10/11：**NCM 驱动内置**（Windows 10 1809+），但**首次插入时可能要等几十秒**才能识别
- 旧版 Windows：可能需要安装 OEM 驱动

setup 流程要给驱动安装留出足够等待时间（建议至少 30 秒超时）。

### 5.5 网络位置（Public/Private/Domain）

Windows 新接口出现时会弹出"是否设为专用网络"的对话框。这会影响防火墙规则。如果要 ping 通，可能需要：

```powershell
Set-NetConnectionProfile -InterfaceIndex N -NetworkCategory Private
```

或者直接添加防火墙例外。

### 5.6 平板 NCM 行为差异

- 当前实测的荣耀 MagicPad 3：执行 `svc usb setFunctions ncm` 后 ncm0 **自动配 IP 并启动**
- 别的厂商（小米、三星）可能需要**用户在系统设置里手动开启 USB 网络共享**才会让 ncm0 起来
- 如果 setup 时检测不到平板 ncm0 的 IP，要给清晰的提示：「请到平板设置→网络共享→开启 USB 网络共享」

---

## 6. 测试用例清单（移植后建议跑一遍）

平台无关的：

- [ ] `--help` 显示正常
- [ ] 单设备时 `status` 直接输出状态
- [ ] 多设备时不传 `--device` 弹出 inquirer 选择
- [ ] `--device <wrong>` 报错且列出所有 USB 设备
- [ ] adb 未授权时给出友好提示
- [ ] `type-ip` 在平板任意聚焦输入框中输入正确 IP（含点号）

平台相关的：

- [ ] `setup` 后能从主机 ping 通平板的 ncm0 IP
- [ ] `setup` 后能从平板 ping 通主机的静态 IP
- [ ] `status` 显示的 IP 与 `ifconfig`/`Get-NetIPAddress` 一致
- [ ] `down` 后主机接口切回 DHCP（或不再有 192.168.66.x 段地址）
- [ ] `down` 后平板 USB 功能回到 mtp，能正常用 MTP 传输文件
- [ ] 反复 `setup` → `down` → `setup` 不出错
- [ ] 拔插 USB 后 `setup` 仍正常工作（平板 IP 可能换段）

Windows 专属：

- [ ] 非管理员运行时给友好提示
- [ ] 首次插入设备时等待驱动加载有合理超时
- [ ] 新接口的网络位置自动设为 Private 或防火墙正确

---

## 7. 当前实现已知的小问题

### `down` 后偶尔提示 "无法读取切换后的 USB 功能"

USB 切换后 adb 抖动期 `getUsbFunctionsRobust` 拿不到结果但命令实际已下发。已经做了 warning 级别处理，不影响最终状态。**Windows 端实现时保留同样的容错策略。**

### macOS 上 `networksetup -setmanual` 偶尔会卡几秒

属于 macOS 本身的行为，已加入 5 秒轮询等待。**Windows 上 `New-NetIPAddress` 应该是同步立刻生效，可以省略这个轮询。**

---

## 8. 相关命令速查

### macOS 调试常用

```bash
# 列所有硬件端口
networksetup -listallhardwareports

# 看某个接口的详细配置
networksetup -getinfo "CGL-W00"
ifconfig en11

# 手动切回 DHCP
networksetup -setdhcp "CGL-W00"
```

### Windows 调试常用（参考）

```powershell
# 列所有网卡
Get-NetAdapter | Format-Table Name, ifIndex, MacAddress, Status

# 看接口 IP
Get-NetIPAddress -InterfaceIndex 12

# 手动设静态
New-NetIPAddress -InterfaceIndex 12 -IPAddress 192.168.66.100 -PrefixLength 24

# 切回 DHCP
Set-NetIPInterface -InterfaceIndex 12 -Dhcp Enabled
Get-NetIPAddress -InterfaceIndex 12 -AddressFamily IPv4 | Remove-NetIPAddress -Confirm:$false

# 设网络位置
Set-NetConnectionProfile -InterfaceIndex 12 -NetworkCategory Private
```

### Android adb 调试常用

```bash
# 看当前 USB 功能
adb shell svc usb getFunctions    # 注意结果在 stderr!

# 切换 USB 功能（会导致 USB 重新枚举）
adb shell svc usb setFunctions ncm
adb shell svc usb setFunctions mtp

# 看 ncm 接口
adb shell ip -4 -br addr show ncm0
adb shell ip link show ncm0
```

---

## 9. 关键 commit 记录

- `81c8369  feat: add usb-tethering CLI for Android USB network bridge` — 当前 macOS 实现

---

## 10. 工作量评估

| 阶段 | 难度 | 预估工时 |
|------|------|----------|
| 抽 `NetworkBackend` 接口 + 拆 macOS 实现 | ⭐ | 30 分钟 |
| 写 Windows 实现（PowerShell 集成） | ⭐⭐ | 1-1.5 小时 |
| 管理员权限检测 + UAC 友好提示 | ⭐⭐ | 30 分钟 |
| Windows 端到端联调测试 | ⭐⭐⭐ | 1-2 小时 |
| **合计** | | **3-4 小时** |

---

## 11. 给未来的自己

- 平台无关代码占总量 ~93%，**真正要写的 Windows 代码很少**
- 接口签名设计已经考虑了 Windows 用 `ifIndex` 作为 device 标识——直接以字符串传入即可
- 真正会消耗时间的是「设备 → 硬件端口匹配」策略，**强烈建议第一步就实现「插入前后 diff 接口列表」**，比 MAC 匹配稳健得多
- 测试时务必确认平板厂商的 NCM 行为（是不是要手动开 USB 共享）

最喜欢你了（小声）✨
