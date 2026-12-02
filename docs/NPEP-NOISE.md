# N4.2 噪音监测接口

2026-10-01 已接入 [N4.3b–c 学校排程](NPEP-NOISE-SCHEDULES.md)：独立 0.7 管理、设备下发、执行回传和本次恢复；本地模拟闭环通过，未部署。下文仍描述独立的 0.6 手动监测。

协议版本 0.6，JSON 契约在 `domain/npep/noise.schema.json`，与桌面仓库副本统一测试比对。

| 接口（共同前缀 `/api/v2/npep`） | 身份／用途 |
| --- | --- |
| `GET /screen/noise` | 大屏凭据，查询自身绑定设备的提供方、状态与最近报告 |
| `POST /screen/noise/commands` | 大屏凭据，提交有期限的 START／STOP |
| `POST /device/noise-exchange` | NPEP 设备凭据，上报实际状态、命令回执和统计，取待执行命令 |
| `GET /schools/:schoolId/devices/:id/noise` | 学校管理员，查看有权限设备的报告 |

开始请求不等于已采集。命令绑定 Host 实例、修订号和会话，30 秒到期；状态 15 秒过期。报告以会话 ID 去重，重传不同内容拒绝。设备行锁串行化每设备事务。大屏凭据由具体 `screenBindingId` 映射，不能通过请求自选其他设备。

`NpepNoiseDevice` 保存最多 64 条命令和最近 200 份／30 天报告，供设备历史和旧服务读取。带有已确认班级归属的自习报告同时写入 `NpepStudyReport`，按原设备和会话编号去重。归档按接收时间保留 30 天，设备换绑或旧凭据清理后仍按原学校、学期和班级查询。超过每设备 4096 份在保报告时拒绝新增自习片段，原报告重试仍可确认。维护任务也清理离线设备的超期报告。报告只含统计。

自习记录列表显示同一窗口的实际片段数。分组详情最多返回 300 个片段，超限沿用 `truncated`，已知原设备和会话编号可直接查询单条。迁移仅回填仍在保留期且具备原归属的旧报告，沿用原接收时间，兼容聚合仍保留。服务回滚到旧版时，旧服务可读最近 200 份聚合报告，完整版记录在恢复新版后可读。

本地迁移：`node --env-file=deploy/.env.debug node_modules/prisma/build/index.js migrate deploy`。不要重新运行调试数据初始化来代替迁移。本次已应用到本机 `classworks_debug`，没有触碰生产环境。

统一测试位于相邻 NPEduTools 仓库 `scripts/test-npep-noise.ps1 -Browser -Database`；原生 PostgreSQL 测试使用临时集群、模拟音频，结束清理。完整任务卡：`NPEduTools/docs/archive/npep/N4.2-NOISE-TAKEOVER.md`。代码未推送或部署。
