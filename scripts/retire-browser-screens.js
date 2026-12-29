import {readFile} from "node:fs/promises";
import {parseArgs} from "node:util";
import {prisma} from "../utils/prisma.js";
import {previewBrowserScreens, releaseBrowserScreens} from "../services/browserScreenInventory.js";

try {
    const {values: {school, apply}} = parseArgs({options: {school: {type: "string"}, apply: {type: "string"}}});
    if (!school?.trim()) throw new Error("Missing school");
    const report = apply === undefined ? await previewBrowserScreens(prisma, school)
        : await releaseBrowserScreens(prisma, school, JSON.parse((await readFile(apply, "utf8")).replace(/^\uFEFF/, "")));
    console.log(JSON.stringify(report, null, 2));
    if (report.counts["transaction-failed"] || report.counts.changed) process.exitCode = 2;
} catch {
    console.error("无法核对学校、数据库连接或审批清单。用法：node scripts/retire-browser-screens.js --school SCHOOL_ID [--apply reviewed.json]");
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
