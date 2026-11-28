import {randomUUID} from "node:crypto";
import {oauthProviders} from "../config/oauth.js";
import {localProviderId} from "../domain/localAccount.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {isSchoolLocalAccount} from "./schoolAccountPolicy.js";
import {portableCredential, validateTransferredSeating} from "./schoolMigrationStudyData.js";

const owners = data => data.schoolMembers.filter(row => row.role === "OWNER");
const administrator = row => row.role === "OWNER" || row.role === "ADMIN";
const validPinHash = hash => /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(hash ?? "");

export function migrationOwnerRoutes(data) {
    const accounts = new Map(data.accounts.map(row => [row.id, row]));
    return owners(data).map(row => {
        const account = accounts.get(row.accountId);
        const method = account?.provider === "school-local" ? "PIN" : account?.provider ?? "UNKNOWN";
        const provider = oauthProviders[method];
        const available = Boolean(account && !account.localDisabled &&
            (method === "PIN" ? isSchoolLocalAccount(account, data.school) && account.localUsername &&
                account.providerId === localProviderId(data.school.code, account.localUsername) && validPinHash(account.localPasswordHash) :
                account.providerId && provider?.clientId && (provider.clientSecret || provider.pkce)));
        return {name: account?.name || account?.localUsername || "所有者", method, available};
    });
}

export function restoredAuthorities(data) {
    const rows = new Map(data.managementAuthority.map(row => [row.accountId, row]));
    return data.schoolMembers.filter(administrator).map(row => {
        const previous = rows.get(row.accountId);
        return {schoolId: data.school.id, accountId: row.accountId, adminEpoch: previous?.adminEpoch ?? randomUUID(),
            ownerEpoch: row.role === "OWNER" ? previous?.ownerEpoch ?? randomUUID() : null};
    });
}

export function migrationScreenActions(data) {
    const classrooms = new Map(data.workspaces.map(row => [row.id, row]));
    const activeTerms = new Set(data.terms.filter(term => term.status === "ACTIVE").map(term => term.id));
    const credentials = new Set(data.classCredentials.filter(portableCredential).map(row => row.classId));
    return data.screens.map(row => {
        const room = classrooms.get(row.administrativeClassId);
        const isActive = Boolean(row.isActive && room?.isActive && activeTerms.has(room.termId));
        return {id: row.id, name: row.name, className: room?.name ?? "", isActive,
            webLogin: Boolean(row.loginCode && validPinHash(row.pinHash)), nativeNeedsPairing: isActive,
            classSecretNeedsReset: isActive && row.npepPairingEnabled === true && !credentials.has(row.administrativeClassId)};
    });
}

function invalidScope(collection) {
    throw authorizationError("迁移包包含不完整或超出本校范围的关系，请在源服核对并重导",
        "MIGRATION_SCOPE_INVALID", 422, {collection});
}

