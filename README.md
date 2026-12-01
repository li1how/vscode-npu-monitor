# NPU Monitor for VS Code

English | [简体中文](README.zh-CN.md)

Monitor accelerators (Ascend NPUs and NVIDIA GPUs) and Docker containers across multiple SSH hosts from VS Code.
The extension supports native Windows and WSL OpenSSH, with Chinese and English
interfaces that follow the VS Code language setting.

## Features

Browse hosts from your SSH configuration, find idle cards, subscribe to idle
notifications, and attach to running containers. Ascend monitoring uses
NPU-Exporter `/metrics` with a fallback to `npu-smi info`. NVIDIA monitoring
uses `nvidia-smi -q -x`.

![Browse hosts, filter for idle NPUs and find a host outside the active filter](media/host-search-and-filter.gif)

The animation and screenshots use synthetic data.

## Requirements

- VS Code 1.100 or later.
- Windows OpenSSH Client or `/usr/bin/ssh` in WSL.
- Passwordless access to the hosts configured in the SSH configuration file.
- For Ascend NPU monitoring: `npu-smi` or an accessible NPU-Exporter on the remote host.
- For NVIDIA GPU monitoring: the NVIDIA driver and `nvidia-smi` on the remote host.
- For container monitoring: Docker access for the remote SSH user; no local Docker required.
- To open containers: Dev Containers and Remote - SSH installed in local VS Code.

## Build and Install

Build from source with Node.js 24 LTS (`npm run vsix` includes all checks):

```bash
npm ci
npm run vsix
code --install-extension release/vscode-npu-monitor-0.3.0.vsix
```

The same VSIX can be installed in either a local Windows Extension Host or a
WSL Extension Host. For a WSL workspace, select **Install in WSL** in VS Code.

## Usage

Open **NPU Monitor** in the Activity Bar. Host discovery reads literal `Host`
aliases from the selected SSH file. Wildcards can supply defaults. Discovery
skips `Include` files and `Match` sections.

If the file becomes unreadable, scans pause and cached results are marked stale.
The next scan reloads the file. An excluded host stays hidden even if subscribed.
Removing the exclusion restores its subscription.

| When | Hosts | Data collected |
| --- | --- | --- |
| Window startup | All by default | Accelerators, then containers if enabled |
| Periodic scan | All by default | Accelerators |
| Manual scan | All, one or selected hosts | Accelerators, then containers if enabled |
| Subscribe (bell icon) | The selected host | Accelerators, then containers if enabled |

Subscribed hosts can send idle notifications. Turn off `autoRefreshAllHosts`
to limit startup and periodic scans to those hosts. Use the title-bar refresh
icon for **Scan All Hosts**, including hosts hidden by a filter. A host's refresh
icon scans just that host. The view and MCP share the window's host concurrency limit.

Expand a host for card metrics and containers. Hover over the host for each
accelerator type's status, source and collection time. A failed scan retains
that category's last successful data. An accelerator snapshot becomes stale
after twice the polling interval. Containers have independent scan status and
no time-based expiry.

![Expanded Ascend NPU and NVIDIA GPU hosts with per-card metrics and containers](media/monitoring.png)

- **Host actions.** Right-click to open an SSH terminal or window, or copy the
  connection information for one or several selected hosts.
- **Container actions.** By default the list shows Dev Containers. Use the new-window
  icon to attach to a running container. Remote - SSH must use the same configuration
  and aliases. The copy icon copies a summary. The context menu also offers full
  information. Both copy actions support multiple selections.

### Finding and organizing hosts

- **Find Host** searches all aliases, addresses and local notes. Selecting a
  hidden result clears the filter and reveals the host.
- **Favorite Hosts** pins hosts to the top of ordinary lists. **Edit Host Note**
  saves a note for a single host. Favorites and notes are stored per SSH
  configuration path and alias in the current extension environment.
- **Filter Hosts** offers favorites, subscriptions, idle NPUs or GPUs, device
  errors and stale device data. The header shows visible and total host counts.
  **Clear Host Filter** restores the full list. Search and filters read the cache.
- Idle filters require at least one confirmed idle card of the chosen type,
  independently of the notification setting `idleScope`. Hosts are ranked by
  longest continuous idle time, then idle card count, then natural host name.
  A `?` means the current idle count is unknown.

### Idle history

Select the history icon beside the host's bell for per-card timelines, newest
day first. Green means idle, yellow busy, stripes mixed, and gray unknown.
Continuous idle time requires matching, current observations. A failed or
overdue scan breaks continuity. If a complete scan confirms a card has disappeared,
its last observation ages out according to `idleHistoryRetentionDays`. A returning
card starts a new idle period. Changing the utilization threshold or process rule
starts a new history.

A missing process table leaves the process count unknown. A GPU in MIG mode
shows available metrics and is excluded from confirmed idle counts. A GPU
fault marks the host's GPU status unhealthy even if another card is idle.

![Per-card history with idle, busy, mixed and unknown observations](media/idle-history.png)

### MCP access

Enable MCP from the status row at the top of NPU Monitor. MCP clients can
read cached hosts and containers, or explicitly refresh selected hosts. The service
uses an authenticated loopback endpoint (default port `49160`) and stops with the window.
Only one window can listen on a given port; clients should run in the same environment.

Choose **Copy MCP Configuration…** from the MCP status menu:

- **General Connection Information** copies the server name, URL and Authorization
  header. Select Streamable HTTP in your client and enter the copied values.
- **Claude Code Add Command** copies a command to register `npu-monitor` in your
  Claude Code user configuration. Running it may leave the token in shell history.
- **Codex Configuration (TOML)** copies a snippet for your user `~/.codex/config.toml`.
  If `[mcp_servers.npu-monitor]` already exists, update that entry. The snippet
  contains the token in plaintext, so keep it in your personal configuration.

