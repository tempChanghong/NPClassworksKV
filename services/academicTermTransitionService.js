import {prisma} from "../utils/prisma.js";
import {assertSchoolManager, authorizationError} from "./academicAuthorizationService.js";
import {cloneAcademicTerm} from "./organizationAdminService.js";
import {getSchoolManagementOverview} from "./schoolManagementOverviewService.js";
import {assertTermCloneTargetAvailable, readTermClonePlan} from "./termClonePlan.js";

async function requireManagedTerm(accountId, termId, client) {
    const term = await client.academicTerm.findUnique({where: {id: termId}});
    if (!term) throw authorizationError("学期不存在", "TERM_NOT_FOUND", 404);
    await assertSchoolManager(accountId, term.schoolId, client);
    return term;
}

export async function previewAcademicTermTransition({accountId, sourceTermId, target}) {
    return prisma.$transaction(async tx => {
        const source = await requireManagedTerm(accountId, sourceTermId, tx);
        const plan = await readTermClonePlan(tx, sourceTermId, target, {transitionMode: true, validateRange: true});
        await assertTermCloneTargetAvailable(tx, plan);
        const screens = await tx.classroomScreenBinding.count({where: {schoolId: source.schoolId, isActive: true}});
        const {name, academicYear, semester} = plan.settings;
        return {source: {id: source.id, name: source.name, status: source.status}, target: {name, academicYear, semester},
            counts: {...plan.counts, screens},
            warnings: screens ? ["大屏不会在创建草稿时立即切换；正式启用学期时按行政班代码迁移绑定。"] : []};
    }, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function createAcademicTermTransition({accountId, sourceTermId, target}) {
    await previewAcademicTermTransition({accountId, sourceTermId, target});
    return cloneAcademicTerm({accountId, sourceTermId, target: {...target, transitionMode: true}});
}

export async function getAcademicTermReadiness({accountId, termId}, existingClient = null) {
    const read = async client => {
        const term = await requireManagedTerm(accountId, termId, client);
        const [overview, current, targetClasses, screens] = await Promise.all([
            getSchoolManagementOverview({managerAccountId: accountId, schoolId: term.schoolId, termId: term.id}, client),
            client.academicTerm.findFirst({where: {schoolId: term.schoolId, status: "ACTIVE", id: {not: term.id}}}),
            client.workspace.findMany({where: {termId: term.id, type: "ADMIN_CLASS", isActive: true}, select: {id: true, code: true, name: true}}),
            client.classroomScreenBinding.findMany({where: {schoolId: term.schoolId, isActive: true},
                select: {id: true, name: true, administrativeClassId: true, npepBindingRevision: true},
                orderBy: [{name: "asc"}, {id: "asc"}]}),
        ]);
        const originals = await client.workspace.findMany({
            where: {id: {in: screens.map(screen => screen.administrativeClassId)}, term: {schoolId: term.schoolId}, type: "ADMIN_CLASS"},
            select: {id: true, code: true, name: true, termId: true, term: {select: {name: true}}},
        });
        const originalsById = new Map(originals.map(({term: originalTerm, ...row}) => [row.id, {...row, termName: originalTerm.name}]));
        const targetByCode = new Map(targetClasses.map(row => [row.code, row]));
        const screenMappings = screens.map(screen => {
            const originalClass = originalsById.get(screen.administrativeClassId) ?? null;
            return {screenId: screen.id, screenName: screen.name, fromClass: originalClass?.name ?? null, classCode: originalClass?.code ?? null,
                targetClass: (originalClass && targetByCode.get(originalClass.code)) || null,
                ...(existingClient ? {originalClass, bindingRevision: screen.npepBindingRevision} : {})};
        });
        const blockingDiagnostics = overview.diagnostics.filter(item => item.severity === "ERROR");
        return {term, currentActiveTerm: current, overview, screenMappings,
            mappedScreens: screenMappings.filter(row => row.targetClass).length,
            unmappedScreens: screenMappings.filter(row => !row.targetClass),
            blockingDiagnostics, ready: blockingDiagnostics.length === 0};
    };
    return existingClient ? read(existingClient) : prisma.$transaction(read, {isolationLevel: "RepeatableRead", timeout: 15000});
}

export async function activateAcademicTermTransition({accountId, termId, force = false, rebindScreens = true}) {
    const readiness = await getAcademicTermReadiness({accountId, termId});
    if (!readiness.ready && !force) {
        throw authorizationError("学期仍有阻断项，请修复后重试或明确强制启用", "TERM_NOT_READY", 409, {
            diagnostics: readiness.blockingDiagnostics,
        });
    }
    const mappingByScreenId = new Map(readiness.screenMappings
        .filter((item) => item.targetClass)
        .map((item) => [item.screenId, item.targetClass.id]));
    const result = await prisma.$transaction(async (tx) => {
        await tx.academicTerm.updateMany({
            where: {schoolId: readiness.term.schoolId, status: "ACTIVE", id: {not: termId}},
            data: {status: "ARCHIVED"},
        });
        const term = await tx.academicTerm.update({where: {id: termId}, data: {status: "ACTIVE"}});
        let reboundScreens = 0;
        if (rebindScreens) {
            for (const [screenId, administrativeClassId] of mappingByScreenId) {
                await tx.classroomScreenBinding.update({where: {id: screenId}, data: {administrativeClassId}});
                reboundScreens += 1;
            }
        }
        return {term, reboundScreens};
    }, {timeout: 30000});
    return {...result, unmappedScreens: readiness.unmappedScreens};
}
