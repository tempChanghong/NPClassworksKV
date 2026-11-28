import {studyScheduleForMode, studyWindowsForDate, validStudyDate} from './studySettings.js';

const dayMs = 86400000;
export function shiftStudyDate(date, days) {
  return new Date(Date.parse(date + 'T00:00:00Z') + dayMs * days).toISOString().slice(0, 10);
}

// A calendar cell includes a window still in progress from the previous
// school day. The published schedule and Host retain its original start date.
export function studyCalendarDay(settings, date, mode) {
  const schedule = studyScheduleForMode(settings, mode);
  const exception = schedule?.exceptions.find(row => row.date === date);
  const prior = shiftStudyDate(date, -1);
  const midnight = date + 'T00:00:00';
  const windows = validStudyDate(prior) ? studyWindowsForDate(settings, prior, mode).filter(row => row.end > midnight) : [];
  for (const span of studyWindowsForDate(settings, date, mode)) {
    const previous = windows.at(-1);
    if (previous && span.start <= previous.end) {
      if (span.end > previous.end) previous.end = span.end;
    } else windows.push(span);
  }
  return {weekday: exception?.weekday ?? (new Date(midnight + 'Z').getUTCDay() || 7), exception: exception?.kind ?? null, windows};
}
