import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const projectName = `npclassworks-integration-${process.pid}`;
const composeFile = fileURLToPath(new URL("../docker-compose.integration.yml", import.meta.url));
const prismaCli = fileURLToPath(new URL("../node_modules/prisma/build/index.js", import.meta.url));
const port = process.env.INTEGRATION_POSTGRES_PORT || "55433";
const user = process.env.INTEGRATION_POSTGRES_USER || "npclassworks_test";
const password = process.env.INTEGRATION_POSTGRES_PASSWORD || "npclassworks_test_only";
const database = process.env.INTEGRATION_POSTGRES_DB || "npclassworks_test";
const databaseUrl = `postgresql://${user}:${password}@127.0.0.1:${port}/${database}?schema=public`;
const composeArgs = ["compose", "--project-name", projectName, "-f", composeFile];

function run(command, args, env = process.env, {allowFailure = false} = {}) {
    const result = spawnSync(command, args, {stdio: "inherit", env});
    if (result.error && !allowFailure) throw result.error;
    if ((result.status ?? 1) !== 0 && !allowFailure) {
        throw new Error(`${command} ${args.join(" ")} 执行失败（${result.status}）`);
    }
    return result.status ?? 1;
}

const testEnv = {
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: databaseUrl,
    RUN_DATABASE_TESTS: "true",
    INTEGRATION_COMPOSE_PROJECT: projectName,
    BOOTSTRAP_SETUP_KEY: "integration-bootstrap-key-at-least-32-characters",
};

try {
    run("docker", [...composeArgs, "up", "-d", "--wait", "--wait-timeout", "60"]);
    run(process.execPath, [prismaCli, "migrate", "deploy"], testEnv);
    run(process.execPath, [
        "--test",
        "--test-concurrency=1",
        "tests/npepDatabase.integration.test.js",
        "tests/npepClassroomActionPolicy.integration.test.js",
        "tests/npepExamWorkbench.integration.test.js",
        "tests/npepStudyRecords.integration.test.js",
        "tests/readinessDatabase.integration.test.js",
        ...(process.argv.includes('--npep') ? [] : ["tests/managementDatabase.integration.test.js",
        "tests/classRosterDatabase.integration.test.js",
        "tests/reviewBoundariesDatabase.integration.test.js",
        "tests/organizationConsistencyDatabase.integration.test.js",
        "tests/operationalDatabase.integration.test.js",
        "tests/notificationDeliveryDatabase.integration.test.js",
        "tests/scheduledNoticePublisherDatabase.integration.test.js",
        "tests/publicationActionDatabase.integration.test.js",
        "tests/teacherHistoryDatabase.integration.test.js",
        "tests/studentFeedDatabase.integration.test.js",
        "tests/publicationWeekDatabase.integration.test.js",
        "tests/schoolManagementOverview.integration.test.js",
        "tests/currentTeachingAssignments.integration.test.js",
        "tests/currentCourseGroups.integration.test.js",
        "tests/termPreparation.integration.test.js",
        "tests/scopedTermClasses.integration.test.js",
        "tests/termActivation.integration.test.js",
        "tests/termScreenPlacement.integration.test.js",
        "tests/gradeTeachingPlans.integration.test.js",
        "tests/wholeClassRules.integration.test.js",
        "tests/npepSchoolStudyManagement.test.js",
        "tests/studyDisplayHomework.integration.test.js",
        "tests/deviceFieldActions.integration.test.js",
        "tests/schoolOrganizationImport.test.js",
        "tests/schoolTeacherAllocation.test.js",
        "tests/schoolStaffConfiguration.integration.test.js",
        "tests/classroomScreenManagement.integration.test.js",
        "tests/currentStaffResponsibilities.integration.test.js",
        "tests/currentSubjectSetup.integration.test.js",
        "tests/schoolSubjectCatalog.integration.test.js",
        "tests/schoolHomeworkSettings.integration.test.js",
        "tests/schoolTeacherAccounts.integration.test.js",
        "tests/homeworkTrash.integration.test.js",
        "tests/publicationIdempotencyDatabase.integration.test.js",
        "tests/teacherPublicationIdempotencyDatabase.integration.test.js",
        "tests/screenOriginalReceiptDatabase.integration.test.js",
        "tests/screenEditReceiptDatabase.integration.test.js",
        "tests/sessionRevocationDatabase.integration.test.js",
        "tests/accountSessionDatabase.integration.test.js",
        "tests/publicationRevisionCleanupDatabase.integration.test.js",
        "tests/backupRestoreDatabase.integration.test.js"]),
    ], testEnv);
    if (!process.argv.includes('--npep')) {
        // These scenarios start with an empty instance and exercise singleton setup or transfer state.
        const suites = [
            ['npclassworks_test_migration', 'tests/schoolMigrationDatabase.integration.test.js'],
            ['npclassworks_test_workspace_setup', 'tests/workspaceAssignmentDatabase.integration.test.js'],
        ];
        for (const [name, suite] of suites) {
            run('docker', [...composeArgs, 'exec', '-T', 'postgres', 'createdb', '-U', user, name]);
            const url = new URL(testEnv.DATABASE_URL);
            url.pathname = `/${name}`;
            const isolatedEnv = {...testEnv, DATABASE_URL: url.href};
            run(process.execPath, [prismaCli, 'migrate', 'deploy'], isolatedEnv);
            run(process.execPath, ['--test', suite], isolatedEnv);
        }
    }
    console.log("真实 PostgreSQL 集成测试通过。");
} finally {
    run("docker", [...composeArgs, "down", "--volumes", "--remove-orphans"], process.env, {allowFailure: true});
}
