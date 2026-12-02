import "./utils/instrumentation.js";
// import createError from "http-errors";
import express from "express";
import {existsSync, readdirSync} from "node:fs";
import {dirname, join} from "path";
import {fileURLToPath} from "url";
// import cookieParser from "cookie-parser";
import logger from "morgan";
import bodyParser from "body-parser";
import errorHandler from "./middleware/errorHandler.js";
import errors from "./utils/errors.js";
import packageJson from "./package.json" with {type: "json"};

import accountsRouter from "./routes/accounts.js";
import academicCatalogRouter from "./routes/v2/academic-catalog.js";
import academicAdminRouter from "./routes/v2/academic-admin.js";
import academicMeRouter from "./routes/v2/academic-me.js";
import publicationsRouter from "./routes/v2/publications.js";
import classroomScreensRouter from "./routes/v2/classroom-screens.js";
import setupRouter from "./routes/v2/setup.js";
import npepRouter from "./routes/v2/npep.js";
import operationsRouter from "./routes/v2/operations.js";
import {register, httpMetrics} from "./utils/metrics.js";
import {prisma} from "./utils/prisma.js";
import cors from "cors";
import {createHttpCorsOptions} from "./utils/corsConfig.js";
import {metricsAuth} from "./middleware/metricsAuth.js";

var app = express();
app.use(httpMetrics);

if (process.env.TRUST_PROXY) {
    const parsedTrustProxy = Number.parseInt(process.env.TRUST_PROXY, 10);
    app.set("trust proxy", Number.isNaN(parsedTrustProxy) ? process.env.TRUST_PROXY : parsedTrustProxy);
}

const httpCorsOptions = createHttpCorsOptions();
app.options("/{*path}", cors(httpCorsOptions));
app.use(cors(httpCorsOptions));
app.disable("x-powered-by");

// 获取当前文件的目录路径
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function bundledMigrations() {
    const directory = new URL("./prisma/migrations/", import.meta.url);
    try {
        return readdirSync(directory, {withFileTypes: true})
            .filter(entry => entry.isDirectory() && existsSync(join(fileURLToPath(directory), entry.name, "migration.sql")))
            .map(entry => entry.name);
    } catch {
        return [];
    }
}
const requiredMigrations = bundledMigrations();

async function databaseReady() {
    if (!requiredMigrations.length) return false;
    return prisma.$transaction(async tx => {
        // DDL or a busy pool must fail within the deployment probe's 3-second window.
        await tx.$executeRaw`SET LOCAL statement_timeout = '1200ms'`;
        const [schema] = await tx.$queryRaw`
            SELECT count(DISTINCT migration_name) FILTER (WHERE finished_at IS NOT NULL)::int AS "appliedCount",
                count(*) FILTER (WHERE finished_at IS NULL) = 0 AS "noPending",
                to_regclass('"InstanceSetup"') IS NOT NULL AND to_regclass('"School"') IS NOT NULL
                    AND to_regclass('"Workspace"') IS NOT NULL AND to_regclass('"Publication"') IS NOT NULL
                    AND to_regclass('"NpepDevice"') IS NOT NULL AND to_regclass('"NpepStudyReport"') IS NOT NULL
                    AND to_regclass('"NpepStudyHomeworkSnapshot"') IS NOT NULL AS "corePresent"
            FROM "_prisma_migrations"
            WHERE rolled_back_at IS NULL AND migration_name = ANY (${requiredMigrations}::text[])`;
        return schema.appliedCount === requiredMigrations.length && schema.noPending && schema.corePresent;
    }, {maxWait: 750, timeout: 1750});
}

// view engine setup
app.set("views", join(__dirname, "views"));
app.set("view engine", "ejs");
// NPEP has stricter parsing and deliberately bypasses generic access/error logs.
app.use("/api/v2/npep", npepRouter);
app.use("/api/v2/ops", operationsRouter);
app.use(bodyParser.urlencoded({extended: true}));
// 组织与教师批量配置会携带较大的 JSON 文档；保留明确上限，避免使用 Express 默认的 100 KB。
app.use(bodyParser.json({limit: "2mb"}));
logger.token("url", req => {
    const url = req.originalUrl ?? req.url;
    return /\/accounts\/oauth\/(?:migration\/|[^/]+\/callback(?:\?|$))|\/migration\/reauth\//.test(url)
        ? url.split("?")[0].replace(/(\/migration\/reauth\/|\/oauth\/migration\/)[^/]+$/, "$1[request]") : url;
});
app.use(logger("dev"));
app.use(express.urlencoded({extended: false}));
// app.use(cookieParser());
app.use(express.static(join(__dirname, "public")));

// 添加请求超时处理中间件
app.use((req, res, next) => {
    // 设置默认请求超时时间为30秒
    const timeout = 30000;

    // 设置超时回调
    const timeoutCallback = () => {
        const timeoutError = errors.createError(408, "请求处理超时");
        next(timeoutError);
    };

    // 设置超时
    req.setTimeout(timeout, timeoutCallback);

    // 监听响应完成事件
    res.on("finish", () => {
        // 如果响应已经完成，清除超时处理
        req.setTimeout(0, timeoutCallback);
    });

    next();
});
app.get("/", (req, res) => {
    res.render("index.ejs");
});
app.get("/check", (req, res) => {
    res.json({
        status: "success",
        message: "Classworks KV is running",
        version: packageJson.version,
        codename: packageJson.codename,
        codenameZh: packageJson.codenameZh,
        time: new Date().getTime(),
    });
});

// A newer database can retain additive migrations after reverting the app.
// Require this release's completed migrations and representative business tables.
app.get("/ready", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
        if (await databaseReady()) {
            return res.json({
                status: "success",
                message: "Classworks KV is ready",
                version: packageJson.version,
                codename: packageJson.codename,
                codenameZh: packageJson.codenameZh,
                time: Date.now(),
            });
        }
    } catch { /* Keep database and migration details private. */ }
    return res.status(503).json({status: "error", message: "Database is unavailable or its schema is not ready", time: Date.now()});
});

// Prometheus metrics endpoint with token auth
app.get("/metrics", metricsAuth, async (req, res) => {
    try {
        res.set("Content-Type", register.contentType);
        res.end(await register.metrics());
    } catch (err) {
        res.status(500).end(err.message);
    }
});

// Mount the Accounts router with API rate limiting
app.use("/accounts", accountsRouter);

// NPClassworks academic and publication APIs.
app.use("/api/v2/catalog", academicCatalogRouter);
app.use("/api/v2/setup", setupRouter);
app.use("/api/v2/admin", academicAdminRouter);
app.use("/api/v2/me", academicMeRouter);
app.use("/api/v2/publications", publicationsRouter);
app.use("/api/v2/classroom-screens", classroomScreensRouter);

// 兜底404路由 - 处理所有未匹配的路由
app.use((req, res, next) => {
    const notFoundError = errors.createError(404, `找不到路径: ${req.path}`);
    next(notFoundError);
});

// 全局错误处理中间件
app.use(errorHandler);

export default app;
