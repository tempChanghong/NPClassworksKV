import {createHash} from "node:crypto";
import {Prisma} from "../generated/prisma/client.ts";
import {nativeNoticeDelivery, parseBoardDate} from "../domain/publication.js";
import {authorizationError} from "./academicAuthorizationService.js";

const states = ["pending", "draft", "scheduled", "published", "expired", "withdrawn"];
const invalid = () => authorizationError("发布记录筛选条件或游标无效", "INVALID_TEACHER_FILTER", 400);

function text(value, max = 191) {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string" || value.length > max || value.includes("\0")) throw invalid();
    return value.trim();
}

export function teacherBoardDate(value) {
    const day = text(value, 10);
    if (!day) return null;
    if (!parseBoardDate(day) || day.startsWith("0000")) throw invalid();
    return day;
}

// A cursor is an untrusted keyset position, never a grant. Keep Postgres's
// microseconds as text so two edits in the same millisecond remain ordered.
function readCursor(value, scope) {
    if (!value) return null;
    try {
        const {key, rank, stamp, id, skip} = JSON.parse(Buffer.from(text(value, 2048), "base64url"));
        if (key === scope && Number.isInteger(rank) && states[rank] && text(id) &&
            Number.isSafeInteger(skip) && skip >= 0 && skip <= 2147483647 &&
            typeof stamp === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(stamp) &&
            Number.isFinite(Date.parse(stamp)) && parseBoardDate(stamp.slice(0, 10))) {
            return {rank, stamp, id, skip};
        }
    } catch { /* Same validation result for a stale or malformed position. */ }
    throw invalid();
}

const listFields = {
    id: true, status: true, type: true, revision: true, subjectId: true, isCertified: true,
    title: true, content: true, boardDate: true, publishAt: true, expiresAt: true, updatedAt: true,
    author: {select: {id: true, name: true}},
    subject: {select: {id: true, name: true}},
    targets: {select: {workspaceId: true, workspace: {select: {id: true, type: true, name: true}}}},
};

function preview(item) {
    const delivery = nativeNoticeDelivery(item);
    const points = Array.from(item.content);
    return {...item, content: points.length > 160 ? points.slice(0, 160).join("") + "…" : item.content,
        ...(delivery ? {nativeNoticeDelivery: delivery} : {})};
}

function options(subjects, workspaces) {
    const byTitle = (a, b) => a.title.localeCompare(b.title, "zh-CN", {numeric: true});
    return {
        subjects: subjects.map(({id, name}) => ({title: name, value: id})).sort(byTitle),
        workspaces: workspaces.map(({id, name, type}) => ({title: name, value: id, type}))
            .sort((a, b) => a.type === b.type ? byTitle(a, b) : a.type === "ADMIN_CLASS" ? -1 : 1),
    };
}

