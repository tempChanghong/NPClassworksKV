# 作业删除与当日回收站

## 开放顺序

1. 所有 KV 实例先应用 `20261229000000_homework_trash` 迁移、更新 Prisma 客户端并部署支持回收站的版本。旧实例没有历史恢复限制，请勿在混布时开放。
2. `HOMEWORK_TRASH_ENABLED` 默认关闭。先在隔离环境设为 `true`，联验班笺原生登录、教师端和学生作业板。旧网页大屏应返回 410，见[退役与接管验收](browser-screen-retirement.md)。生产开放另行安排。大屏仅在 `GET /api/v2/classroom-screens/session` 返回 `publicationTrash: true` 时显示入口。教师端以同一开关控制的 `GET /api/v2/publications` 发布列表中的 `publicationTrash: true` 为准。
3. 回退时先关开关。保留迁移及新版 KV 处理回执、拦截旧版本重新附加目标、清理到期内容。关闭期间无法移入、列举或恢复，到期时间照常计算。还有待恢复项时应先通知教师。

## 调用

大屏使用现有设备凭证，前缀为 `/api/v2/classroom-screens/publications`。教师使用当前登录账号，前缀为 `/api/v2/publications`。以下均为相对路径，成功读取响应的 `data`。禁止缓存回收站响应。

| 操作 | 路径 | 参数 |
| --- | --- | --- |
| 移入 | POST `/:id/trash` | 原发布 ID 在路径，正文包含 `workspaceId`、`boardDate`（YYYY-MM-DD）、`subjectId`、`revision` 和 `clientRequestId` |
| 列举 | GET `/trash?workspaceId=…` | 按目标单独查，客户端可并合后按 `deletedAt` 降序排列，不按作业日期过滤 |
| 撤销或恢复 | POST `/trash/:trashId/restore` | `workspaceId`、`revision`（取条目的 `deletedRevision`）、`clientRequestId`，经人工核对后才可附加 `reviewToken` |
| 查回执 | GET `/trash-requests/:clientRequestId` | 原操作者及当前有效权限。原设备重新认证后仍须匹配绑定、学校、学期和行政班 |

写入也可用 `If-Match` 提供版本，优先于正文。请求号使用 UUID，每次新操作使用新号，同一操作重试必须保持载荷相同。回执包含 `action`、`clientRequestId`、`workspaceId`、`trashId`、`deletedRevision`、`publicationId`、`acceptedRevision`、`boardDate`、`subjectId` 和 `expiresAt`。恢复后以回执中的发布 ID 为准。

## 权限与可见性

- 仅处理当前有效学期内已发布的作业。每次指定一个教学空间，保留原作业日期。其他班继续看到原发布。删除最后一个目标时原发布保留无目标、无正文的占位记录，普通读取和历史入口不可访问。教师撤回、通知和本机草稿仍用原有流程。
- 大屏仅管理可追溯为该绑定自行录入、归属本班、未被教师编辑或认证的作业。拒绝多行政班共用的走班组。大屏只看到本绑定在当前范围移入的项目。有写入权的教师能看到该目标的回收项，操作还需通过原发布管理校验。走班范围或学科配置改变时重新核验。
- 当日回收站按服务端北京时间的删除日计算。23:59 删除明天的作业也只能恢复到今晚 24:00 之前。到点立即不可见、不可恢复。进程启动及每分钟分批补扫，擦除过期快照和专属修订正文，不清除其他班仍在用的历史、既有备份或断网客户端的缓存。保留无正文的审计、去重与回执记录。无永久删除或清空接口。

## 大屏分页

- 会话同时声明 `publicationTrashPages` 和 `trashWorkspaceIds` 时，使用 `GET publications/trash-page?limit=100&afterId=`。服务端按当前绑定重新解析独立可管理的班组，不接受客户端指定班组。旧版单班组接口继续返回数组。
- 合并列表按 ID 升序读取，沿用响应中的 `nextAfterId`，直到其为 null，再统一按删除时间倒序展示。每页检查 `workspaceIds` 和 `pageVersion`。班组范围变化应重新核实会话，不能拼接不同范围。
- 大屏作业板游标接口在多页时也返回 `pageVersion`。版本来自完整可见集合，同数量的替换和修订也能识别。版本变化时丢弃本次结果并从首页重试一次。单页作业板和旧版服务可不提供版本。

## 冲突与弱网

- 428 缺版本，409 `PUBLICATION_REVISION_CONFLICT` 要求刷新并重新选中。不得拿新版本自动重删。404 表示目标或该作用域的记录不可用。403 提示交由有权限的教师处理。
- 409 `HOMEWORK_TRASH_CONFLICT` 表示同日同班同科的发布集合、版本或原多班发布发生变化。按 `details.current` 的 ID 和版本重新加载并与回收项并排核对。用户可以取消，或明确选择单独恢复，后者使用新请求号和返回的 `details.reviewToken`。再次变化时重新核对。恢复始终保留现有作业，多目标拆分时为该班新建独立发布。相同内容触发 `DUPLICATE_ASSIGNMENT_SUSPECTED`，不可强行覆盖。
- 409 `HOMEWORK_ALREADY_RESTORED` 刷新列表，410 `HOMEWORK_TRASH_EXPIRED` 提示已到期。旧版编辑或历史恢复试图重新挂回移除的班级时返回 `HOMEWORK_TRASH_HISTORY`。独立发布新作业不受影响。
- 断网不排队删除。发出前保存请求号和范围，超时或重启先查回执。回执仅证明曾成功，不代表当前状态。未查到时也可能原请求尚在途，先刷新核对。相同号不同载荷返回 `HOMEWORK_TRASH_REQUEST_CONFLICT`。成功后作废旧刷新请求，重拉对应日期并更新本机缓存，空板也要写入。

集成测试见 `tests/homeworkTrash.integration.test.js`，已加入仓库数据库测试脚本。只在隔离测试库运行，测试会推进时间并执行全库过期补扫。
