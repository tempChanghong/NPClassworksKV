import {Worker} from 'node:worker_threads';
import {mkdir, writeFile, readFile, rename, unlink, lstat, realpath} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fail, UUID} from '../domain/npep/wire.js';
import {jpegDimensions, photoHash, PHOTO_LIMITS} from '../domain/npep/studyPhotos.js';
let workers = 0;
const comparisonPath = value => process.platform === 'win32' ? value.toLowerCase() : value;
const startPhotoWorker = bytes => new Worker(new URL('./npepPhotoImageWorker.js', import.meta.url), {workerData: bytes,
  execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16}});
export async function sanitizePhoto(bytes, startWorker = startPhotoWorker) {
  jpegDimensions(bytes);
  if (workers >= 2) fail(503, 'PHOTO_ENCODER_BUSY');
  workers++;
  try {
    return await new Promise((resolve, reject) => {
      const worker = startWorker(bytes);
      let done = false;
      const finish = (error, result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // A worker cleanup failure must not become an unhandled rejection in the server.
        void worker.terminate().catch(() => {});
        if (error) reject(error);
        else resolve(result);
      };
      const encodingFailure = (code = 'INVALID_PHOTO') => Object.assign(new Error(code), {photoEncoding: true});
      const timer = setTimeout(() => finish(encodingFailure('PHOTO_ENCODING_TIMEOUT')), 5000);
      worker.once('message', result => {
        if (done) return;
        if (!(result?.bytes instanceof Uint8Array) || result.error) return finish(encodingFailure());
        finish(null, {bytes: Buffer.from(result.bytes), width: result.width, height: result.height});
      });
      worker.once('error', () => finish(encodingFailure()));
      worker.once('exit', () => finish(encodingFailure()));
    });
  } finally { workers--; }
}
export class NpepPhotoStore {
  constructor(root = process.env.NPEP_PHOTO_STORAGE_DIR || path.resolve('.data/npep-photos')) {
    this.root = path.resolve(root);
    const publicRoot = comparisonPath(path.resolve('public')), normalizedRoot = comparisonPath(this.root);
    if (normalizedRoot === publicRoot || normalizedRoot.startsWith(publicRoot + path.sep)) throw new Error('Photo storage must be private');
  }
  file(id) { if (!UUID.test(id || '')) fail(400, 'INVALID_REQUEST'); return path.join(this.root, id.slice(0, 2), id + '.jpg'); }
  async checkDirectory(directory) {
    const actual = comparisonPath(await realpath(directory));
    const publicRoot = comparisonPath(await realpath(path.resolve('public')).catch(e => {if(e.code==='ENOENT')return path.resolve('public');throw e;}));
    if (actual === publicRoot || actual.startsWith(publicRoot + path.sep) || (await lstat(directory)).isSymbolicLink()) fail(503, 'PHOTO_STORAGE_NOT_PRIVATE');
  }
  async put(id, bytes) {
    if (bytes.length > PHOTO_LIMITS.maxBytes) fail(400, 'INVALID_PHOTO');
    const target = this.file(id); await mkdir(path.dirname(target), {recursive: true, mode: 0o700});
    await this.checkDirectory(this.root); await this.checkDirectory(path.dirname(target));
    const temp = target + '.' + randomUUID() + '.tmp';
    try { await writeFile(temp, bytes, {flag: 'wx', mode: 0o600}); await rename(temp, target); }
    finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  }
  async read(id, expectedHash) {
    const filename = this.file(id), stat = await lstat(filename);
    await this.checkDirectory(this.root); await this.checkDirectory(path.dirname(filename));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > PHOTO_LIMITS.maxBytes) fail(404, 'PHOTO_UNAVAILABLE');
    const bytes = await readFile(filename);
    if (photoHash(bytes) !== expectedHash) fail(404, 'PHOTO_UNAVAILABLE');
    return bytes;
  }
  async remove(id) {
    const file=this.file(id);
    try { await this.checkDirectory(this.root); await this.checkDirectory(path.dirname(file)); await unlink(file); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