export async function teacherHistoryPage(prisma, {
    accountId, permittedReadableIds, permittedWritableIds, workspaceId, type, status, filters, now, limit, skip,
}) {
    const state = text(filters.state);
    if (state && !states.includes(state)) throw invalid();
    const subjectId = text(filters.subjectId);
    const day = teacherBoardDate(filters.boardDate);
    const query = text(filters.query, 6000).toLocaleLowerCase("zh-CN");
    limit = Math.trunc(limit);
    const key = createHash("sha256").update(JSON.stringify([accountId, workspaceId, type, status,
        state, subjectId, day, query])).digest("base64url");
    const after = readCursor(filters.cursor, key);
    skip = after?.skip ?? Math.min(Math.trunc(skip), 2147483647);
    const hasTarget = ids => ids.length ? Prisma.sql`EXISTS (
        SELECT 1 FROM "PublicationTarget" t WHERE t."publicationId" = p.id
            AND t."workspaceId" IN (${Prisma.join(ids)}))` : Prisma.sql`FALSE`;
    const order = Prisma.sql`rank, "updatedAt" DESC, id COLLATE "C"`;
    // Match the Web's joined search text, including literal '%' and '_' and
    // optional assignment text. Avoid touching large bodies for empty queries.
    const search = query ? Prisma.sql`AND strpos(lower(concat_ws(' ',
        nullif(p.title, ''), nullif(p.content, ''),
        CASE WHEN p.type = 'ASSIGNMENT' AND json_typeof(p."contentJson"->'optionalContent') = 'string'
            THEN nullif(trim(p."contentJson"->>'optionalContent'), '') END,
        (SELECT nullif(name,'') FROM "Subject" WHERE id = p."subjectId"),
        (SELECT nullif(name,'') FROM "Account" WHERE id = p."authorAccountId"),
        (SELECT string_agg(w.name, ' ' ORDER BY w.id COLLATE "C")
            FROM "PublicationTarget" t JOIN "Workspace" w ON t."workspaceId" = w.id
            WHERE t."publicationId" = p.id)
    )), ${query}) > 0` : Prisma.empty;
    const scheduled = new Date(now.getTime() + 30000);
    return prisma.$transaction(async tx => {
        const [page] = await tx.$queryRaw`
            WITH visible AS (
                SELECT p.id, p."updatedAt", p."subjectId", p.status, p.type, p."boardDate", p."publishAt", p."expiresAt",
                    CASE WHEN p.status = 'WITHDRAWN' THEN 5
                        WHEN p.status = 'DRAFT' THEN 1
                        WHEN p.type = 'NOTICE' AND p."expiresAt" <= ${now} THEN 4
                        WHEN p."isCertified" = FALSE THEN 0
                        WHEN p."publishAt" > ${scheduled} THEN 2
                        ELSE 3 END AS rank
                FROM "Publication" p
                WHERE EXISTS (SELECT 1 FROM "PublicationTarget" t WHERE t."publicationId" = p.id)
                    AND (p."authorAccountId" = ${accountId} OR ${hasTarget(permittedWritableIds)}
                        OR (p.status = 'PUBLISHED' AND ${hasTarget(permittedReadableIds)}))
            ), filtered AS (
                SELECT v.* FROM visible v
                ${query ? Prisma.sql`JOIN "Publication" p ON p.id = v.id` : Prisma.empty}
                WHERE TRUE
                    ${state ? Prisma.sql`AND v.rank = ${states.indexOf(state)}` : Prisma.empty}
                    ${status ? Prisma.sql`AND v.status::text = ${status}` : Prisma.empty}
                    ${type ? Prisma.sql`AND v.type::text = ${type}` : Prisma.empty}
                    ${subjectId ? Prisma.sql`AND v."subjectId" = ${subjectId}` : Prisma.empty}
                    ${day ? Prisma.sql`AND v.type = 'ASSIGNMENT' AND v."boardDate" = ${day}::date` : Prisma.empty}
                    ${workspaceId ? Prisma.sql`AND EXISTS (SELECT 1 FROM "PublicationTarget" t
                        WHERE t."publicationId" = v.id AND t."workspaceId" = ${workspaceId})` : Prisma.empty}
                    ${search}
            ), remaining AS (
                SELECT id, rank, "updatedAt" FROM filtered
                ${after ? Prisma.sql`WHERE rank > ${after.rank} OR (rank = ${after.rank}
                    AND ("updatedAt" < ${after.stamp}::timestamptz OR ("updatedAt" = ${after.stamp}::timestamptz
                        AND id COLLATE "C" > ${after.id})))` : Prisma.empty}
            ), windowed AS (
                SELECT id, rank, "updatedAt", to_char("updatedAt" AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
                FROM remaining
                ORDER BY ${order} LIMIT ${limit + 1} OFFSET ${after ? 0 : skip}
            )
            SELECT
                (SELECT json_agg(json_build_object('id', id, 'rank', rank, 'stamp', stamp) ORDER BY ${order}) FROM windowed) AS rows,
                (SELECT count(*)::int FROM filtered) AS total,
                ${after ? Prisma.sql`(SELECT count(*)::int FROM remaining)` : Prisma.sql`NULL::int`} AS remaining,
                ARRAY(SELECT DISTINCT "subjectId"::text FROM visible WHERE "subjectId" IS NOT NULL) AS subjects,
                ARRAY(SELECT DISTINCT t."workspaceId"::text FROM "PublicationTarget" t JOIN visible v ON v.id = t."publicationId") AS workspaces,
                to_char(max("boardDate") FILTER (WHERE type = 'ASSIGNMENT' AND "subjectId" IS NOT NULL
                    AND status IN ('PUBLISHED','WITHDRAWN') AND "publishAt" <= ${now}), 'YYYY-MM-DD') AS "latestReuseDate",
                min(least(
                    CASE WHEN "publishAt" > ${scheduled} THEN "publishAt" - interval '30 seconds' END,
                    CASE WHEN "publishAt" > ${now} THEN "publishAt" END,
                    CASE WHEN type = 'NOTICE' AND "expiresAt" > ${now} THEN "expiresAt" END
                )) FILTER (WHERE status = 'PUBLISHED') AS "nextChangeAt",
                count(*)::int AS "all",
                count(*) FILTER (WHERE rank = 0)::int AS pending,
                count(*) FILTER (WHERE rank = 1)::int AS draft,
                count(*) FILTER (WHERE rank = 2)::int AS scheduled,
                count(*) FILTER (WHERE rank = 3)::int AS published,
                count(*) FILTER (WHERE rank = 4)::int AS expired,
                count(*) FILTER (WHERE rank = 5)::int AS withdrawn
            FROM visible
        `;
        const {rows, total, remaining, subjects, workspaces, latestReuseDate, nextChangeAt, ...stats} = page;
        // A deletion before the cursor shifts absolute page numbers. Cursor
        // readers can continue; numbered views can reload the requested offset.
        const position = after ? total - remaining : skip;
        const window = (rows || []).slice(0, limit);
        const items = window.length ? await tx.publication.findMany({
            where: {id: {in: window.map(row => row.id)}}, select: listFields,
        }) : [];
        const byId = new Map(items.map(item => [item.id, item]));
        const subjectOptions = await tx.subject.findMany({where: {id: {in: subjects}}, select: {id: true, name: true}});
        const workspaceOptions = await tx.workspace.findMany({
            where: {id: {in: workspaces}}, select: {id: true, name: true, type: true},
        });
        const nextCursor = rows?.length > limit ? Buffer.from(JSON.stringify({
            ...window.at(-1), key, skip: skip + limit,
        })).toString("base64url") : null;
        return {view: "teacher", items: window.map(row => preview(byId.get(row.id))), total, limit, skip, position,
            stats, options: options(subjectOptions, workspaceOptions), generatedAt: now, latestReuseDate, nextChangeAt, nextCursor};
    }, {isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 15000});
}
