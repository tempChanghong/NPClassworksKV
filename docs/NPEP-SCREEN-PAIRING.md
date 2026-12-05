# 班级大屏预授权配对

学校管理员预先开放某个有效班级大屏的网页配对；大屏网页用自己的登录凭据生成 8 位、10 分钟有效的一次性码。NPEduTools 输入后端地址和码后读取固定归属，在本机确认，管理员不必同时在线。旧桌面创建码／管理员批准流程继续支持。

学校也可提前设置班级管理口令，让教室在 NPEduTools 内直接接入。口令在本班共用，每台大屏分别开放接入。学校互联配对与软件维护纳管分别授权。

NPEduConsole 通过 NPEP 0.16 的 `GET /api/v2/npep/schools/:schoolId/class-management/:bindingId` 读取口令配置状态、班级归属和预授权状态。向同一路径提交时，`expectedRevision` 核对班级口令版本，`expectedClassId`、`expectedBindingRevision` 和 `expectedPairingRevision` 一起核对所选班级、大屏绑定和预授权版本。首次接入再传 `requireUnpaired: true`，让 KV 在写入事务内确认该屏仍空闲。已有口令时传 `secret: null` 即可只改变这台大屏的开关。发生冲突应刷新并重新核对。较早的客户端可以沿用原请求，较早的 KV 不返回这两项大屏版本。

新增迁移：`20261002000000_npep_screen_pairing`。已有大屏的 `npepPairingEnabled` 默认 false；已有配对的 `approvalSource` 默认 ADMIN。先正常应用迁移并重新生成 Prisma，再升级三端；现有设备无需重新配对。

接口前缀 `/api/v2/npep`，协议 `0.1`：

| 接口 | 身份 |
| --- | --- |
| GET `/schools/:schoolId/pairing-access` | 学校管理员账号 |
| POST `/schools/:schoolId/screen-bindings/:bindingId/pairing-access` | 学校管理员；requestId、enabled、expectedRevision |
| POST `/schools/:schoolId/pairing-access/preview` | 学校管理员；requestId、termId、targetType（SCHOOL／GRADE）、targetId（全校为 null）、enabled |
| POST `/schools/:schoolId/pairing-access/batch` | 学校管理员；同预览请求，加 previewDigest |
| GET `/screen/pairing` | `X-Classworks-Screen-Token`；读取自己的授权与占用状态 |
| POST `/screen/pairing` | 同上；requestId；返回 userCode、expiresAt、state |
| POST `/pairings/claim` | 未配对桌面；原 createPairing 字段加 userCode；归属由码决定 |

兑换形成 SCREEN 来源的 APPROVED 申请。创建响应沿用 PENDING 结构供桌面持久化；后续配对查询返回 APPROVED 和固定归属；确认沿用原接口。长期秘密仍由桌面产生，服务器存哈希。码、批准和确认在实际 SQL 事务中检查学校、绑定、授权版本、登录凭据版本和实例代际。响应丢失可使用同一请求 ID 与候选恢复；生成新码会取消旧的未兑换码。

关闭预授权使未完成网页申请失效。现有设备可由管理员通过 revoke 撤销。重置网页大屏凭据会使未确认的网页配对失效。普通接入遇到已占用的大屏时返回 `BINDING_OCCUPIED`。需要换机时使用下方的专用申请流程。

批量实现：`services/npepPairingBatch.js`。范围限定指定 ACTIVE 学期的现有启用大屏及启用行政班；年级校验属于该学期，全校包括未分年级班级。排除停用项，未来新建大屏仍默认未开放。预览显示数量及前 50 台，不截断实际提交范围。

预览摘要覆盖实例、作用范围／操作、名单、绑定／班级归属及授权／登录凭据版本。提交事务按学校 → 学期 → 班级 → 大屏的顺序锁定并重建摘要，变化则返回 409 PREAUTHORIZATION_CHANGED，整批回滚。仅变化项递增授权版本并取消 READY 码，已兑换未确认申请由版本检查失效；无需修改项保留码与版本，现有设备授权不变。审计动作为 SCREEN_PAIRING_BATCH_ENABLED／DISABLED，以请求 ID 为 objectId。沿用既有迁移，无新增表。

