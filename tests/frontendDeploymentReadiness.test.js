import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import {checkFrontend} from '../deploy/check-frontend.mjs';

test('checks the actual static files, revalidation and exact running web release before publication', async t => {
  const commit = 'a'.repeat(40);
  let shownCommit = commit, shellCommit = commit, workerType = 'application/javascript', entryStatus = 200, cache = 'no-cache';
  const server = createServer((req, res) => {
    switch (req.url) {
      case '/index.html':
        res.writeHead(200, {'Content-Type': 'text/html', 'Cache-Control': cache});
        return res.end(`<meta name="npclassworks-release-commit" content="${shellCommit}"><script type="module" crossorigin src="./assets/app-1234.js"></script>`);
      case '/sw.js':
        res.writeHead(200, {'Content-Type': workerType, 'Cache-Control': cache});
        return res.end('/* service worker */');
      case '/assets/app-1234.js':
        res.writeHead(entryStatus, {'Content-Type': 'text/javascript'});
        return res.end('export {};');
      case '/.well-known/npclassworks-deployment.json':
        res.writeHead(200, {'Content-Type': 'application/json'});
        return res.end(JSON.stringify({schemaVersion: 1, releaseCommit: shownCommit}));
      default: res.writeHead(404); return res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {server.close(resolve); server.closeAllConnections();}));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await checkFrontend(origin, commit);
  shellCommit = 'b'.repeat(40);
  await assert.rejects(checkFrontend(origin, commit), /入口.*不一致/);
  shellCommit = commit;
  shownCommit = 'b'.repeat(40);
  await assert.rejects(checkFrontend(origin, commit), /不一致/);
  shownCommit = undefined;
  await checkFrontend(origin);
  workerType = 'text/html';
  await assert.rejects(checkFrontend(origin), /sw.js/);
  workerType = 'application/javascript';
  entryStatus = 404;
  await assert.rejects(checkFrontend(origin), /app-1234.js/);
  entryStatus = 200;
  cache = 'public, max-age=3600';
  await assert.rejects(checkFrontend(origin), /缓存/);
});