export function validateMigrationScope(data, version) {
    const schoolId = data.school.id;
    const terms = new Map(data.terms.map(row => [row.id, row]));
    const grades = new Map(data.grades.map(row => [row.id, row]));
    const rooms = new Map(data.workspaces.map(row => [row.id, row]));
    const classes = new Map(data.workspaces.filter(row => row.type === "ADMIN_CLASS").map(row => [row.id, row]));
    const accounts = new Map(data.accounts.map(row => [row.id, row]));
    const classesForTerm = (id, term) => classes.get(id)?.termId === term && terms.has(term);
    const screens = new Set(data.screens.map(row => row.id));
    const subjects = new Set(data.subjects.map(row => row.id));
    const publications = new Set(data.publications.map(row => row.id));
    const optionalAccount = id => id == null || accounts.has(id);
    const optionalScreen = id => id == null || screens.has(id);
    const optionalSubject = id => id == null || subjects.has(id);
    const members = new Map(data.schoolMembers.map(row => [row.accountId, row]));
    const check = (collection, valid) => {
        if (!Array.isArray(data[collection]) || data[collection].some(row => !row || typeof row !== "object" || !valid(row)))
            invalidScope(collection);
    };
    if (typeof schoolId !== "string" || !schoolId || !data.school.code || !data.school.name) invalidScope("school");
    check("accounts", row => row.id && (row.provider !== "school-local" || isSchoolLocalAccount(row, data.school)));
    if (accounts.size !== data.accounts.length) invalidScope("accounts");
    check("schoolMembers", row => row.schoolId === schoolId && accounts.has(row.accountId));
    if (members.size !== data.schoolMembers.length) invalidScope("schoolMembers");
    check("terms", row => row.schoolId === schoolId);
    check("grades", row => terms.has(row.termId));
    check("subjects", row => row.schoolId === schoolId);
    check("workspaces", row => terms.has(row.termId) && (row.gradeId == null || grades.get(row.gradeId)?.termId === row.termId) &&
        optionalSubject(row.subjectId));
    check("workspaceSources", row => rooms.has(row.workspaceId) && classesForTerm(row.administrativeClassId, rooms.get(row.workspaceId).termId));
    check("administrativeClassSubjects", row => classes.has(row.administrativeClassId) && subjects.has(row.subjectId));
    check("workspaceMembers", row => rooms.has(row.workspaceId) && accounts.has(row.accountId));
    check("teachingAssignments", row => rooms.has(row.workspaceId) && optionalSubject(row.subjectId) && accounts.has(row.accountId));
    check("gradeLeaderships", row => grades.has(row.gradeId) && accounts.has(row.accountId));
    check("classLeaderships", row => classes.has(row.administrativeClassId) && accounts.has(row.accountId));
    check("workspaceInvites", row => rooms.has(row.workspaceId) && optionalAccount(row.invitedByAccountId) && optionalAccount(row.claimedByAccountId));
    check("students", row => classes.has(row.administrativeClassId));
    check("attendanceDays", row => classes.has(row.administrativeClassId) && optionalAccount(row.updatedByAccountId) &&
        optionalScreen(row.updatedByScreenBindingId));
    check("screens", row => row.schoolId === schoolId && classes.has(row.administrativeClassId) && accounts.has(row.createdByAccountId));
    check("publicationTargets", row => publications.has(row.publicationId) && rooms.has(row.workspaceId));
    const targeted = new Set(data.publicationTargets.map(row => row.publicationId));
    check("publications", row => targeted.has(row.id) && optionalAccount(row.authorAccountId) && optionalAccount(row.certifiedByAccountId) &&
        optionalScreen(row.latestScreenBindingId) && optionalScreen(row.creationScreenBindingId) && optionalSubject(row.subjectId));
    check("publicationRevisions", row => publications.has(row.publicationId) && optionalAccount(row.editorAccountId) &&
        optionalAccount(row.certifiedByAccountId) && optionalScreen(row.screenBindingId) &&
        (row.snapshot?.targetWorkspaceIds == null || Array.isArray(row.snapshot.targetWorkspaceIds) &&
            row.snapshot.targetWorkspaceIds.every(id => rooms.has(id))) && optionalSubject(row.snapshot?.subjectId));
    check("notificationDeliveries", row => publications.has(row.publicationId) && screens.has(row.screenBindingId));
    check("auditLogs", row => row.schoolId === schoolId && optionalAccount(row.actorAccountId) && optionalScreen(row.actorScreenBindingId));

    if (version === 1) return;
    check("managementAuthority", row => row.schoolId === schoolId && members.has(row.accountId) &&
        (row.adminEpoch == null || administrator(members.get(row.accountId))) &&
        (row.ownerEpoch == null || members.get(row.accountId).role === "OWNER"));
    const setting = row => row.schoolId === schoolId && terms.has(row.termId) &&
        (row.targetType === "GRADE" ? grades.get(row.targetId)?.termId === row.termId :
            row.targetType === "CLASS" && classesForTerm(row.targetId, row.termId));
    check("studySettings", row => setting(row) && (row.policy?.settings?.homework?.sourceClassIds == null ||
        Array.isArray(row.policy.settings.homework.sourceClassIds) &&
        row.policy.settings.homework.sourceClassIds.every(id => classesForTerm(id, row.termId))));
    check("legacyNoiseSchedules", setting);
    check("noiseDisplaySettings", setting);
    check("classCredentials", row => row.schoolId === schoolId && classes.has(row.classId) && portableCredential(row));
    check("seatVersions", row => row.schoolId === schoolId && classesForTerm(row.classId, row.termId) && validateTransferredSeating(row));
}
