import {prisma} from "../utils/prisma.js";
import {authorizationError} from "./academicAuthorizationService.js";
import {assertCanReadPublication} from "./publicationAuthorizationService.js";
import {lockScreenPublicationScope, publicationInclude} from "./publicationService.js";
import {resolveClassroomScreenWorkspaceIds} from "./classroomScreenService.js";
import {normalizeNotificationDeliveryItems} from "../domain/notificationDelivery.js";
import {nativeNoticeDelivery} from "../domain/publication.js";

function deliveryError(message, code, statusCode = 400) {
    return authorizationError(message, code, statusCode);
}

export async function acknowledgeScreenNotifications({screenBinding, items, banjian = false}) {
    if (banjian && (!Array.isArray(items) || !items.length || items.length > 100 ||
        items.some(item => typeof item?.publicationId !== "string" || !item.publicationId.trim() ||
            item.publicationId.length > 191 || !Number.isInteger(item.revision) || item.revision <= 0 ||
            item.revision > 2147483647 || typeof item.displayed !== "boolean" || Object.hasOwn(item, "acknowledged"))))
        throw deliveryError("无效的班笺通知回执", "INVALID_NOTICE_DELIVERIES", 422);
    const normalized = normalizeNotificationDeliveryItems(items)
        .sort((left, right) => left.publicationId.localeCompare(right.publicationId));
    if (!normalized.length) return [];
    if (!screenBinding.tokenHash) throw deliveryError("大屏绑定已失效", "SCREEN_TOKEN_INVALID", 401);

    return prisma.$transaction(async tx => {
        // Serialize batches without upgrading two competing shared binding locks.
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${"screen-delivery:" + screenBinding.id}, 0))`;
        const current = await lockScreenPublicationScope(tx, screenBinding);
        const allowedWorkspaceIds = await resolveClassroomScreenWorkspaceIds(current, tx);
        const receipts = banjian ? tx.banjianNoticeDelivery : tx.notificationScreenDelivery;
        const results = [];
        for (const item of normalized) {
            // Publication writes must wait until this receipt commits. Re-read version
            // and status after the lock, so a delayed request cannot acknowledge old data.
            await tx.$queryRaw`SELECT "id" FROM "Publication" WHERE "id" = ${item.publicationId} FOR SHARE`;
            const now = new Date();
            const publication = await tx.publication.findFirst({
                where: {
                    id: item.publicationId, revision: item.revision, type: "NOTICE", status: "PUBLISHED",
                    publishAt: {lte: now}, OR: [{expiresAt: null}, {expiresAt: {gt: now}}],
                    targets: {some: {workspaceId: {in: allowedWorkspaceIds}}},
                },
                select: {revision: true},
            });
            if (!publication) continue;
            const where = {publicationId_screenBindingId: {publicationId: item.publicationId, screenBindingId: screenBinding.id}};
            const previous = await receipts.findUnique({where});
            if (previous && previous.revision > item.revision) continue;
            const newRevision = previous?.revision !== item.revision;
            if (!newRevision && (!item.displayed || previous.displayedAt) && (!item.acknowledged || previous.acknowledgedAt)) {
                results.push(previous);
                continue;
            }
            const times = {receivedAt: now, displayedAt: item.displayed ? now : null,
                ...(!banjian ? {acknowledgedAt: item.acknowledged ? now : null} : {})};
            results.push(await receipts.upsert({
                where,
                create: {
                    publicationId: item.publicationId, screenBindingId: screenBinding.id, revision: item.revision,
                    ...times,
                },
                update: {
                    revision: item.revision,
                    ...(newRevision ? times : {}),
                    ...(!newRevision && item.displayed && !previous.displayedAt ? {displayedAt: now} : {}),
                    ...(!newRevision && item.acknowledged && !previous.acknowledgedAt ? {acknowledgedAt: now} : {}),
                },
            }));
        }
        return results;
    }, {maxWait: 10000, timeout: 15000});
}


export async function listNotificationScreenDeliveries({accountId, publicationId}) {
    const publication = await prisma.publication.findUnique({
        where: {id: publicationId},
        include: publicationInclude,
    });
    if (!publication) throw deliveryError("发布内容不存在", "PUBLICATION_NOT_FOUND", 404);
    await assertCanReadPublication(accountId, publication);
    if (publication.type !== "NOTICE") {
        throw deliveryError("只有通知提供大屏送达状态", "PUBLICATION_NOT_NOTICE", 409);
    }

    const administrativeClassIds = new Set();
    for (const target of publication.targets) {
        if (target.workspace.type === "ADMIN_CLASS") administrativeClassIds.add(target.workspaceId);
        for (const source of target.workspace.sourceClasses || []) {
            administrativeClassIds.add(source.administrativeClassId);
        }
    }
    const bindings = await prisma.classroomScreenBinding.findMany({
        where: {isActive: true, administrativeClassId: {in: [...administrativeClassIds]}},
        include: {
            administrativeClass: {select: {id: true, code: true, name: true}},
            notificationDeliveries: {where: {publicationId}},
            banjianDeliveries: {where: {publicationId, revision: publication.revision},
                select: {revision: true, receivedAt: true, displayedAt: true}},
        },
        orderBy: {name: "asc"},
    });
    const npepDevices = await prisma.npepDevice.findMany({where: {screenBindingId: {in: bindings.map(binding => binding.id)}},
        select: {id: true, deviceName: true, screenBindingId: true, state: true, lastSeenAt: true}, orderBy: {id: 'asc'}});
    const stages = await prisma.npepNotificationReceipt.groupBy({by: ['deviceId', 'stage'],
        where: {publicationId, revision: publication.revision, deviceId: {in: npepDevices.map(device => device.id)}},
        _min: {receivedAt: true}});
    const compatibility = nativeNoticeDelivery(publication);
    return {
        publicationId,
        revision: publication.revision,
        ...(compatibility ? {nativeNoticeDelivery: compatibility} : {}),
        npepDevices: npepDevices.map(device => ({deviceId: device.id, name: device.deviceName, state: device.state,
            lastSeenAt: device.lastSeenAt, className: bindings.find(binding => binding.id === device.screenBindingId)?.administrativeClass.name || '',
            receivedAt: stages.find(row => row.deviceId === device.id && row.stage === 'RECEIVED')?._min.receivedAt || null,
            displayedAt: stages.find(row => row.deviceId === device.id && row.stage === 'DISPLAYED')?._min.receivedAt || null,
            dismissedAt: stages.find(row => row.deviceId === device.id && row.stage === 'DISMISSED')?._min.receivedAt || null})),
        screens: bindings.map((binding) => ({
            binding: {
                id: binding.id,
                name: binding.name,
                administrativeClass: binding.administrativeClass,
                lastUsedAt: binding.lastUsedAt,
            },
            delivery: binding.notificationDeliveries.find(row => row.revision === publication.revision) || null,
            banjianDelivery: binding.banjianDeliveries[0] ?? null,
        })),
    };
}
