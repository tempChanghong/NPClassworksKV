# 单台 NPEduTools 的课后升级

NPEP 0.18 仅管理已有有效绑定的单台 NPEduTools。学校管理端发送纳管邀请，教室端现场同意后，学校才可批准一个发行版本。上课、自习、录课和保存状态由教室 Host 在执行前检查。撤销设备绑定、换班或变更部署身份会使原纳管授权失效。

## 部署端准备发行目录

应用数据库迁移，设置 `NPEP_UPDATE_CATALOG_FILE` 为 KV 进程可读的绝对文件路径。两个 Compose 部署可使用已有的持久卷路径 `/var/lib/npclassworks-npep/updates.json`。空值允许查看纳管状态。以 UTF-8 保存 JSON 对象，顶层只有 `releases` 数组，每个版本唯一。

| 字段 | 内容 |
|---|---|
| `version` | 四段规范版本，例如 `1.1.10.0`。每段为 0 至 65535 的十进制整数。 |
| `url` | 发行方签名 ZIP 的 HTTPS 下载地址。 |
| `sha256` | ZIP 文件的 SHA-256，64 个小写十六进制字符。 |
| `sizeBytes` | 同一 ZIP 文件的确切字节数，最大为 4 GiB。 |

目录必须包含设备目前运行的版本和目标版本。KV 在批准时保存两条发行记录，之后的目录修改只影响新批准的任务。NPDownloader 按任务核对长度、摘要和发行签名。

## 审批和回执

- 管理 API 为 `/api/v2/npep/schools/{schoolId}/devices/{deviceId}/software-update`。GET 返回纳管状态、最近观察版本、可选版本和任务。POST 接受 `ENROLL`、`APPROVE`、`CANCEL`，均要求当前策略版本与独立请求 ID。只有 `APPROVE` 包含 `targetVersion`。安装已开始时无法撤销任务。
- 设备使用 `POST /api/v2/npep/device/software-update/exchange`。会话、绑定、请求、顺序号及当前运行版本均由 KV 核对。现场同意对应当前学校的邀请 ID。设备应在本次 `INSTALLING` 回执获得当前任务的确认后再启动安装器，收到超时或冲突时重新核对。
- KV 需要两份证据才能记录 `SUCCEEDED`。首先，同一任务的安装器必须明确报告完成（`AWAITING_RESTART` 且 `reason` 为 null）。其次，新的有效 Host 会话必须报告目标版本，并与可识别的 N1 版本相符。完成回执可在重启前或重启后送达。仅获得安装占用或仅发现版本升级时，任务继续等待证据；明确的失败或回滚回执优先记录为 `FAILED`。