批量不保存可恢复的请求结果；成功回执丢失后，旧摘要可能失效，调用方先刷新再预览，不自动重发。短码及单次配对的原有幂等恢复另行保留。学校管理员会话、权限及学期状态在提交时重新验证。

实现入口：`services/npepScreenPairing.js`、`services/npepService.js`、`routes/v2/npep.js`。过期码由已有定时维护有界清理。字段和模型对应 `prisma/schema.prisma`，不要手工修改生成的 Prisma 客户端。

测试：`node scripts/run-native-npep-tests.js` 创建独立原生 PostgreSQL，应用迁移，运行真实 HTTP 与 .NET 跨端验收，结束清理。新增配对用例在 `tests/helpers/screenPairingDatabase.js`；不会访问 classworks_debug，也不使用 Docker。2026-10-02 批量扩展后：42 项通过，含管理员退出后确认、竞态兑换、过期／替换码、授权撤销、登录轮换、占用保护及真实 .NET 重启上报撤销。

批量真实数据库用例在 `tests/helpers/pairingBatchDatabase.js`，覆盖年级／学期范围、名单及版本变化、并发提交、无改动码保留、未完成申请失效、已有设备保留、账号权限和超过 50 台范围。

原生 runner 已加入升级阶段：先在独立临时集群应用本次配对迁移之前的迁移链，通过原生 SQL 写合成旧设备／旧申请；再应用新迁移，运行 `tests/npepPairingUpgrade.integration.test.js`，通过后才运行原 42 项验收。升级包含 5 个子用例（加父用例共 6 项）：原数据与凭据不变、旧凭据会话上报、已批准申请确认、旧待审批码继续审批确认、新屏默认未开放及迁移重跑。不会执行旧程序二进制，也不读取调试／生产库。

三仓联合 CI 位于桌面仓库 `.github/workflows/npep-pairing.yml`，使用完整的桌面／网页／后端 SHA 运行同一验证入口；说明见桌面 `docs/iterations/NPEP-PAIRING-AUTOMATION-20261002.md`。本次没有修改现有生产部署工作流。

当前只完成本地实现和自动验收；没有执行生产部署或现场设备配对。

## 在当前学期登记首台原生大屏

学校管理员可调用协议 `0.16` 的 `POST /api/v2/npep/schools/:schoolId/classes/:classId/first-screen`。请求体包含 `requestId` 和 `termId`，成功响应返回 `schoolId`、`termId`、`classId` 与 `screenBindingId`。只允许为没有任何大屏记录的启用行政班登记。含停用记录时返回 `FIRST_SCREEN_EXISTS`，由管理员核对原记录。

首次登记返回 HTTP 201，并在学校审计中写入 `FIRST_CLASSROOM_SCREEN_PREPARED`。同一账号重试相同请求可得到 HTTP 200 和原大屏 ID。该屏已停用或转班后，原请求返回 `BINDING_CHANGED`。登记复用已有的管理请求表。管理员随后通过 `class-management/:bindingId` 检查并单独开放班级口令接入。浏览器账号和 PIN 仍由网页大屏账号流程管理。

## 教室端定位班级和大屏

`GET /api/v2/npep/admission/catalog` 返回快速列表。`truncated` 表示还有未列出的大屏，`supportsLookup: true` 表示可精确查找。快速列表同时受 200 项及传输体积限制。

`POST /api/v2/npep/admission/catalog/lookup` 使用协议 `0.16`。未配对的设备提交 `requestId`、刚核对的 `serverInstanceId` 与 `deploymentEpoch`，以及 `schoolQuery` 和 `classQuery`。每个条件接受完整名称或代码。返回当前启用学期、行政班与大屏的公开选项及学校、班级代码，每页最多 24 项。若 `nextCursor` 有值，保留原查询条件并在下次请求的 `after` 中传入该值。目录读取共用每个来源 IP 每分钟 30 次的限额。配对和预授权仍经各自的接口核验。

## 为已占用的大屏换机