| Tool | Data |
| --- | --- |
| `get_overview` | Resource totals, model distribution and observation coverage |
| `query_hosts` | Filtered host summaries; searches aliases, addresses, notes and visible container metadata |
| `inspect_host` | One host section: `summary`, `devices`, `processes`, `containers`, `container` or `connection` |
| `get_history` | Per-device statistics for the last 24 hours by default; `mode: "buckets"` returns time buckets |
| `refresh_hosts` | Refresh up to 20 hosts. Use `devices` (default) for accelerators, `containers` for containers, or `all` for accelerators and enabled container collection |

Use `query_hosts` to find hosts with at least two confirmed idle NPUs.

```json
{"deviceType": "npu", "minIdleCards": 2, "sort": "idleDuration", "limit": 3}
```

Queries read the cache and respect the configured container filter. Accelerator
queries cover both types by default. Host filters for model, state and idle
capacity must match the same device type. In the overview, a successful scan
that finds zero GPUs counts as an observed host. A missing collector supplies
no observation. Unknown process counts are `null`. In the processes section,
`processCoverageComplete` requires observations for the requested sources or cards
and a detail row for each reported process.

List responses include `asOf`, `data` and `page` with `total`, `returned` and
`nextCursor`. The default page size is 10, the maximum is 50, and the JSON
budget is 16 KiB. Pass `nextCursor` as `cursor` with the same filters to read
the same snapshot for up to two minutes. Refresh continuation pages reuse
the original results. Cached idle status does not reserve resources.

## Configuration

Search for `NPU Monitor` in VS Code settings:

| Setting | Default | Description |
| --- | --- | --- |
| `mcp.enabled` | `false` | Enable MCP in this workspace |
| `mcp.port` | `49160` | Loopback MCP port |
| `sshConfigPath` | Remote - SSH config or auto-detected | Explicit NPU Monitor paths have highest priority; when empty, `remote.SSH.configFile` is used before Windows / WSL auto-detection |
| `knownHostsPath` | SSH config directory and extension user's `~/.ssh` | Read existing `known_hosts` files together; explicit paths take precedence |
| `sshExecutablePath` | Auto-detected | Windows OpenSSH or `/usr/bin/ssh` |
| `connectTimeoutSeconds` | `8` | SSH connection timeout |
| `exporterProbeTimeoutSeconds` | `2` | Total time to probe NPU-Exporter candidates in order |
| `npuSmiTimeoutSeconds` | `10` | `npu-smi info` timeout |
| `maxConcurrentHosts` | `8` | Maximum hosts scanned concurrently per VS Code window |
| `excludedHosts` | `[]` | Host aliases that are hidden and never scanned |
| `devContainers.enabled` | `true` | Enable container monitoring |
| `devContainers.timeoutSeconds` | `5` | Container query timeout, excluding SSH connection time |
| `containers.filterMode` | `devContainers` | Show `all` Docker containers, `devContainers`, or filter by `workspacePaths` |
| `containers.workspacePaths` | `[]` | Host workspace directories used only in `workspacePaths` mode |
| `containers.workspaceFile` | Empty | Workspace file name to open instead of the mapped container workspace folder |
| `pollIntervalSeconds` | `180` | Automatic accelerator polling interval, minimum 10 seconds |
| `autoRefreshAllHosts` | `true` | Scan all hosts at startup, then poll accelerator status. Disabling this limits startup and polling to subscribed hosts |
| `idleHistoryRetentionDays` | `7` | Local per-card history retention, 1–30 days |
| `idleScope` | `anyCard` | Require all cards or any card of the same device type to be idle |
| `idleRequireNoProcesses` | `true` | Require a confirmed process count of zero when determining idle state |
| `idleUtilizationThresholdPercent` | `1` | Maximum utilization considered idle |
| `idleConsecutiveChecks` | `1` | Consecutive idle checks required before notification |

SSH-related paths support `~`, `${env:NAME}`, and Windows `%NAME%` environment variables.
When WSL reads a Windows configuration, Windows paths such as `C:\...` are
converted automatically for both NPU Monitor and Remote - SSH settings.

In `workspacePaths` mode, set one or more absolute Linux directories on the
**host**. Paths match the directory and its descendants, are case-sensitive, and
do not expand `~`, variables, or wildcards. An empty list shows all Dev Containers;
the other modes ignore saved paths. Filter changes apply immediately to cached data.

```json
{
  "npuMonitor.containers.filterMode": "workspacePaths",
  "npuMonitor.containers.workspacePaths": ["/home/user", "/mnt/work/user"]
}
```

Set `containers.workspaceFile` to a file name such as
`vllm-ascend-dev.code-workspace` to open that file from the root of every mapped
container workspace. Leave it empty to keep opening the workspace folder. The name
must end in `.code-workspace` and cannot contain path separators; variables and
wildcards are not expanded. Scans only check whether the file is a regular file and
do not read its contents. Opening reports an error if the configured file is missing.

## Security

- OpenSSH host key verification is always enabled.
- The extension never accepts new host keys automatically or modifies
  SSH config, `known_hosts`, or keys.
- Scans use `BatchMode=yes` to prevent password prompts.
- Interactive SSH terminals may prompt inside the terminal, but still keep host
  key verification enabled and disable host key updates.
- Container environment variables and unrelated labels are not collected.
- Machine addresses, usernames, SSH configurations, and keys are never bundled
  into the VSIX.

## Development

See the [development guide](CONTRIBUTING.md) for setup, project structure, checks
and releases. Run `npm run docs:capture` to
[refresh the README animation and screenshots](CONTRIBUTING.md#refresh-readme-images).
