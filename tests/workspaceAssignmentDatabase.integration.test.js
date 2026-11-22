import assert from "node:assert/strict";
import {withAccountRequest} from "../utils/accountRequestContext.js";
import {readFileSync} from "node:fs";
import test from "node:test";

const shouldRun = process.env.RUN_DATABASE_TESTS === "true";

test("local school login and pending OAuth assignments work together", {skip: !shouldRun}, async (t) => {
    // The board's default day is Shanghai's calendar, including UTC's previous day.
    // Pin both the published fixtures and feed clock so CI does not depend on wall time.
    const feedNow = new Date("2026-09-01T17:00:00.000Z");
    t.mock.timers.enable({apis: ["Date"], now: feedNow});
    const fixtureBoardDate = "2026-09-02";
    const fixturePublishAt = new Date(feedNow.getTime() - 1000).toISOString();
    process.env.BOOTSTRAP_SETUP_KEY = "phase5d-bootstrap-key-that-is-long-enough";
    const [
        {prisma},
        {cloneAcademicTerm, importOrganization, setAcademicTermStatus},
        assignmentService,
        localAccountService,
        workspaceService,
        schoolMembershipService,
        staffResponsibilityService,
        publicationService,
        classroomScreenService,
        classroomToolsService,
        revisionCleanupService,
        teachingRelationshipService,
    ] = await Promise.all([
        import("../utils/prisma.js"),
        import("../services/organizationAdminService.js"),
        import("../services/workspaceAssignmentImportService.js"),
        import("../services/localAccountService.js"),
        import("../services/workspaceMembershipService.js"),
        import("../services/schoolMembershipService.js"),
        import("../services/staffResponsibilityService.js"),
        import("../services/publicationService.js"),
        import("../services/classroomScreenService.js"),
        import("../services/classroomToolsService.js"),
        import("../services/publicationRevisionCleanupService.js"),
        import("../services/teachingRelationshipService.js"),
    ]);
    const organization = JSON.parse(readFileSync(
        new URL("../config/examples/newfires-high-school-organization.example.json", import.meta.url),
        "utf8",
    ));
    organization.school.code = "PHASE5C-TEST";
    organization.school.name = "Phase 5C Test School";

    try {
        const ownerLogin = await localAccountService.bootstrapLocalAdministrator({
            setupKey: process.env.BOOTSTRAP_SETUP_KEY,
            schoolCode: organization.school.code,
            username: "admin",
            name: "系统管理员",
            pin: "260100",
        });
        const imported = await importOrganization({
            accountId: ownerLogin.account.id,
            document: organization,
            dryRun: false,
        });
        assert.equal(imported.imported, true);

        const localTeacherImport = await localAccountService.importLocalTeachers({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            termId: imported.result.term.id,
            document: {
                assignments: [{
                    username: "wangls",
                    name: "王老师",
                    pin: "260101",
                    role: "TEACHER",
                    workspaceCodes: ["G2-C1", "G2-PHY-A1"],
                }],
            },
            dryRun: false,
        });
        assert.deepEqual(localTeacherImport.result, {createdAccounts: 1, memberships: 2});

        const secondAdmin = await localAccountService.createLocalAdministrator({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            username: "backup-admin",
            name: "备用管理员",
            pin: "260102",
            role: "ADMIN",
        });
        assert.equal(secondAdmin.role, "ADMIN");
        const adminWorkspaceScope = {accountId: secondAdmin.account.id, termId: imported.result.term.id};
        assert.deepEqual(await workspaceService.listMyWorkspaces(adminWorkspaceScope), [],
            "the new role does not extend access before a verified login");
        const secondAdminLogin = await localAccountService.loginLocalAccount({
            schoolCode: organization.school.code,
            username: "backup-admin",
            password: "260102",
        });
        const {verifyAccessToken} = await import("../utils/tokenManager.js");
        const [ownerTeachingWorkspaces, adminTeachingWorkspaces] = await Promise.all([
            workspaceService.listMyWorkspaces({
                accountId: ownerLogin.account.id,
                termId: imported.result.term.id,
            }),
            withAccountRequest(verifyAccessToken(secondAdminLogin.accessToken),
                () => workspaceService.listMyWorkspaces(adminWorkspaceScope)),
        ]);
        const expectedWorkspaceIds = (await prisma.workspace.findMany({
            where: {termId: imported.result.term.id, isActive: true}, select: {id: true},
        })).map(item => item.id).sort();
        assert.ok(expectedWorkspaceIds.length > 0);
        assert.deepEqual(ownerTeachingWorkspaces.map(item => item.workspace.id).sort(), expectedWorkspaceIds);
        assert.deepEqual(adminTeachingWorkspaces.map(item => item.workspace.id).sort(), expectedWorkspaceIds);
        assert.ok(adminTeachingWorkspaces.every((item) =>
            item.role === "OWNER" && item.schoolManagerDerived === true));
        const responsibilityOverview = await staffResponsibilityService.getStaffResponsibilityOverview({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            termId: imported.result.term.id,
        });
        assert.equal(
            responsibilityOverview.people.find((item) => item.account.id === ownerLogin.account.id)?.schoolRole,
            "OWNER",
        );
        assert.equal(
            responsibilityOverview.people.find((item) => item.account.id === secondAdmin.account.id)?.schoolRole,
            "ADMIN",
        );
        assert.equal((await localAccountService.listSchoolLocalAccounts({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
        })).length, 3);

        await localAccountService.changeOwnLocalPin({
            accountId: secondAdminLogin.account.id,
            currentPin: "260102",
            newPin: "260103",
        });
        await assert.rejects(
            localAccountService.loginLocalAccount({
                schoolCode: organization.school.code,
                username: "backup-admin",
                password: "260102",
            }),
            (error) => error.code === "LOCAL_LOGIN_FAILED",
        );
        await localAccountService.loginLocalAccount({
            schoolCode: organization.school.code,
            username: "backup-admin",
            password: "260103",
        });

        const teacherLogin = await localAccountService.loginLocalAccount({
            schoolCode: organization.school.code,
            username: "WangLS",
            password: "260101",
        });
        assert.equal(teacherLogin.account.name, "王老师");
        await localAccountService.updateManagedLocalAccount({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            accountId: teacherLogin.account.id,
            pin: "260199",
        });
        await assert.rejects(
            localAccountService.loginLocalAccount({
                schoolCode: organization.school.code,
                username: "wangls",
                password: "260101",
            }),
            (error) => error.code === "LOCAL_LOGIN_FAILED",
        );
        await localAccountService.loginLocalAccount({
            schoolCode: organization.school.code,
            username: "wangls",
            password: "260199",
        });
        await assert.rejects(
            localAccountService.loginLocalAccount({
                schoolCode: organization.school.code,
                username: "unknown",
                password: "000000",
            }),
            (error) => error.code === "LOCAL_LOGIN_FAILED",
        );
        const teacherWorkspaces = await workspaceService.listMyWorkspaces({accountId: teacherLogin.account.id});
        assert.equal(teacherWorkspaces.length, 2);
        const classOneWorkspace = teacherWorkspaces.find(({workspace}) => workspace.code === "G2-C1").workspace;
        const physics = await prisma.subject.findUnique({
            where: {
                schoolId_code: {
                    schoolId: imported.result.school.id,
                    code: "PHY",
                },
            },
        });
        const chinese = await prisma.subject.findUnique({
            where: {
                schoolId_code: {
                    schoolId: imported.result.school.id,
                    code: "CHN",
                },
            },
        });
        const physicsA1Workspace = await prisma.workspace.findUnique({
            where: {termId_code: {termId: imported.result.term.id, code: "G2-PHY-A1"}},
        });
        await teachingRelationshipService.upsertTeachingAssignmentBatch({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            input: {
                accountId: teacherLogin.account.id,
                subjectId: physics.id,
                workspaceIds: [classOneWorkspace.id, physicsA1Workspace.id],
                position: "PRIMARY",
            },
        });
        const emptyFeed = await publicationService.listPublishedFeed({
            workspaceIds: [classOneWorkspace.id],
            now: feedNow,
        });
        assert.deepEqual(emptyFeed.items, []);
        assert.equal(emptyFeed.nextTransitionAt, null);
        const teacherPublication = await publicationService.createPublication({
            accountId: teacherLogin.account.id,
            input: {
                type: "ASSIGNMENT",
                status: "PUBLISHED",
                priority: "NORMAL",
                subjectId: physics.id,
                title: "数据库集成测试作业",
                content: "验证教师列表与学生 feed",
                boardDate: fixtureBoardDate,
                publishAt: fixturePublishAt,
                targetWorkspaceIds: [classOneWorkspace.id],
            },
        });
        const teacherPublications = await publicationService.listPublications({
            accountId: teacherLogin.account.id,
        });
        assert.equal(teacherPublications.items.length, 1);
        const populatedFeed = await publicationService.listPublishedFeed({
            workspaceIds: [classOneWorkspace.id],
            now: feedNow,
        });
        assert.equal(populatedFeed.items.length, 1);
        assert.equal(populatedFeed.items[0].title, "数据库集成测试作业");
        assert.equal(teacherPublication.isCertified, true);
        const historicalFeed = await publicationService.listPublishedFeed({
            workspaceIds: [classOneWorkspace.id],
            boardDate: "1999-01-01",
            now: feedNow,
        });
        assert.equal(historicalFeed.items.length, 0);
        assert.equal((await publicationService.listPublicationRevisions({
            accountId: teacherLogin.account.id,
            publicationId: teacherPublication.id,
        })).length, 1);

        const classOneScreen = await classroomScreenService.bindClassroomScreen({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            administrativeClassId: classOneWorkspace.id,
            deviceFingerprint: "phase6-class-one-screen",
            name: "高二1班测试一体机",
        });
        const authenticatedClassOneScreen = await classroomScreenService.authenticateClassroomScreen(
            classOneScreen.token,
        );
        const chineseScreenPublication = await publicationService.createScreenPublication({
            screenBinding: authenticatedClassOneScreen,
            input: {
                subjectId: chinese.id,
                content: "语文教师以外的任课教师不应看到此项",
                boardDate: fixtureBoardDate,
                publishAt: fixturePublishAt,
                targetWorkspaceIds: [classOneWorkspace.id],
            },
        });
        assert.equal((await publicationService.listActionRequiredPublications({
            accountId: teacherLogin.account.id,
        })).summary.total, 0);
        await assert.rejects(
            publicationService.certifyPublication({
                accountId: teacherLogin.account.id,
                publicationId: chineseScreenPublication.id,
                expectedRevision: chineseScreenPublication.revision,
            }),
            (error) => error.code === "PUBLICATION_CERTIFY_FORBIDDEN",
        );
        await publicationService.certifyPublication({
            accountId: ownerLogin.account.id,
            publicationId: chineseScreenPublication.id,
            expectedRevision: chineseScreenPublication.revision,
        });

        // Choose a real walking-physics source class from the imported fixture.
        // The example now teaches physics in G2-C3's administrative class.
        const walkingClassCode = organization.courseGroups.find(group => group.code === "G2-PHY-A1")
            .sourceClasses.find(code => code !== "G2-C1" && code !== "G2-C4"
                && organization.administrativeClasses.find(item => item.code === code)?.subjectRules.PHY === "COURSE_GROUP");
        assert.ok(walkingClassCode);
        const walkingClassWorkspace = await prisma.workspace.findUnique({
            where: {termId_code: {termId: imported.result.term.id, code: walkingClassCode}},
        });
        const classFourWorkspace = await prisma.workspace.findUnique({
            where: {termId_code: {termId: imported.result.term.id, code: "G2-C4"}},
        });
        const unrelatedPhysicsWorkspace = await prisma.workspace.create({
            data: {
                termId: imported.result.term.id,
                gradeId: walkingClassWorkspace.gradeId,
                subjectId: physics.id,
                code: "G2-PHY-UNRELATED",
                name: "物理无关测试班",
                type: "COURSE_GROUP",
                sourceClasses: {
                    create: {administrativeClassId: classFourWorkspace.id},
                },
            },
        });
        const {binding, token} = await classroomScreenService.bindClassroomScreen({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            administrativeClassId: walkingClassWorkspace.id,
            deviceFingerprint: "phase6-integration-screen",
            name: "走班测试一体机",
        });
        assert.ok(token.length >= 32);
        const authenticatedScreen = await classroomScreenService.authenticateClassroomScreen(token);
        const screenTargets = await classroomScreenService.listClassroomScreenTargets(authenticatedScreen);
        assert.ok(screenTargets.workspaces.some((workspace) => workspace.id === walkingClassWorkspace.id));
        assert.ok(screenTargets.workspaces.some((workspace) => workspace.id === physicsA1Workspace.id));
        assert.ok(!screenTargets.workspaces.some((workspace) => workspace.id === classOneWorkspace.id));
        assert.ok(!screenTargets.workspaces.some((workspace) => workspace.id === unrelatedPhysicsWorkspace.id));

        const multiClassPublication = await publicationService.createPublication({
            accountId: ownerLogin.account.id,
            input: {
                type: "ASSIGNMENT",
                status: "PUBLISHED",
                priority: "NORMAL",
                subjectId: chinese.id,
                title: "多班统一布置",
                content: "老师发布的原始内容",
                boardDate: fixtureBoardDate,
                publishAt: fixturePublishAt,
                targetWorkspaceIds: [walkingClassWorkspace.id, classFourWorkspace.id],
            },
        });
        assert.equal((await publicationService.getScreenPublication({
            screenBinding: authenticatedScreen,
            publicationId: multiClassPublication.id,
        })).id, multiClassPublication.id);
        const localClassPublication = await publicationService.updateScreenPublication({
            screenBinding: authenticatedScreen,
            publicationId: multiClassPublication.id,
            expectedRevision: multiClassPublication.revision,
            input: {
                content: "高二3班修正后的内容",
                targetWorkspaceIds: [walkingClassWorkspace.id],
            },
        });
        assert.notEqual(localClassPublication.id, multiClassPublication.id);
        assert.equal(localClassPublication.revision, 2);
        assert.equal(localClassPublication.content, "高二3班修正后的内容");
        assert.equal(localClassPublication.isCertified, false);
        assert.deepEqual(localClassPublication.targets.map((target) => target.workspaceId), [walkingClassWorkspace.id]);
        assert.equal((await publicationService.listScreenPublicationRevisions({
            screenBinding: authenticatedScreen,
            publicationId: localClassPublication.id,
        })).length, 2);
        const remainingClassPublication = await publicationService.getPublication({
            accountId: ownerLogin.account.id,
            publicationId: multiClassPublication.id,
        });
        assert.equal(remainingClassPublication.revision, 2);
        assert.equal(remainingClassPublication.content, "老师发布的原始内容");
        assert.equal(remainingClassPublication.isCertified, true);
        assert.deepEqual(remainingClassPublication.targets.map((target) => target.workspaceId), [classFourWorkspace.id]);

        const screenFeed = await publicationService.listPublishedFeed({
            workspaceIds: screenTargets.workspaces.map((workspace) => workspace.id),
            now: feedNow,
        });
        assert.ok(screenFeed.workspaceIds.includes(walkingClassWorkspace.id));
        assert.ok(screenFeed.workspaceIds.includes(physicsA1Workspace.id));
        assert.ok(!screenFeed.workspaceIds.includes(unrelatedPhysicsWorkspace.id));
        await assert.rejects(
            publicationService.createScreenPublication({
                screenBinding: authenticatedScreen,
                input: {
                    subjectId: physics.id,
                    content: "不应允许写入无关走班",
                    boardDate: fixtureBoardDate,
                    publishAt: fixturePublishAt,
                    targetWorkspaceIds: [unrelatedPhysicsWorkspace.id],
                },
            }),
            (error) => error.code === "SCREEN_TARGET_FORBIDDEN",
        );
        await prisma.workspace.delete({where: {id: unrelatedPhysicsWorkspace.id}});

        const classRoster = await classroomToolsService.replaceClassRoster({
            screenBinding: authenticatedScreen,
            expectedRevision: classroomToolsService.rosterRevision(await classroomToolsService.listClassRoster({screenBinding: authenticatedScreen})),
            students: [
                {studentNumber: "01", name: "张同学"},
                {studentNumber: "02", name: "李同学"},
                {studentNumber: "03", name: "王同学"},
            ],
        });
        assert.deepEqual(classRoster.map((student) => student.name), ["张同学", "李同学", "王同学"]);
        const attendance = await classroomToolsService.saveClassAttendance({
            screenBinding: authenticatedScreen,
            date: "2026-08-09",
            attendance: {
                absent: [classRoster[0].id],
                late: [classRoster[1].id],
                excluded: [],
            },
        });
        assert.deepEqual(attendance.absent, [classRoster[0].id]);
        assert.deepEqual(attendance.late, [classRoster[1].id]);
        assert.deepEqual(
            await classroomToolsService.getClassAttendance({
                screenBinding: authenticatedScreen,
                date: "2026-08-09",
            }),
            attendance,
        );
        await assert.rejects(
            classroomToolsService.saveClassAttendance({
                screenBinding: authenticatedScreen,
                date: "2026-08-09",
                attendance: {absent: [classRoster[0].id], late: [classRoster[0].id], excluded: []},
            }),
            (error) => error.code === "ATTENDANCE_STATE_CONFLICT",
        );

        let screenPublication = await publicationService.createScreenPublication({
            screenBinding: authenticatedScreen,
            input: {
                subjectId: physics.id,
                title: "大屏未认证作业",
                content: "版本一",
                boardDate: fixtureBoardDate,
                publishAt: fixturePublishAt,
                targetWorkspaceIds: [physicsA1Workspace.id],
            },
        });
        assert.equal(screenPublication.isCertified, false);
        assert.equal(screenPublication.latestActorType, "CLASSROOM_SCREEN");
        const futureCopySource = await publicationService.createScreenPublication({
            screenBinding: authenticatedScreen,
            input: {subjectId: physics.id, title: "尚未发布，不能经整日复制提前展示", content: "明天才允许看到的不同作业",
                boardDate: fixtureBoardDate, publishAt: new Date(Date.now() + 86400000).toISOString(),
                targetWorkspaceIds: [physicsA1Workspace.id]},
        });
        const copiedBoard = await publicationService.copyScreenBoardDate({
            screenBinding: authenticatedScreen,
            sourceBoardDate: fixtureBoardDate,
            targetBoardDate: "2099-01-01",
        });
        // Both the earlier class-local assignment and the physics assignment are copied.
        assert.equal(copiedBoard.createdCount, 2);
        assert.ok(!copiedBoard.created.some(item => item.content === futureCopySource.content));
        assert.deepEqual(copiedBoard.created.map(item => item.subjectId).sort(), [chinese.id, physics.id].sort());
        const copiedAgain = await publicationService.copyScreenBoardDate({
            screenBinding: authenticatedScreen,
            sourceBoardDate: fixtureBoardDate,
            targetBoardDate: "2099-01-01",
        });
        assert.equal(copiedAgain.createdCount, 0);
        assert.equal(copiedAgain.skippedCount, 2);
        const copiedPublication = copiedBoard.created.find(item => item.subjectId === physics.id);
        assert.ok(copiedPublication);
        await publicationService.certifyPublication({
            accountId: teacherLogin.account.id,
            publicationId: copiedPublication.id,
            expectedRevision: copiedPublication.revision,
        });
        screenPublication = await publicationService.updateScreenPublication({
            screenBinding: authenticatedScreen,
            publicationId: screenPublication.id,
            expectedRevision: 1,
            input: {content: "版本二"},
        });
        assert.equal(screenPublication.revision, 2);
        assert.equal((await publicationService.getScreenPublication({
            screenBinding: authenticatedScreen,
            publicationId: screenPublication.id,
        })).revision, 2);
        await assert.rejects(
            publicationService.updateScreenPublication({
                screenBinding: authenticatedScreen,
                publicationId: screenPublication.id,
                expectedRevision: 1,
                input: {content: "不应覆盖版本二"},
            }),
            (error) => error.code === "PUBLICATION_REVISION_CONFLICT"
                && error.details.revision === 2,
        );
        let actionCenter = await publicationService.listActionRequiredPublications({
            accountId: teacherLogin.account.id,
        });
        assert.equal(actionCenter.summary.total, 1);
        assert.equal(actionCenter.items[0].reason, "CREATED_BY_SCREEN");
        assert.equal((await publicationService.listScreenPublicationRevisions({
            screenBinding: authenticatedScreen,
            publicationId: screenPublication.id,
        })).length, 2);
        screenPublication = await publicationService.certifyPublication({
            accountId: teacherLogin.account.id,
            publicationId: screenPublication.id,
            expectedRevision: 2,
        });
        assert.equal(screenPublication.isCertified, true);
        assert.equal(screenPublication.revision, 2);
        actionCenter = await publicationService.listActionRequiredPublications({
            accountId: teacherLogin.account.id,
        });
        assert.equal(actionCenter.summary.total, 0);
        screenPublication = await publicationService.updateScreenPublication({
            screenBinding: authenticatedScreen,
            publicationId: screenPublication.id,
            expectedRevision: 2,
            input: {content: "版本三，认证后又被大屏修改"},
        });
        assert.equal(screenPublication.isCertified, false);
        actionCenter = await publicationService.listActionRequiredPublications({
            accountId: teacherLogin.account.id,
        });
        assert.equal(actionCenter.items[0].reason, "CHANGED_AFTER_CERTIFICATION");
        assert.deepEqual(actionCenter.items[0].changedFields.map((change) => change.field), ["content"]);
        screenPublication = await publicationService.restoreScreenPublicationRevision({
            screenBinding: authenticatedScreen,
            publicationId: screenPublication.id,
            sourceRevision: 2,
            expectedRevision: 3,
        });
        assert.equal(screenPublication.revision, 4);
        assert.equal(screenPublication.content, "版本二");
        assert.equal(screenPublication.isCertified, true);
        actionCenter = await publicationService.listActionRequiredPublications({
            accountId: teacherLogin.account.id,
        });
        assert.equal(actionCenter.summary.total, 0);
        assert.equal((await publicationService.listScreenPublicationRevisions({
            screenBinding: authenticatedScreen,
            publicationId: screenPublication.id,
        })).length, 4);
        await prisma.publicationRevision.updateMany({
            where: {
                publicationId: screenPublication.id,
                revision: {in: [1, 3]},
            },
            data: {createdAt: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000)},
        });
        await prisma.workspace.update({where: {id: physicsA1Workspace.id}, data: {isActive: false}});
        const cleanup = await revisionCleanupService.purgeExpiredDisabledPublicationRevisions();
        assert.equal(cleanup.purged, 2);
        const cleanedRevisions = await prisma.publicationRevision.findMany({
            where: {publicationId: screenPublication.id},
            orderBy: {revision: "asc"},
        });
        assert.ok(cleanedRevisions[0].purgedAt);
        assert.equal(cleanedRevisions[0].snapshot.purged, true);
        assert.equal(cleanedRevisions[1].purgedAt, null);
        assert.ok(cleanedRevisions[2].purgedAt);
        assert.equal(cleanedRevisions[3].purgedAt, null);
        await prisma.workspace.update({where: {id: physicsA1Workspace.id}, data: {isActive: true}});
        assert.ok(binding.id);
        await prisma.school.update({
            where: {id: imported.result.school.id},
            data: {teacherAuthMode: "OAUTH_EMAIL"},
        });
        assert.equal((await workspaceService.listMyWorkspaces({accountId: teacherLogin.account.id})).length, 0);
        await assert.rejects(
            localAccountService.loginLocalAccount({
                schoolCode: organization.school.code,
                username: "wangls",
                password: "260101",
            }),
            (error) => error.code === "LOCAL_LOGIN_DISABLED",
        );
        await prisma.school.update({
            where: {id: imported.result.school.id},
            data: {teacherAuthMode: "LOCAL_PIN"},
        });

        const pending = await assignmentService.importWorkspaceAssignments({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            termId: imported.result.term.id,
            document: {
                assignments: [{
                    email: "Teacher@Example.com",
                    role: "TEACHER",
                    workspaceCodes: ["G2-C1", "G2-PHY-A1"],
                }],
            },
            dryRun: false,
        });
        assert.deepEqual(pending.result, {memberships: 0, invitations: 2});

        const teacher = await prisma.account.create({
            data: {provider: "hly", providerId: "phase5c-teacher", email: "teacher@example.com",
                providerData: {email: "teacher@example.com", email_verified: true}},
        });
        assert.equal((await assignmentService.claimWorkspaceInvitations({accountId: teacher.id, email: teacher.email})).claimed, 0,
            "登录模式未开放时保留待认领邀请");
        await prisma.school.update({where: {id: imported.result.school.id}, data: {allowOAuthTeacherLogin: true}});
        const claimed = await assignmentService.claimWorkspaceInvitations({
            accountId: teacher.id,
            email: teacher.email,
        });
        assert.equal(claimed.claimed, 2);
        assert.equal(await prisma.workspaceMember.count({where: {accountId: teacher.id}}), 2);
        assert.equal(await prisma.workspaceMemberInvite.count({where: {claimedAt: null}}), 0);

        const direct = await assignmentService.importWorkspaceAssignments({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            termId: imported.result.term.id,
            document: {
                assignments: [{
                    email: "TEACHER@EXAMPLE.COM",
                    role: "TEACHER",
                    workspaceCodes: ["G2-C2"],
                }],
            },
            dryRun: false,
        });
        assert.deepEqual(direct.result, {memberships: 1, invitations: 0});

        const roster = await assignmentService.listWorkspaceAssignments({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            termId: imported.result.term.id,
        });
        assert.equal(roster.workspaces.find((item) => item.code === "G2-C2").members.length, 1);
        assert.equal(roster.workspaces.find((item) => item.code === "G2-C1").members.length, 2);
        await prisma.school.update({where: {id: imported.result.school.id}, data: {allowOAuthTeacherLogin: false}});
        assert.equal((await workspaceService.listMyWorkspaces({accountId: teacher.id})).length, 0);
        await prisma.school.update({
            where: {id: imported.result.school.id},
            data: {allowOAuthTeacherLogin: true},
        });
        assert.equal((await workspaceService.listMyWorkspaces({accountId: teacher.id})).length, 3);

        const futureInvite = await assignmentService.importWorkspaceAssignments({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            termId: imported.result.term.id,
            document: {
                assignments: [{
                    email: "future@example.com",
                    role: "TEACHER",
                    workspaceCodes: ["G2-C1"],
                }],
            },
            dryRun: false,
        });
        assert.deepEqual(futureInvite.result, {memberships: 0, invitations: 1});

        const clonedTerm = await cloneAcademicTerm({
            accountId: ownerLogin.account.id,
            sourceTermId: imported.result.term.id,
            target: {
                name: "2027-2028学年上学期",
                academicYear: 2027,
                semester: 1,
                startsAt: "2027-09-01",
                endsAt: "2028-01-31",
            },
        });
        assert.equal(clonedTerm.workspaces, expectedWorkspaceIds.length);
        assert.equal(clonedTerm.pendingInvitations, 1);
        assert.equal((await workspaceService.listMyWorkspaces({
            accountId: teacherLogin.account.id,
            termId: clonedTerm.id,
        })).length, 2);

        await setAcademicTermStatus({
            accountId: ownerLogin.account.id,
            termId: clonedTerm.id,
            status: "ACTIVE",
        });
        const schoolTerms = (await schoolMembershipService.listMySchools(ownerLogin.account.id))[0].school.terms;
        assert.equal(schoolTerms.length, 2);
        assert.equal(schoolTerms.find((term) => term.id === imported.result.term.id).status, "ARCHIVED");
        assert.equal((await workspaceService.listMyWorkspaces({accountId: teacher.id})).length, 3);

        await localAccountService.updateManagedLocalAccount({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            accountId: teacherLogin.account.id,
            disabled: true,
        });
        await assert.rejects(
            localAccountService.loginLocalAccount({
                schoolCode: organization.school.code,
                username: "wangls",
                password: "260199",
            }),
            (error) => error.code === "LOCAL_ACCOUNT_DISABLED",
        );
        await localAccountService.updateManagedLocalAccount({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            accountId: teacherLogin.account.id,
            disabled: false,
        });

        await localAccountService.recoverLocalOwner({
            setupKey: process.env.BOOTSTRAP_SETUP_KEY,
            schoolCode: organization.school.code,
            username: "admin",
            newPin: "260188",
        });
        await localAccountService.loginLocalAccount({
            schoolCode: organization.school.code,
            username: "admin",
            password: "260188",
        });

        const deactivated = await localAccountService.deactivateLocalAccount({
            managerAccountId: ownerLogin.account.id,
            schoolId: imported.result.school.id,
            accountId: teacherLogin.account.id,
        });
        assert.equal(deactivated.removedWorkspaceMemberships, 4);
        assert.equal((await workspaceService.listMyWorkspaces({accountId: teacherLogin.account.id})).length, 0);
    } finally {
        await prisma.$disconnect();
    }
});
