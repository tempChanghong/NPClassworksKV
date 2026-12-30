# NPClassworksKV 27H1P · Distortion!!（失真）

预览版 1.3.11-p.1，包含教师发布分页、学生作业摘要、按班级恢复作业、班笺通知回执及网页大屏退役。

1. 按[配对规则](deployment-version-pairing.md)检查双方 compatibilityEpoch 均为 2，记录实际提交和升级前备份。
2. 核对 20261229000000_homework_trash 和 20261230000000_banjian_notice_delivery 迁移，更新 Prisma 客户端。检查所有实例就绪、班笺原生登录与通知收到和展示回执。
3. 原版回收站默认关闭。后续版本的[作业回收站](homework-trash.md)常开，升级时先完成所有 KV 实例更新。按删除时间计算，北京时间次日零点到期。恢复遇到版本冲突时刷新后重新核对。
4. 旧网页大屏接口返回 410。部署不会自动解除设备绑定。按[退役说明](browser-screen-retirement.md)清点并保护原生登录设备和原浏览器待核对内容。

回退前核对未恢复项，确保目标版本仍能使用回收站。保留迁移及兼容的清理与回执能力。
