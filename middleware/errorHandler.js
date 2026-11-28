import {isDevelopment} from "../utils/config.js";

const errorHandler = (err, req, res, next) => {
    // 判断响应是否已经发送
    if (res.headersSent) {
        return next(err);
    }
    // An invalid JSON body can be attached to a parser error before it reaches the router.
    const screenDuty = /\/screen-duty(?:[/?]|$)/.test(req.originalUrl ?? "");
    const homeworkSettings = /\/admin\/schools\/[^/]+\/homework-settings(?:[/?]|$)/.test(req.originalUrl ?? "");
    const schoolSetup = /\/api\/v2\/(?:admin\/(?:organization\/import|schools\/[^/]+\/migration)|setup\/(?:session|initialize|desktop-complete|migration|organization\/import))(?:[/?]|$)/
        .test(req.originalUrl ?? "");
    const accountCredentials = /\/admin\/schools\/[^/]+\/(?:profile|management-accounts|local-admins|local-accounts|local-teachers)(?:[/?]|$)|\/accounts\/(?:oauth\/desktop|local\/(?:bootstrap|login|change-pin|recover-owner))(?:[/?]|$)/
        .test(req.originalUrl ?? "");
    const sensitive = screenDuty || /\/teacher-allocation(?:[/?]|$)/.test(req.originalUrl ?? "");
    const protectError = sensitive || homeworkSettings || accountCredentials || schoolSetup;
    if (protectError) console.error("Protected school operation failed", {name: err.name, status: err.statusCode ?? err.status});
    else console.error(err);

    try {
        if (isDevelopment && !protectError) {
            // 输出错误信息到控制台
            console.error("Error occurred:");
            console.error(err);
        }
        // 提取错误信息
        const statusCode = err.statusCode || err.status || 500;
        const controlled = typeof err.code === "string" && /^(TEACHER_|SCREEN_|SCHOOL_|AUTH_|HOMEWORK_SETTINGS_)/.test(err.code);
        const accountError = statusCode < 500 && typeof err.code === "string" && /^(?:MANAGEMENT_|LOCAL_|OWNER_SUCCESSOR_|LAST_SCHOOL_OWNER$|CURRENT_PIN_|INVALID_(?:MANAGEMENT_|LOCAL_|TEACHER_PIN$|ACCOUNT_NAME$|RECOVERY_KEY$)|CANNOT_DISABLE_SELF$|EXTERNAL_CREDENTIAL_UNMANAGED$|ORGANIZATION_VERSION_CONFLICT$|EXPECTED_UPDATED_AT_INVALID$|SHARED_TEACHER_PASSWORD_)/.test(err.code);
        const setupError = statusCode < 500 && typeof err.code === "string" && /^(?:SETUP_|MIGRATION_|INVALID_BOOTSTRAP_KEY$|BOOTSTRAP_SCHOOL_CODE_MISMATCH$|LOCAL_BOOTSTRAP_REQUIRED$|ACCOUNT_REQUIRED$|SHARED_TEACHER_PASSWORD_)/.test(err.code);
        const archiveReview = (statusCode === 428 && ["ARCHIVED_ORGANIZATION_REVIEW_REQUIRED", "ARCHIVED_TEACHER_ACCESS_REVIEW_REQUIRED"].includes(err.code)) ||
            statusCode === 409 && ["ARCHIVED_INVITATION_TERM_CHANGED", "ARCHIVED_INVITATION_CLAIMED", "ARCHIVED_INVITATION_CHANGED"].includes(err.code) ||
            statusCode === 404 && err.code === "WORKSPACE_INVITATION_NOT_FOUND" ||
            statusCode === 409 && err.code === "ORGANIZATION_TERM_STATUS_CHANGE";
        const safeError = controlled || accountCredentials && accountError || schoolSetup && setupError || archiveReview;
        const fallback = statusCode < 500 ? "请求格式无效" :
            accountCredentials ? "学校账号服务暂不可用" : schoolSetup ? "学校初始化或组织导入暂不可用" :
                homeworkSettings ? "学校作业录入设置暂不可用" : screenDuty ? "大屏管理服务暂不可用" : "教师分配服务暂不可用";
        const message = protectError && !safeError ? fallback : err.message || "服务器错误";
        const details = !sensitive && ((!homeworkSettings && !accountCredentials && !schoolSetup) || safeError) && err.details || null;
        const code = err.code || undefined;

        // 返回统一格式的错误响应
        return res.status(statusCode).json({
            success: false,
            message: message,
            code: code,
            details: details,
            error:
                protectError || process.env.NODE_ENV === "production"
                    ? undefined
                    : {
                        stack: err.stack,
                        originalError: err.originalError
                            ? err.originalError.message
                            : null,
                    },
        });
    } catch (handlerError) {
        // 处理器本身出错的兜底方案
        console.error("Error in error handler:", handlerError);

        // 确保能返回响应
        return res.status(500).json({
            success: false,
            message: "服务器错误",
            details: "服务器处理错误时出现问题",
        });
    }
};

export default errorHandler;
