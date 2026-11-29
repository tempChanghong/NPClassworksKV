const jsType = /^(?:application|text)\/(?:x-)?javascript(?:;|$)/i;

async function responseOf(origin, path, type) {
  const response = await fetch(new URL(path, origin), {redirect: 'error', signal: AbortSignal.timeout(3000)});
  if (response.status !== 200 || !type.test(response.headers.get('content-type') || '')) {
    throw new Error(`前端资源 ${path} 返回意外的 HTTP 状态或类型`);
  }
  return response;
}

export async function checkFrontend(origin, expectedRelease = '') {
  const [index, worker] = await Promise.all([
    responseOf(origin, '/index.html', /^text\/html(?:;|$)/i),
    responseOf(origin, '/sw.js', jsType),
  ]);
  if ([index, worker].some(response => !/\bno-(?:cache|store)\b/i.test(response.headers.get('cache-control') || ''))) {
    throw new Error('网页或 Service Worker 缺少重新验证缓存的响应头');
  }
  await worker.body?.cancel();
  const html = await index.text();
  const entry = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)]
    .map(match => new URL(match[1], origin))
    .find(url => url.origin === new URL(origin).origin && /^\/assets\/[^/]+\.js$/.test(url.pathname));
  if (!entry) throw new Error('前端入口未声明可用的 JavaScript 文件');
  const script = await responseOf(origin, entry.pathname, jsType);
  await script.body?.cancel();
  if (expectedRelease) {
    const marker = html.match(/<meta\b[^>]*\bname=["']npclassworks-release-commit["'][^>]*\bcontent=["']([0-9a-f]{40})["'][^>]*>/i)?.[1];
    if (marker !== expectedRelease) throw new Error('前端入口实际运行的发布提交与升级计划不一致');
    const response = await responseOf(origin, '/.well-known/npclassworks-deployment.json', /^application\/json(?:;|$)/i);
    const declaration = await response.json();
    if (declaration?.schemaVersion !== 1 || declaration.releaseCommit !== expectedRelease) {
      throw new Error('前端实际运行的发布提交与升级计划不一致');
    }
  }
}

if (process.argv[1] === '-') {
  try {
    await checkFrontend('http://frontend', process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
