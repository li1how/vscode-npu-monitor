# NPU Monitor for VS Code

[English](https://github.com/li1how/vscode-npu-monitor/blob/main/README.md) | 简体中文

通过 SSH 监控多台机器上的计算卡（Ascend NPU、NVIDIA GPU）和 Docker 容器。
支持 Windows 和 WSL，界面语言跟随 VS Code 的中文或英文设置。

## 功能

从 SSH 配置浏览节点、查找空闲卡、订阅空闲提醒，并在新窗口附加到运行中的容器。
Ascend 优先读取 NPU-Exporter 的 `/metrics`，不可用时回退到 `npu-smi info`。
NVIDIA 使用 `nvidia-smi -q -x`。

![浏览节点、筛选空闲 NPU，再查找被筛选隐藏的节点](media/host-search-and-filter.gif)

动图和截图使用模拟数据，界面为英文。

## 环境要求

- VS Code 1.100 或更高版本。
- Windows OpenSSH Client，或 WSL 中的 `/usr/bin/ssh`。
- SSH config 中配置的机器可以免密执行远端只读命令。
- Ascend NPU 监控需要远端安装 `npu-smi` 或运行可访问的 NPU-Exporter。
- NVIDIA GPU 监控需要远端安装 NVIDIA 驱动和 `nvidia-smi`。
- 容器监控需要远端 SSH 用户有 Docker 查询权限，本地无需安装 Docker。
- 打开容器需要在本地 VS Code 安装 Dev Containers 和 Remote - SSH。

## 构建和安装

使用 Node.js 24 LTS 从源码构建（`npm run vsix` 已包含全部检查）：

```bash
npm ci
npm run vsix
code --install-extension release/vscode-npu-monitor-0.5.1.vsix
```

同一个 VSIX 可以安装到 Windows 本地 Extension Host 或 WSL Extension Host。
在 WSL 工作区中，应选择 VS Code 的“Install in WSL”。

## 使用

在活动栏打开 **NPU Monitor**。扩展从选定的 SSH 配置文件读取明确列出的 `Host` 别名，
通配符段可提供默认配置。节点发现会跳过 `Include` 引用的文件和 `Match` 段。

配置文件无法读取时，暂停采集并将已有快照标记为过期。下次扫描会重新加载配置。
已订阅的节点加入排除列表后也会隐藏，解除排除可恢复原订阅。

| 触发时机 | 节点范围 | 采集内容 |
| --- | --- | --- |
| 窗口启动 | 默认全部 | 先采计算卡，启用容器监控时再采容器 |
| 定时扫描 | 默认全部 | 计算卡 |
| 手动扫描 | 全部、单台或多选 | 先采计算卡，启用容器监控时再采容器 |
| 点击铃铛订阅 | 所选节点 | 立即采集计算卡，启用容器监控时再采容器 |

已订阅节点满足空闲条件时可发送提醒。关闭 `autoRefreshAllHosts` 后，启动和定时扫描只覆盖已订阅节点。
标题栏刷新图标用于“扫描全部机器”，包括被筛选隐藏的节点；机器行的刷新图标只扫描该节点。
界面和 MCP 共用当前窗口的并发主机上限。

展开节点可查看逐卡指标和容器，悬停节点可查看各类计算卡的状态、采集来源和时间。
某类采集失败会保留该类别上次成功的数据。计算卡快照超过两倍轮询周期即过期；
容器单独记录采集状态，不按时间自动过期。

![展开 Ascend NPU 和 NVIDIA GPU 节点查看逐卡指标与容器](media/monitoring.png)

- **节点操作**：右键打开 SSH 终端或窗口，也可复制一台或多台所选节点的连接信息。
- **容器操作**：默认展示 Dev Container。点击新窗口图标附加到运行中的容器，Remote - SSH 须使用相同的 SSH 配置和别名。
  复制图标用于复制精简信息，右键菜单另提供完整信息，两种复制操作均支持多选。

### 查找和整理节点

- **查找节点**搜索全部节点的别名、地址和本地备注。选中被隐藏的结果会清除筛选并定位到该节点。
- **收藏节点**将其置顶到普通列表。**编辑节点备注**针对单个节点。收藏和备注按 SSH 配置路径和别名保存在当前扩展环境中。
- **筛选节点**支持收藏、已订阅、有空闲 NPU 或 GPU、设备异常及设备数据过期。
  顶部显示可见节点数和总数，“清除节点筛选”恢复完整列表。查找和筛选只读缓存。
- 空闲筛选要求所选类型至少有一张卡已确认空闲，与提醒设置 `idleScope` 独立。
  排序依次依据最长连续空闲时间、空闲卡数和节点名称的自然顺序。`?` 表示当前空闲卡数未知。

### 空闲历史

点击铃铛旁的历史图标，按天由近到远查看逐卡时间线。绿色表示空闲，黄色表示忙碌，
条纹表示混合观测，灰色表示未知。连续空闲需要能与当前快照匹配的有效观测。
采集失败或观测超时会中断计时。完整扫描确认某张卡消失后，其最后观测按
`idleHistoryRetentionDays` 到期；卡重新出现时重新计算空闲时长。
更改利用率阈值或进程规则后按新规则重新积累。

缺少进程表时，进程数为未知。开启 MIG 的物理 GPU 可展示已有指标，不计入已确认空闲数。
任一 GPU 故障时，即使其他卡空闲，节点的 GPU 状态也会显示异常。

![逐卡空闲历史，区分空闲、忙碌、混合和未知观测](media/idle-history.png)

### MCP 接入

点击面板顶部的 MCP 状态行启用服务。MCP 客户端可读取缓存的主机和容器信息，
或显式刷新指定节点。服务使用带鉴权的回环地址（默认端口 `49160`），随窗口关闭而停止；
同一端口只允许一个窗口监听，客户端应运行在相同环境中。

在 MCP 状态菜单中选择 **复制 MCP 配置…**，再选择一种格式。

- **通用连接信息**复制服务名称、URL 和 Authorization 请求头。在客户端中选择
  Streamable HTTP，再填入复制的内容。
- **Claude Code 添加命令**用于在 Claude Code 的用户配置中注册 `npu-monitor`。
  执行命令可能会将令牌留在 shell 历史中。
- **Codex 配置（TOML）**可粘贴到用户级 `~/.codex/config.toml`。已有
  `[mcp_servers.npu-monitor]` 时更新原条目。片段包含明文令牌，请保存在个人配置中。

| 工具 | 数据 |
| --- | --- |
| `get_overview` | 资源总数、型号分布和观测覆盖情况 |
| `query_hosts` | 筛选后的节点摘要；搜索别名、地址、备注和可见容器元数据 |
| `inspect_host` | 单节点分区：`summary`、`devices`、`processes`、`containers`、`container` 或 `connection` |
| `get_history` | 默认最近 24 小时的逐卡统计；`mode: "buckets"` 返回时间桶 |
| `refresh_hosts` | 刷新最多 20 个节点。`devices`（默认）刷新计算卡，`containers` 刷新容器，`all` 刷新计算卡和已启用的容器采集 |

用 `query_hosts` 查找至少有两张 NPU 已确认空闲的节点。

```json
{"deviceType": "npu", "minIdleCards": 2, "sort": "idleDuration", "limit": 3}
```

查询只读缓存，容器范围沿用当前筛选。计算卡查询默认涵盖两种设备，按型号、状态和空闲数量筛选时，
需由同一设备类型满足所有条件。在概览中，成功探测到零张 GPU 的节点计入已观测节点数；
缺少采集器的节点没有此次观测。未知的进程数返回 `null`。
进程分区的 `processCoverageComplete` 为真表示请求的设备类型或指定卡均有观测，且每个已报告的进程都有对应明细。

列表响应含 `asOf`、`data` 及 `page`，其中 `page` 提供 `total`、`returned` 和 `nextCursor`。
每页默认 10 条、最多 50 条，JSON 上限为 16 KiB。保持筛选条件一致，将 `nextCursor` 作为 `cursor`
可在两分钟内继续读取同一快照；刷新结果续页复用首次采集。空闲状态不代表资源已被预约。

## 配置

在 VS Code 设置中搜索 `NPU Monitor`：

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `mcp.enabled` | `false` | 启用当前工作区 MCP 服务 |
| `mcp.port` | `49160` | MCP 回环监听端口 |
| `sshConfigPath` | Remote - SSH 配置或自动检测 | 显式配置的 NPU Monitor 路径优先级最高；留空时先使用 `remote.SSH.configFile`，再按 Windows / WSL 规则自动检测 |
| `knownHostsPath` | SSH config 同目录及插件用户 `~/.ssh` | 联合读取现存 `known_hosts`；显式配置优先 |
| `sshExecutablePath` | 自动检测 | Windows OpenSSH 或 `/usr/bin/ssh` |
| `connectTimeoutSeconds` | `8` | SSH 连接超时 |
| `exporterProbeTimeoutSeconds` | `2` | 按顺序探测各 NPU-Exporter 候选地址的总时限 |
| `npuSmiTimeoutSeconds` | `10` | `npu-smi info` 超时 |
| `maxConcurrentHosts` | `8` | 每个 VS Code 窗口同时扫描的最大机器数 |
| `excludedHosts` | `[]` | 不显示、不扫描的 Host 别名 |
| `devContainers.enabled` | `true` | 启用容器监控 |
| `devContainers.timeoutSeconds` | `5` | 容器查询超时，不含 SSH 连接时间 |
| `containers.filterMode` | `devContainers` | `all` 全部容器、`devContainers` 或 `workspacePaths` 工作区筛选 |
| `containers.workspacePaths` | `[]` | 宿主机工作区目录，仅在 `workspacePaths` 模式生效 |
| `containers.workspaceFile` | 空 | 用于替代容器工作目录打开的 Workspace 文件名 |
| `pollIntervalSeconds` | `180` | 计算卡自动轮询周期，最小 10 秒 |
| `autoRefreshAllHosts` | `true` | 启动首轮扫描全部主机，之后定时刷新计算卡状态。关闭后只扫描已订阅主机 |
| `idleHistoryRetentionDays` | `7` | 逐卡历史在本地保留的天数，范围 1–30 |
| `idleScope` | `anyCard` | 要求同类型的全部卡或任一卡空闲 |
| `idleRequireNoProcesses` | `true` | 确认空闲时要求进程数为零 |
| `idleUtilizationThresholdPercent` | `1` | 空闲利用率上限 |
| `idleConsecutiveChecks` | `1` | 空闲提醒前连续满足次数 |

SSH 相关路径支持 `~`、`${env:NAME}` 和 Windows `%NAME%` 环境变量。WSL 读取 Windows
配置时会自动转换 NPU Monitor 和 Remote - SSH 设置中的 `C:\...` 路径。

在 `workspacePaths` 模式下，填写一个或多个**宿主机** Linux 绝对目录，匹配该目录
及其子目录，区分大小写，不展开 `~`、变量或通配符。空列表显示全部 Dev Container，
其他模式忽略已保存的路径。筛选修改立即作用于缓存数据。

```json
{
  "npuMonitor.containers.filterMode": "workspacePaths",
  "npuMonitor.containers.workspacePaths": ["/home/user", "/mnt/work/user"]
}
```

将 `containers.workspaceFile` 设置为 `vllm-ascend-dev.code-workspace` 之类的文件名，
可从每个已映射容器工作目录的根目录打开该文件；留空时仍打开工作目录。文件名必须以
`.code-workspace` 结尾且不能包含路径分隔符，不展开变量或通配符。扫描只检查该文件
是否为普通文件，不读取文件内容；配置的文件不存在时，打开操作会明确报错。

## 安全行为

- 始终启用 OpenSSH 主机密钥校验。
- 不自动接受新密钥，不修改用户的 SSH config、`known_hosts` 或密钥。
- 扫描使用 `BatchMode=yes`，不会弹出密码输入。
- 交互式 SSH 终端可以在终端中提示输入，但仍启用主机密钥校验并禁用主机密钥更新。
- 不采集容器环境变量和无关标签。
- 不把机器地址、用户名、SSH 配置或密钥打包进 VSIX。

## 开发相关

环境准备、项目结构、检查和发布流程见[开发指南](CONTRIBUTING.zh-CN.md)。
界面更新后，运行 `npm run docs:capture`
[刷新 README 动图和截图](CONTRIBUTING.zh-CN.md#刷新-readme-图片)。
