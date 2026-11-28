import {randomUUID} from 'node:crypto';
import {digest, fail, OPAQUE_ID, UUID} from '../domain/npep/wire.js';
import {STUDY_LIMITS, normalizeStudyPolicy, validateStudyWrite, resolveStudyPolicy, validStudyDate, studyWindowsForDate} from '../domain/npep/studySettings.js';
import {shiftStudyDate, studyCalendarDay} from '../domain/npep/studyCalendar.js';
import {studySettingsRepository} from './npepStudySettingsRepository.js';
import {resolvePolicy as resolveNoiseSchedule} from '../domain/npep/noiseScheduleRules.js';
import {projectStudyHomework, studyHomeworkPayload} from './npepStudyHomework.js';

const integration = Object.freeze({executionState: 'NOT_VERIFIED', nativeDisplay: 'PENDING_INTEGRATION',
  thresholdPhotos: 'REQUIRES_UPDATED_HOST', cameraSelection: 'ExplicitOnDevice', backupRetention: 'UNKNOWN'});
const entry = (rows, type, id) => rows.find(row => row.targetType === type && row.targetId === id);
const legacyFor = (legacy, room) => resolveNoiseSchedule(entry(legacy, 'GRADE', room.gradeId)?.policy,
  entry(legacy, 'CLASS', room.id)?.policy);
const settingsForCalendar = (effective, legacy) => effective.source === 'None' && legacy?.rules.length ?
  {schedule: {effectiveFrom: '2000-01-01', effectiveTo: null, rules: legacy.rules, exceptions: []}} : effective.settings;

function protectedDisplaySettings({homework, presentation, ...settings}) {
  const {noiseDisplay, ...otherPresentation} = presentation;
  return {...settings, presentation: otherPresentation};
}

function checkDisplayEdit(rows, catalog, body) {
  if (!body.displayEdit) return;
  const room = body.targetType === 'CLASS' ? catalog.classes.find(row => row.id === body.targetId) : null;
  const gradeId = room ? room.gradeId : body.targetId;
  const grade = entry(rows, 'GRADE', gradeId);
  const local = room && entry(rows, 'CLASS', room.id)?.policy;
  const effective = resolveStudyPolicy(grade?.policy, local);
  const needsIndependence = room !== null && effective.source === 'Grade';
  if (!effective.settings) fail(409, 'STUDY_DISPLAY_REQUIRES_POLICY');
  if (body.displayEdit.makeIndependent !== needsIndependence) fail(409, 'STUDY_DISPLAY_INHERITANCE_CHANGED');
  if (needsIndependence && (body.displayEdit.expectedGradeId !== gradeId || body.displayEdit.expectedGradeRevision !== grade?.revision))
    fail(409, 'STUDY_DISPLAY_BASE_CHANGED');
  if (digest(protectedDisplaySettings(effective.settings)) !== digest(protectedDisplaySettings(body.policy.settings)))
    fail(409, 'STUDY_DISPLAY_BASE_CHANGED');
}