新机选择目标大屏，用原有班级管理口令提交换机申请。KV 记录当时占用该屏的设备、归属和预授权版本。申请从提交起有效 24 小时，方便学校管理员稍后处理。管理员核对新旧设备后可以批准或拒绝。批准后，旧机仍可正常上报。新机在现场确认时，KV 在同一事务中停用旧机凭据和会话、登记新机，并关闭仍指向同一旧机的其他申请。写入失败会回滚整次交接。

以下路径相对于 `/api/v2/npep`，使用协议 `0.16`。表中管理路径的前缀为 `/schools/:schoolId/screen-bindings/:bindingId/replacements`。

| 操作 | 方法与路径 | 调用约定 |
| --- | --- | --- |
| 提交换机申请 | POST `/pairings/replacement` | 与班级口令接入使用同一请求体。现场明确选择换机后提交。相同请求可恢复申请。 |
| 查看该屏换机进度 | GET 管理路径 | 学校管理员会话。`items` 列出该屏有效的待审核和已批准申请，每屏最多 32 份。`latestHandover` 返回当前绑定版本下最近一次交接和首报进度，重新打开 Console 也能查询。 |
| 批准或拒绝 | POST 管理路径加 `/:id/approve` 或 `/:id/reject` | 传 `requestId`、所见的 `expectedDeviceId` 和 `expectedBindingRevision`。同一账号用相同请求重试可查询该申请的当前状态。 |
| 查看处理结果 | GET 管理路径加 `/:id` | 返回 `progress`、新机 `deviceId` 及 `firstReportedAt`，可区分待审核、待现场确认、待新机首报、已上报、已取消及已过期。 |

候选端沿用协议 `0.1` 的配对查询、取消与确认接口。确认前 KV 再核对审批会话、原设备、班级口令版本、大屏接入开关和绑定版本。确认响应丢失时在申请有效期内使用相同请求及候选凭据重试，即可取回原登记结果。新机成功上报一次后，即使重启会话，首报时间仍可查询。已交接的记录按到期日起保留 90 天，过期配对密钥哈希按原策略清除。

部署此能力时先应用迁移 `20261121010000_npep_screen_replacement`。数据库约束会拒绝旧版服务用普通审批覆盖换机目标，或用普通激活写入绕过交接。先前的接入与设备凭据继续有效。
# 大屏现场操作策略（0.16）

学校有效 OWNER/ADMIN 通过 `/api/v2/npep/schools/:schoolId/classroom-action-policy` 查看启用学期目录与范围，按原学期和年级或行政班预览后发布。GET `/scope/:termId/:scopeKind/:scopeId` 取有效策略及当前设备证据，POST `/preview` 取提交证明，POST 基址提交，GET `/receipts/:receiptId` 按原账号只读查回。策略状态与回执在同一学校锁内复核并提交。部署须应用 `20261124020000_npep_classroom_action_policy`。

GET `/history-usb` 按原学校列出仍有效、但原学期或范围已不能通过当前目录办理的登记。历史范围只允许按原学期、范围类型、范围 ID 和钥匙编号预览并撤销，不要求本校有启用学期。保留原学期、班级和政策状态。原设备仍沿用旧策略时，须等有效绑定同步后再核对应用状态。

已认证的 `/device/school-management` 可附 `actionPolicy`。`source` 为 `LEGACY`、`GRADE` 或 `CLASS`，发布序号为 `revision`。在 v1/v2，`actions` 在 `LEGACY` 时为 `null`。其它来源含 `stopScheduledMonitoring` 与 `exitBackground`。各项有 `mode`（`ALLOW`、`VERIFY`、`DENY`）及 `factor`（验证时为 `CLASS_PASSWORD`、`USB`、`ANY` 或 `ALL`，其余模式为 `null`）。仅附 `X-NPEP-Classroom-Action-Policy: 2` 可取得 v2 策略及可选的 `switchClassroomMode`。

`policyId` 标识实际班级、策略来源、对应协议中的动作设置及适用钥匙集合。未配置课堂模式时，两代投影的编号相同。配置后，v1 继续收到两项，v2 收到实际课堂模式规则。后台按原绑定保存最后有效策略。同一内容在恢复继承时可能重现，此时管理员仍需核对最新生效修订。

