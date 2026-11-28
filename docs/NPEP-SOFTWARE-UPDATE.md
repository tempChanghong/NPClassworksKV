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

- Console 的单屏试点预检使用同一个管理 GET。`pilotEvidence.checkedAt` 是学校服务的核对时间。`observedVersionValidUntil` 仅在同一有效 Host 会话最近 60 秒内有相符的 N1 和维护版本上报时给出。缺字段、证据已过期或无法读取学校服务时，版本只能作为历史参考。目录条目只证明学校配置了该版本，本机安装、下载验签与恢复另行核实。

- 管理 API 为 `/api/v2/npep/schools/{schoolId}/devices/{deviceId}/software-update`。GET 返回纳管状态、最近观察版本、可选版本和任务。POST 接受 `ENROLL`、`WITHDRAW_INVITATION`、`APPROVE`、`CANCEL`，均要求当前修订号 `expectedRevision` 与独立请求 ID。`APPROVE` 另传 `targetVersion`，`CANCEL` 用于取消尚未开始安装的升级任务。
- 邀请发错大屏时，管理员可在教室确认前撤回。管理端读取到 `canWithdrawInvitation: true` 后，使用同一快照的 `enrollmentId` 和修订号提交 `WITHDRAW_INVITATION`。撤回生效后状态为 `UNMANAGED`，原配对和任务记录保留。大屏离线也可撤回。重新邀请会生成新的邀请 ID，旧的现场确认会收到 `UPDATE_ENROLLMENT_CHANGED`。
- 撤回与现场同意使用同一事务锁，先提交的操作生效。管理端遇到 `REVISION_CONFLICT` 或 `UPDATE_ENROLLMENT_CHANGED` 时重新读取状态。如果已纳管，显示当前结果；如已换发邀请，由管理员核对新邀请后决定是否撤回。
- 管理视图的 `invitationLastExchangeAt` 记录本次待确认邀请存续期间最近一次有效的终端维护上报时间。它不能证明老师已看到邀请。旧数据、尚无本次上报、或邀请已结束时为 `null`。普通设备心跳和以往的版本上报仍按原用途显示。较早的 KV 不提供这两个邀请字段。
- 设备使用 `POST /api/v2/npep/device/software-update/exchange`。会话、绑定、请求、顺序号及当前运行版本均由 KV 核对。现场同意对应当前学校的邀请 ID。设备应在本次 `INSTALLING` 回执获得当前任务的确认后再启动安装器，收到超时或冲突时重新核对。
- KV 需要两份证据才能记录 `SUCCEEDED`。首先，同一任务的安装器必须明确报告完成（`AWAITING_RESTART` 且 `reason` 为 null）。其次，新的有效 Host 会话必须报告目标版本，并与可识别的 N1 版本相符。完成回执可在重启前或重启后送达。仅获得安装占用或仅发现版本升级时，任务继续等待证据；明确的失败或回滚回执优先记录为 `FAILED`。
- 回退后，学校管理视图的 `plan.previousVersion` 给出本次批准时的原版本。收到同一任务的回退回执后，KV 还要收到更高代次的新 Host 会话的 N1 状态。该状态与维护请求的运行版本都须匹配原版本。满足条件时，`plan.rollbackConfirmedAt` 记录首次确认的服务器时间，任务仍为 `FAILED`。设备回包和学校管理视图都提供 `observedVersion` 和 `lastSeenAt`，用于单独核对最近观测。
- 现场恢复有时晚于第一次失败回执。设备视图的 `plan.canReportRollback` 表示该任务可补报本地恢复结果。同一任务只能用明确的回退结果补充「需恢复」「回退失败」或「程序启动失败」。管理视图的 `plan.failureBeforeRollback` 此时保留原失败原因和服务器时间。旧任务缺少原安装进程标识时，确认时间为空。新客户端读取较早的 KV 时也按尚无运行确认证据展示。
