import {open, stat} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {OPAQUE_ID, UUID} from './wire.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k));
const uint = n => Number.isSafeInteger(n) && n >= 0;
const uuid = value => typeof value === 'string' && UUID.test(value);
const part = '(?:0|[1-9][0-9]{0,4})';
const versionPattern = new RegExp('^' + part + '(?:\\.' + part + '){3}$');
export const validVersion = value => typeof value === 'string' && versionPattern.test(value) && value.split('.').every(n => Number(n) <= 65535);
export function compareVersion(a, b) {
  const left=a.split('.').map(Number), right=b.split('.').map(Number);
  for (let i=0;i<4;i++) if (left[i] !== right[i]) return left[i]-right[i];
  return 0;
}

// Old N1 status carries an informational label, e.g. "v1.1.10 · EVA-02（二号机）".
export function statusVersionMatches(label,runningVersion,{requireEvidence=false}={}) {
  const match = typeof label === 'string' && /^v?(\d+\.\d+\.\d+(?:\.\d+)?)(?=$|\s|\+)/.exec(label);
  if (!match) return !requireEvidence;
  const version=match[1], short=version.split('.').length===3;
  if (!validVersion(short ? version+'.0' : version)) return !requireEvidence;
  return short ? runningVersion.startsWith(version+'.') : runningVersion===version;
}

export function validAdminUpdate(body) {
  if (!object(body) || !uuid(body.requestId) || !uint(body.expectedRevision)) return false;
  const keys=['requestId','expectedRevision','action'];
  if (Object.hasOwn(body,'bindingId') || Object.hasOwn(body,'bindingRevision')) {
    if (typeof body.bindingId !== 'string' || !OPAQUE_ID.test(body.bindingId) ||
        !uint(body.bindingRevision) || body.bindingRevision < 1) return false;
    keys.push('bindingId','bindingRevision');
  }
  switch (body.action) {
    case 'ENROLL':
    case 'CANCEL': return exact(body,keys);
    case 'APPROVE': return exact(body,[...keys,'targetVersion']) && validVersion(body.targetVersion);
    case 'WITHDRAW_INVITATION': return exact(body,[...keys,'enrollmentId']) && uuid(body.enrollmentId);
    default: return false;
  }
}

export function readSoftwareUpdateReceiptQuery(query) {
  if (!exact(query,['bindingId','bindingRevision','expectedRevision']) ||
      typeof query.bindingId !== 'string' || !OPAQUE_ID.test(query.bindingId)) return null;
  const readRevision = value => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,15})$/.test(value) ? Number(value) : NaN;
  const bindingRevision = readRevision(query.bindingRevision), expectedRevision = readRevision(query.expectedRevision);
  return uint(bindingRevision) && bindingRevision > 0 && uint(expectedRevision) ? {bindingId:query.bindingId,bindingRevision,expectedRevision} : null;
}

export function validUpdateExchange(body) {
  if (!exact(body,['requestId','context','sequence','runningVersion','localConsent','consentEnrollmentId','receipt']) ||
      !uuid(body.requestId) || !uint(body.sequence) || body.sequence < 1 || !validVersion(body.runningVersion) ||
      typeof body.localConsent !== 'boolean' || (body.localConsent ? !uuid(body.consentEnrollmentId) : body.consentEnrollmentId !== null)) return false;
  const {context,receipt}=body;
  if (!exact(context,['identity','runId','sessionId','statusEpoch']) || !uuid(context.runId) || !uuid(context.sessionId) ||
      !uint(context.statusEpoch) || context.statusEpoch < 1 || !object(context.identity)) return false;
  return receipt === null || exact(receipt,['planId','state','reason']) && uuid(receipt.planId) &&
    ['DEFERRED','INSTALLING','AWAITING_RESTART','FAILED'].includes(receipt.state) &&
    (receipt.reason === null || typeof receipt.reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(receipt.reason));
}

function validRelease(entry) {
  if (!exact(entry,['version','url','sha256','sizeBytes']) || !validVersion(entry.version) ||
      typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 1 || entry.sizeBytes > 4*1024**3 ||
      typeof entry.url !== 'string' || !/^https:\/\//i.test(entry.url) || entry.url.length > 2048 ||
      /[\s\p{Cc}\p{Cf}\\]/u.test(entry.url)) return false;
  try {
    const url = new URL(entry.url);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

export async function readUpdateCatalog(path = process.env.NPEP_UPDATE_CATALOG_FILE) {
  if (!path) return {status:'NOT_CONFIGURED',releases:[]};
  let file;
  try {
    if (!isAbsolute(path)) throw new Error();
    file=await open(path,'r');
    const before=await file.stat({bigint:true});
    const limit=256*1024;
    if (!before.isFile() || before.size>BigInt(limit)) throw new Error();
    const buffer=Buffer.allocUnsafe(Number(before.size)+1);
    let offset=0;
    while (offset<buffer.length) {
      const {bytesRead}=await file.read(buffer,offset,buffer.length-offset,offset);
      if (!bytesRead) break;
      offset+=bytesRead;
    }
    const current=await stat(path,{bigint:true});
    if (BigInt(offset)!==before.size || current.dev!==before.dev || current.ino!==before.ino ||
        current.mtimeNs!==before.mtimeNs || current.ctimeNs!==before.ctimeNs || current.size!==before.size) throw new Error();
    const json=JSON.parse(buffer.toString('utf8',0,offset));
    if (!exact(json,['releases']) || !Array.isArray(json.releases) || json.releases.length>256 ||
        !json.releases.every(validRelease) || new Set(json.releases.map(row=>row.version)).size!==json.releases.length) throw new Error();
    return {status:'AVAILABLE',releases:json.releases.sort((a,b)=>compareVersion(b.version,a.version))};
  } catch { return {status:'UNAVAILABLE',releases:[]}; }
  finally { if (file) await file.close(); }
}
