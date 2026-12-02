import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {connectionDiagnostics} from '../domain/npep/connectionDiagnostics.js';
import {createNpepRouter} from '../routes/v2/npep.js';

test('connection telemetry bounds volume, records slow/failed/aborted requests, and never exports arbitrary strings', () => {
  const entries = []; let ms = 0;
  const middleware = connectionDiagnostics({write: entry => entries.push(entry), clock: () => ms});
  function complete({status = 200, elapsed = 0, abort = false, path = '/device/status', code = 'TEMPORARILY_UNAVAILABLE', id = randomUUID()} = {}) {
    const res = new EventEmitter(); res.statusCode = status;
    const req = {path, npepDiagnosticError: code, get: () => id, body: {password: 'PRIVATE'}, headers: {authorization: 'PRIVATE'}};
    let next = 0; middleware(req, res, () => next++); assert.equal(next, 1);
    ms += elapsed; res.writableFinished = !abort; res.emit(abort ? 'close' : 'finish'); res.emit('close');
  }
  complete(); assert.equal(entries.length, 0);
  complete({elapsed: 2100}); assert.equal(entries.at(-1).outcome, 'Slow');
  complete({status: 503}); assert.equal(entries.at(-1).error, 'TEMPORARILY_UNAVAILABLE');
  complete({status: 401, code: 'AUTH_INVALID'}); assert.equal(entries.at(-1).error, 'AUTH_INVALID');
  complete({abort: true}); assert.equal(entries.at(-1).outcome, 'Aborted'); assert.equal(entries.at(-1).httpStatus, null);
  complete({status: 503, path: '/schools/PRIVATE/study-settings?secret=PRIVATE', code: 'PRIVATE', id: 'PRIVATE'});
  assert.equal(entries.at(-1).requestId, null); assert.equal(entries.at(-1).error, 'UNKNOWN');
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE|password|authorization|secret=/);
  for (let i = 0; i < 125; i++) complete({status: 503});
  assert.equal(entries.length, 120);
  ms += 60000; complete({status: 503}); assert.equal(entries.length, 121); assert.equal(entries.at(-1).suppressedSinceLast, 10);
  let passed = false;
  const res = new EventEmitter(); res.statusCode = 503;
  connectionDiagnostics({write: () => { throw new Error('sink failure'); }})(
    {path: '/info', get: () => null}, res, () => { passed = true; });
  assert.doesNotThrow(() => res.emit('finish')); assert.equal(passed, true);
});

test('real NPEP router records redacted 503 correlation without leaking a database error or changing the wire reply', async t => {
  const entries = [], id = randomUUID();
  const app = express();
  app.use('/api/v2/npep', createNpepRouter({client: {$transaction() { throw new Error('PRIVATE database password'); }},
    deployment() { throw new Error('PRIVATE deployment path'); }, diagnosticLog: entry => entries.push(entry)}));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/npep/info`, {
    headers: {'X-NPEP-Version': '0.1', 'X-Request-Id': id, authorization: 'Bearer PRIVATE'}, signal: AbortSignal.timeout(5000)});
  const body = await response.json();
  assert.equal(response.status, 503); assert.equal(body.error.code, 'TEMPORARILY_UNAVAILABLE'); assert.equal(body.requestId, id);
  assert.equal(entries.length, 1); assert.equal(entries[0].requestId, id); assert.equal(entries[0].endpoint, 'Info');
  assert.doesNotMatch(JSON.stringify({entries, body}), /PRIVATE|password|authorization|deployment path/);
});

test('notification omissions stay throttled and leave the two snapshot failure codes distinct', () => {
  const entries = [];
  let ms = 0;
  const middleware = connectionDiagnostics({write: entry => entries.push(entry), clock: () => ms});
  function complete(statusCode, path, code = null) {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.writableFinished = true;
    middleware({path, npepLegacyNoticeOmitted: true, npepDiagnosticError: code, get: () => null,
      body: {notice: 'PRIVATE'}}, res, () => {});
    res.emit('finish');
  }
  complete(200, '/info');
  complete(200, '/device/notifications');
  complete(200, '/device/notifications');
  complete(503, '/device/notifications', 'SNAPSHOT_LIMIT_EXCEEDED');
  complete(503, '/device/notifications', 'RECEIPT_CAPACITY_EXCEEDED');
  assert.deepEqual(entries.map(({outcome, error}) => [outcome, error]), [
    ['Degraded', 'NOTICE_ITEM_LIMIT_EXCEEDED'],
    ['Rejected', 'SNAPSHOT_LIMIT_EXCEEDED'],
    ['Rejected', 'RECEIPT_CAPACITY_EXCEEDED'],
  ]);
  ms += 60000;
  complete(200, '/device/notifications');
  assert.equal(entries.length, 4);
  assert.equal(entries.at(-1).error, 'NOTICE_ITEM_LIMIT_EXCEEDED');
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE/);
});

test('snapshot diagnostics distinguish restart, expiry, and content problems without retaining request data', () => {
  const entries = [];
  const middleware = connectionDiagnostics({write: entry => entries.push(entry)});
  const homework = '/device/study-settings/homework';
  const notifications = '/device/notifications';
  const cases = [
    [homework, 409, 'HOMEWORK_CHANGED', 'StudySettings'],
    [homework, 429, 'RATE_LIMITED', 'StudySettings'],
    [homework, 503, 'HOMEWORK_LIMIT_EXCEEDED', 'StudySettings'],
    [homework, 503, 'INVALID_HOMEWORK_CONTENT', 'StudySettings'],
    [notifications, 410, 'SNAPSHOT_EXPIRED', 'Notifications'],
    [notifications, 409, 'SNAPSHOT_INVALIDATED', 'Notifications'],
  ];
  for (const [path, statusCode, code] of cases) {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.writableFinished = true;
    middleware({path, npepDiagnosticError: code, get: () => null,
      body: {content: 'PRIVATE'}, query: {cursor: 'PRIVATE'}}, res, () => {});
    res.emit('finish');
  }
  assert.deepEqual(entries.map(({endpoint, httpStatus, error}) => [endpoint, httpStatus, error]),
    cases.map(([, statusCode, code, endpoint]) => [endpoint, statusCode, code]));
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE|cursor|content/);
});