`usbKeys` 最多 64 支，班级及年级登记范围各 32 支。下发仅含钥匙编号、实物标识摘要和随机凭证摘要。Console 物理介质根目录的 `NPEduTools.classroom-key.json` 含 `schemaVersion: 1`、`keyId` 及 32 字节随机值的无填充 base64url `secret`。数据接口仅接收摘要。撤销后原编号不可重新启用，找回时须用同校原盘凭证证明后显式换发。

`/device/school-management/receipt` 可在原设备、原会话及递增的序号下附 `actionPolicyReceipt`，包含实际接收的策略 `schemaVersion`（1 至 5 或 7）、已应用的 `revision` 与 `policyId`、`error`。没有已应用版本时两个值均为 `null`。逐屏核对使用当前会话中的回执、该班最新生效修订及策略编号。明确配置的课堂模式至少需要 v2 回执，手动自习需要 v4，手动录课需要 v5，自习班笺需要 v7。设备回执确认策略已应用，具体课堂动作由教室端判定。

学校管理员可用 GET `/schools/:schoolId/classroom-credential-progress/:requestId` 按原账号核对口令轮换和 U 盘挂失。绑定、设备或原范围变化返回 `REBOUND`。原绑定凭据到期时返回 0.16 的 `WAITING`，并附可选原因 `screens[].reason: CREDENTIAL_EXPIRED`。凭据到期前已确认应用的原回执可保留 `observedAt` 作为历史观测。设备有心跳史但现已失联，且没有新鲜回执时，返回 `WAITING` 和 `DEVICE_OFFLINE`。未升级的 Console 按原状态与观测时间显示。

班级可送 `classActionOverrides` 逐项预览并发布。需要列出该版本支持的项目，`null` 跟随年级，`{rule}` 为班级自定，支持沿用教室原行为的项目可用 `{rule:null}`。既有整套班级设置中的三项仍逐项视为本班自定。旧管理端可查看其不能编辑的范围。

教室端可同时发送 `X-NPEP-Classroom-Action-Policy: 2` 和 `X-NPEP-Classroom-Action-Inheritance: 1` 协商 v3，单独发 `X-NPEP-Classroom-Action-Policy: 3` 也可。v3 的有效 `actions` 总有三项，未设规则的值为 `null`。可无损表示的 v1/v2 策略沿用原编号。旧版无法表示某一停场或退出项沿用原行为时，该项在兼容投影中暂为 `DENY`，并使用不同策略编号。完整策略的应用以满足所需版本和实际策略编号的当前回执为准，v3 回报接收的版本为 3。

在原 v3 请求头之外追加 `X-NPEP-Manual-Study-Policy: 1` 协商 v4，`actions` 新增 `startManualStudy`。这是发起手动自习的规则，支持原有验证因素。以前的班级记录保留已有三项，第四项跟随年级。第四项的本班自定同样可用 `{rule:null}` 沿用教室原行为。旧 Host 继续接收原三项的策略投影和适用钥匙。第四项实际需要 U 盘时，新 Host 使用同一适用范围，旧投影的编号和钥匙列表保持。第四项沿用原行为时，v4 保留旧版可表达的策略编号。

在 v4 请求头之外追加 `X-NPEP-Manual-Recording-Policy: 1` 协商 v5，`actions` 新增 `startManualRecording`。发起手动录课使用已有的验证因素。原班级记录保留各项设置，新项默认跟随年级，也可用 `{rule:null}` 固定沿用教室端原行为。v1–v4 Host 继续按自身支持范围接收策略和适用钥匙。手动录课沿用原行为时，v5 保留 v4 可表达的策略编号。

目录的 `supportsStudyBanjianPolicy` 表示支持自习内的「打开班笺」。在 v5 请求头之外追加 `X-NPEP-Study-Banjian-Policy: 1` 协商 v7。设备 `actions` 增加 `openStudyBanjian`，Console 范围同时保留 v6 的卸载设置。作业窗口默认免密，学校可在年级配置 `ALLOW`、`VERIFY` 配合现有 `CLASS_PASSWORD`，或 `DENY`。班级的 `null` 跟随年级，`{rule:null}` 将本班固定为默认免密。年级未配置的动作保持 `null`。具备班级规则或年级规则的屏幕须有对应的 v7 回执才能确认，旧投影保留其支持的原策略。该项沿用已有策略存储与发布流程。
