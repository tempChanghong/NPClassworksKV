import {isDevelopment} from "../utils/config.js";

const errorHandler = (err, req, res, next) => {
    // 判断响应是否已经发送
    if (res.headersSent) {
        return next(err);
    }
    // An invalid JSON body can be attached to a parser error before it reaches the router.
    const screenDuty = /\/screen-duty(?:[/?]|$)/.test(req.originalUrl ?? "");
    const homeworkSettings = /\/admin\/schools\/[^/]+\/homework-settings(?:[/?]|$)/.test(req.originalUrl ?? "");
    const sensitive = screenDuty || /\/teacher-allocation(?:[/?]|$)/.test(req.originalUrl ?? "");
    if (sensitive || homeworkSettings) console.error("Protected school operation failed", {name: err.name, status: err.statusCode ?? err.status});
    else console.error(err);

    try {
        if (isDevelopment && !sensitive && !homeworkSettings) {
            // 输出错误信息到控制台
            console.error("Error occurred:");
            console.error(err);
        }
        // 提取错误信息
        const statusCode = err.statusCode || err.status || 500;
        const controlled = typeof err.code === "string" && /^(TEACHER_|SCREEN_|SCHOOL_|AUTH_|HOMEWORK_SETTINGS_)/.test(err.code);
        const fallback = statusCode < 500 ? "请求格式无效" :
            homeworkSettings ? "学校作业录入设置暂不可用" : screenDuty ? "大屏管理服务暂不可用" : "教师分配服务暂不可用";
        const message = (sensitive || homeworkSettings) && !controlled ? fallback : err.message || "服务器错误";
        const details = !sensitive && (!homeworkSettings || controlled) && err.details || null;
        const code = err.code || undefined;

        // 返回统一格式的错误响应
        return res.status(statusCode).json({
            success: false,
            message: message,
            code: code,
            details: details,
            error:
                sensitive || homeworkSettings || process.env.NODE_ENV === "production"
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