export function createNpepStudySettingsService(base, repo = studySettingsRepository) {
  const admin = (claims, schoolId, operation) => base.withScheduleAdmin(claims, schoolId, operation);
  async function display(tx, schoolId, termId, classId, effective, date, sources) {
    const {settings, source} = effective;
    const result = {schoolId, termId, classId, date, source, presentation: settings?.presentation ?? null,
      homework: settings?.homework ?? null, items: [], sources: []};
    if (!settings?.homework.enabled) return {...result, state: settings ? 'Off' : 'NoPolicy'};
    try {
      const value = await projectStudyHomework(tx, {schoolId, termId, classId}, settings.homework, date, repo, sources);
      studyHomeworkPayload('0'.repeat(64), date, value.items);
      return {...result, ...value, state: value.items.length ? 'Available' : 'Empty'};
    } catch (error) {
      if (!['STUDY_SOURCE_UNAVAILABLE', 'HOMEWORK_LIMIT_EXCEEDED', 'INVALID_HOMEWORK_CONTENT'].includes(error?.code)) throw error;
      return {...result, sources: sources ?? [], state: 'Unavailable', reason: error.code};
    }
  }
  async function prepare(tx, config, schoolId, body) {
    const catalog = await repo.catalog(tx, schoolId, body.termId, config);
    const targets = body.targetType === 'GRADE' ? catalog.grades : catalog.classes;
    if (!targets.some(target => target.id === body.targetId)) fail(404, 'NOT_FOUND');
    const rows = await repo.settings(tx, schoolId, body.termId);
    if ((entry(rows, body.targetType, body.targetId)?.revision ?? 0) !== body.expectedRevision) fail(409, 'STUDY_SETTING_VERSION_CONFLICT');
    checkDisplayEdit(rows, catalog, body);
    const existingSettings = entry(rows, body.targetType, body.targetId)?.policy.settings;
    const existingNoise = existingSettings?.noise;
    const incomingNoise = body.policy.settings?.noise;
    if (incomingNoise && !Object.hasOwn(incomingNoise, 'highContinuousSeconds') && existingNoise
      && (existingNoise.mediumLineDbfs != null || existingNoise.disciplineCooldownSeconds != null && existingNoise.disciplineCooldownSeconds !== 600 || existingNoise.highContinuousSeconds != null && existingNoise.highContinuousSeconds !== body.policy.settings.photos?.continuousSeconds)) {
      fail(409, 'STUDY_SETTING_UPGRADE_REQUIRED');
    }
    if (incomingNoise && existingNoise?.estimated && !Object.hasOwn(incomingNoise, 'estimated')) fail(409, 'STUDY_SETTING_UPGRADE_REQUIRED');
    const h = body.policy.settings?.homework;
    const oldHomework = existingSettings?.homework;
    const sameSources = h?.sourceMode === oldHomework?.sourceMode &&
      digest(h?.sourceClassIds ?? []) === digest(oldHomework?.sourceClassIds ?? []);
    // Keep a retired reference while it is unused. The effective enabled policies
    // below still reject it, as does selecting a new unknown class.
    if (!sameSources && h?.sourceMode === 'SelectedClasses' &&
      h.sourceClassIds.some(id => !catalog.classes.some(c => c.id === id))) fail(404, 'STUDY_SOURCE_UNAVAILABLE');
    const selected = catalog.classes.filter(c => body.targetType === 'GRADE' ? c.gradeId === body.targetId : c.id === body.targetId);
    const affected = [];
    let changedClasses = 0, pairedDevices = 0;
    for (const c of selected) {
      const gradeRow = entry(rows, 'GRADE', c.gradeId), localRow = entry(rows, 'CLASS', c.id);
      const grade = gradeRow?.policy, local = localRow?.policy;
      const before = resolveStudyPolicy(grade, local);
      const effective = resolveStudyPolicy(body.targetType === 'GRADE' ? body.policy : grade, body.targetType === 'CLASS' ? body.policy : local);
      const changed = digest(before) !== digest(effective);
      if (changed) { changedClasses++; pairedDevices += c.pairedDevices; }
      const homework = effective.settings?.homework;
      const sourceIds = !homework?.enabled ? [] : homework.sourceMode === 'OwnClass' ? [c.id] : homework.sourceClassIds;
      if (sourceIds.some(id => !catalog.classes.some(known => known.id === id))) fail(409, 'STUDY_SOURCE_UNAVAILABLE');
      affected.push({classId: c.id, gradeId: c.gradeId, name: c.name, pairedDevices: c.pairedDevices, changed, before, effective, sourceIds,
        gradeRevision: gradeRow?.revision ?? 0, classRevision: localRow?.revision ?? 0});
    }
    const explicit = body.displayEdit && h?.enabled && h.sourceMode === 'SelectedClasses' ? h.sourceClassIds : [];
    const allSourceIds = [...new Set([...affected.flatMap(item => item.sourceIds), ...explicit])].sort();
    // The legacy editor shares this school lock. A future fallback or takeover
    // must be based on the same old schedule the administrator reviewed.
    const fallback = affected.filter(row => row.before.source === 'None' || row.effective.source === 'None');
    const legacy = fallback.length ? await repo.legacyNoisePolicies(tx, schoolId, body.termId) : [];
    const oldSchedules = new Map(fallback.flatMap(row => {
      const schedule = legacyFor(legacy, {id: row.classId, gradeId: row.gradeId});
      return schedule.rules.length ? [[row.classId, schedule]] : [];
    }));
    const sources = allSourceIds.length ? await repo.homeworkSources(tx, schoolId, body.termId, allSourceIds) : [];
    const items = affected.map(({sourceIds, gradeId, gradeRevision, classRevision, ...item}) => {
      const homeworkSources = sources.filter(source => source.sourceClassIds.some(id => sourceIds.includes(id)))
        .map(source => ({...source, sourceClassIds: source.sourceClassIds.filter(id => sourceIds.includes(id)).sort()}))
        .sort((a, b) => a.id.localeCompare(b.id));
      const oldSchedule = oldSchedules.get(item.classId);
      const windows = (policy, mode) => body.previewDate ? studyCalendarDay(settingsForCalendar(policy, oldSchedule), body.previewDate, mode).windows : [];
      const legacyNoiseBefore = Boolean(oldSchedule && item.before.source === 'None');
      const legacyNoiseAfter = Boolean(oldSchedule && item.effective.source === 'None');
      return {...item, homeworkSources, legacyNoiseReplaced: legacyNoiseBefore && !legacyNoiseAfter, legacyNoiseBefore, legacyNoiseAfter,
        reviewVersion: digest([item, gradeId, gradeRevision, classRevision, homeworkSources, oldSchedule ?? null]),
        // The legacy editor labels these two columns by start day. Desktop reads the
        // complete calendar day separately, including any continuing window.
        windows: body.previewDate ? studyWindowsForDate(item.effective.settings, body.previewDate) : [],
        examWindows: body.previewDate ? studyWindowsForDate(item.effective.settings, body.previewDate, 'Exam') : [],
        calendarWindows: windows(item.effective, 'Daily'), calendarExamWindows: windows(item.effective, 'Exam'),
        beforeWindows: windows(item.before, 'Daily'), beforeExamWindows: windows(item.before, 'Exam')};
    });
    const revisions = rows.map(row => ({targetType: row.targetType, targetId: row.targetId, revision: row.revision}))
      .sort((a, b) => (a.targetType + a.targetId).localeCompare(b.targetType + b.targetId));
    const result = {termId: body.termId, targetType: body.targetType, targetId: body.targetId, baseRevision: body.expectedRevision,
      policy: body.policy, totalClasses: selected.length, changedClasses, pairedDevices, items, truncated: false,
      previewFingerprint: digest({targetType: body.targetType, targetId: body.targetId, policy: body.policy,
        legacySchedules: [...oldSchedules.entries()].sort(([a], [b]) => a.localeCompare(b)),
        sources: sources.map(source => ({...source, sourceClassIds: [...source.sourceClassIds].sort()})).sort((a,b) => a.id.localeCompare(b.id)),
        classes: selected.map(c => ({id: c.id, gradeId: c.gradeId, pairedDevices: c.pairedDevices})).sort((a,b) => a.id.localeCompare(b.id)),
        policies: revisions, ...(body.displayEdit && {displayEdit: body.displayEdit})}),
      previewDate: body.previewDate || null, limits: STUDY_LIMITS, integration};
    if (body.displayClassId) {
      const item = items.find(row => row.classId === body.displayClassId);
      if (!item) fail(404, 'NOT_FOUND');
      result.display = await display(tx, schoolId, body.termId, item.classId, item.effective, body.previewDate, item.homeworkSources);
    }
    return result;
  }
  return {
    list: (claims, schoolId, termId) => admin(claims, schoolId, async (tx, config) => {
      const catalog = await repo.catalog(tx, schoolId, termId, config);
      const settings = catalog.termId ? await repo.settings(tx, schoolId, catalog.termId) : [];
      return {...catalog,
        limits: STUDY_LIMITS, integration, settings: settings.filter(row => (row.targetType === 'GRADE' ? catalog.grades : catalog.classes).some(t => t.id === row.targetId)).map(row => ({...row, policy: normalizeStudyPolicy(row.policy)}))};
    }),
    display: (claims, schoolId, query) => {
      const {termId, classId, date} = query;
      if (Object.keys(query).length !== 3 || typeof termId !== 'string' || typeof classId !== 'string' ||
          !OPAQUE_ID.test(termId) || !OPAQUE_ID.test(classId) || !validStudyDate(date)) fail(400, 'INVALID_REQUEST');
      return admin(claims, schoolId, async (tx, config) => {
        const catalog = await repo.catalog(tx, schoolId, termId, config);
        const room = catalog.classes.find(row => row.id === classId);
        if (!room) fail(404, 'NOT_FOUND');
        const rows = await repo.settings(tx, schoolId, termId);
        const effective = resolveStudyPolicy(entry(rows, 'GRADE', room.gradeId)?.policy, entry(rows, 'CLASS', room.id)?.policy);
        return display(tx, schoolId, termId, classId, effective, date);
      });
    },
    calendar: (claims, schoolId, query) => {
      const {termId, gradeId, from, days: count = '7'} = query;
      if (!OPAQUE_ID.test(termId || '') || !OPAQUE_ID.test(gradeId || '') || typeof termId !== 'string' || typeof gradeId !== 'string' ||
          typeof count !== 'string' || !/^[1-7]$/.test(count) || !validStudyDate(from) || !validStudyDate(shiftStudyDate(from, Number(count) - 1)) ||
          Object.keys(query).some(key => !['termId', 'gradeId', 'from', 'days'].includes(key))) fail(400, 'INVALID_REQUEST');
      const days = Number(count);
      return admin(claims, schoolId, async (tx, config) => {
        const catalog = await repo.catalog(tx, schoolId, termId, config);
        if (!catalog.grades.some(row => row.id === gradeId)) fail(404, 'NOT_FOUND');
        const rows = await repo.settings(tx, schoolId, termId);
        const grade = entry(rows, 'GRADE', gradeId)?.policy;
        const rooms = catalog.classes.filter(row => row.gradeId === gradeId).map(room => {
          const local = entry(rows, 'CLASS', room.id)?.policy;
          return {room, localMode: local?.mode ?? 'Inherit', effective: resolveStudyPolicy(grade, local)};
        });
        const legacy = rooms.some(row => row.effective.source === 'None') ? await repo.legacyNoisePolicies(tx, schoolId, termId) : [];
        const dates = Array.from({length: days}, (_item, index) => shiftStudyDate(from, index));
        return {termId, gradeId, from, days, classes: rooms.map(({room, localMode, effective}) => {
          const oldSchedule = effective.source === 'None' ? legacyFor(legacy, room) : null;
          const legacyNoise = Boolean(oldSchedule?.rules.length);
          const settings = settingsForCalendar(effective, oldSchedule);
          return {classId: room.id, name: room.name, pairedDevices: room.pairedDevices, source: effective.source,
            localMode, legacyNoise, dates: dates.map(date => ({date, daily: studyCalendarDay(settings, date, 'Daily'),
              exam: studyCalendarDay(settings, date, 'Exam')}))};
        })};
      });
    },
    receipt: (claims, schoolId, requestId) => {
      if (!UUID.test(requestId || '')) fail(400, 'INVALID_REQUEST');
      return admin(claims, schoolId, async tx => {
        const prior = await repo.request(tx, schoolId, requestId);
        if (prior?.actorId !== claims.accountId) fail(404, 'STUDY_REQUEST_NOT_FOUND');
        return prior.result;
      });
    },
    preview: (claims, schoolId, body) => {
      if (!validateStudyWrite(body, true)) fail(400, 'INVALID_REQUEST');
      return admin(claims, schoolId, (tx, config) => prepare(tx, config, schoolId, body));
    },
    save: (claims, schoolId, body) => {
      if (!validateStudyWrite(body)) fail(400, 'INVALID_REQUEST');
      return admin(claims, schoolId, async (tx, config) => {
        const prior = await repo.request(tx, schoolId, body.requestId), fingerprint = digest(body);
        if (prior) {
          if (prior.actorId !== claims.accountId || prior.digest !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT');
          return prior.result;
        }
        const result = {...await prepare(tx, config, schoolId, body), revision: body.expectedRevision + 1, updatedAt: new Date().toISOString()};
        if (result.previewFingerprint !== body.expectedPreviewFingerprint) fail(409, 'STUDY_PREVIEW_CHANGED');
        await repo.save(tx, schoolId, claims.accountId, body, result, fingerprint);
        await tx.npepAudit.create({data: {id: randomUUID(), schoolId, actorId: claims.accountId, action: 'STUDY_SETTING_SAVED', objectId: body.targetId}});
        return result;
      });
    },
  };
}
