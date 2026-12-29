# 网页大屏退役与按校释放

范围仅限原 NPClassworks 网页大屏。学生、教师、学校管理员、班笺和 NPEduTools 设备授权分别保留。安装、构建和数据库迁移都不会触发解绑。

## 班笺与旧网页的区别

班笺使用原生登录和大屏令牌。新版发送 `User-Agent: Banjian`，旧版可不带此头。代理须保留 `X-Classworks-Screen-Token`、`If-Match`、`X-Classworks-Publication-Terminality` 和浏览器原有的 `Origin`、`Sec-Fetch-*`、`User-Agent`。不要统一补写、删除或改写来源头。客户端名称仅用于识别请求，不能代替登录校验。班笺收到 `410 BROWSER_SCREEN_RETIRED` 时先检查代理，勿清空本地资料或直接解绑。

管理端 `nativeScreenLoginAt` 取自与当前绑定快照一致的原生登录审计。登录不产生网页心跳，也不能证明 NPEduTools 已上报。原生登录不再设置 `firstWebLoginAt` 和 `webLoginCredentialVersion`，保留旧值。缺少证据或配对代次变化后按清点结果人工复核。班笺不接管网页远程命令。

## 班笺通知回执

先应用 `20261230000000_banjian_notice_delivery` 并更新 Prisma 客户端，再部署 KV、教师端和班笺。核对作业相关迁移及开关，通知不依赖回收站开关。用原生会话验证 `feed` 返回 `banjianNoticeDelivery: true`，缺少该字段的旧 KV 不触发上报。回退时保留表，旧客户端可继续读通知。

班笺向 `POST /api/v2/classroom-screens/notification-deliveries/banjian` 发送 `items`，每项只含 `publicationId`、`revision`、`displayed`。仅在当前绑定、目标范围和有效版本均匹配时记入。按绑定和通知保留当前版本的首次收到和首次展示时间，均取服务器接收时间。新版重新统计，迟到的旧版本不能覆盖新版。班笺不提交手动确认。历史网页回执和 NPEduTools 设备记录各自独立。

在教师端核对通知前后台切换、改版和断网恢复。标题或正文在班笺前台可见才计展示，不代表个人已读。未收到回执不能据此判定离线。班笺回执属于运行记录，现有跨校迁移包不含此表。

## 上线前

1. 确认学校、部署环境、授权操作人和数据库备份。先在隔离环境测试同版本班笺与 Web。用 `node --test tests/browserScreenRetirement.test.js` 可运行模拟回归。安装 PostgreSQL 后可用 `node scripts/run-native-npep-tests.js --skip-desktop --screen-retirement` 验证隔离库的并发释放和班笺兼容请求。
2. 先升级全部 KV 实例并排空旧连接。旧网页的大屏登录、旧凭据、心跳与 NPEP 大屏请求应返回 410，Socket.IO 忽略浏览器大屏凭据。核对代理保留浏览器来源、Fetch Metadata 和 User-Agent，且没有为班笺注入浏览器头。核对原班笺的登录、会话、通知、回执、作业、恢复及 NPEduTools 配对。任一不符先暂停。
3. 再更新 Web。确认旧书签、缓存、临时退出、断网启动和跨标签页的行为。请关闭旧版本网页，勿清理原浏览器存储。本轮兼容已发行班笺，登录仍走原接口。来源过滤用于区别普通浏览器流量，不能证明软件身份。无来源请求仍须通过原有凭据校验。保留此兼容路径直到学校完成原生客户端换代并验证独立登录方式。
4. 在原浏览器访问作业板，有待核对作业时点「核对并导出」。没有提示时可访问 `/?recover=local`。原学校代码、大屏账号、PIN 和本机标识必须匹配，核验只返回绑定 ID。记录由浏览器本地导出，不会上传、自动重发或删除。与班笺逐条核实是否已提交，核对请求编号，妥善保管文件。存在损坏、无归属、错误账号或遗失设备时暂停该项。凭据轮换后不能继续用原浏览器核验。

## 只读预演

使用已核对的目标 KV 运行环境，在仓库外的受控目录保存报告。每次只选一所学校。参数使用内部学校 ID。

```powershell
node scripts/retire-browser-screens.js --school SCHOOL_ID > preview.json
```

| 状态 | 含义与处理 |
| --- | --- |
| unbound | 无设备占用 |
| protected | 当前凭据有原生兼容登录记录。保留 |
| review | 证据不足或可能为原生。包括旧班笺、仅有历史心跳、只有指纹提示及未能核实的旧设备。保留并逐项核对 |
| browser | 当前绑定代次有原浏览器的核验记录，未命中原生保护。须经学校现场复核 |

`firstWebLoginAt`、`webLoginCredentialVersion`、格式提示和心跳不能单独证明来源。预演不含 PIN、凭据或原始指纹。按 ID 对照学校台账，记录操作人与复核依据。核验记录只证明使用了匹配的账号、PIN 与设备标识，不能替代现场确认。已锁定的账号标记为 `locked`，按原策略等待解锁。缺少可验证证据的账号保持待核查。

## 单校分批执行

复制预演结果，保留原学校 ID 和本批选中的行。仅对学校已确认属于旧网页、且已逐项核完草稿和待提交作业的 browser 行添加布尔字段 `confirmedBrowser` 和 `workReviewed`，两者均须为 true。不得修改状态、版本或快照。先验证单台，再扩大批次。

```powershell
node scripts/retire-browser-screens.js --school SCHOOL_ID --apply reviewed.json > result.json
node scripts/retire-browser-screens.js --school SCHOOL_ID > after.json
```

每行独立事务加锁，复核学校、设备、原始凭据、班级、配对代次和来源。释放仅清理当前占用与运行状态、轮换凭据并记审计。保留账号、PIN、锁定计数、班级、历史作业及 NPEduTools 配对。结果按 released、not-approved、missing-or-released、changed 和 transaction-failed 统计。退出码 1 表示输入或运行异常，2 表示有变化或事务失败，须复查清单。中断后重新预演并核对审计事件 SCREEN_BROWSER_RELEASE，已释放或新登录的记录不会再被旧清单修改。

逐台验证原班笺不掉线、目标班笺能登录、旧网页不能重占。再次核对待查、未处理及失败数量。若有异常，立即停止后续批次并保留 KV 拦截。按审计记录由学校管理员协助受影响设备重新登录，必要时重新签发凭据，禁止恢复旧令牌。不要用历史整库备份覆盖新作业。
