import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request, Server } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Duplex, Readable } from 'node:stream';
import { test } from 'node:test';
import { generateMagiusImage, tasksEndpoint } from './magius.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
const referencePng = 'iVBORw0KGgoAAAANSUhEUgAAAAkAAAAQCAIAAABLKsIUAAAAD0lEQVR4nGNgGAUMQxgAAAHAAAEae3ByAAAAAElFTkSuQmCC';
const password = 'Test-Admin!98765';
const basePrompt = '本地模拟测试提示词';
const auth = (token) => ({ Authorization: 'Bearer ' + token });

function socketPair() {
  let client;
  let server;
  const socket = (peer) => new Duplex({
    read() {},
    write(chunk, _encoding, done) { peer().push(chunk); done(); },
    final(done) { peer().push(null); done(); },
    allowHalfOpen: true
  });
  client = socket(() => server);
  server = socket(() => client);
  for (const stream of [client, server]) {
    stream.setTimeout = () => stream;
    stream.setNoDelay = () => stream;
  }
  return { client, server };
}

function localRequest(app, path, options = {}) {
  return new Promise((resolve, reject) => {
    const { client, server } = socketPair();
    app.emit('connection', server);
    const req = request('http://localhost' + path, {
      ...options,
      createConnection: () => client,
      headers: { ...options.headers, Connection: 'close' }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }));
        client.destroy();
        server.destroy();
      });
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

async function waitFor(callback) {
  const end = Date.now() + 10000;
  do {
    const result = await callback();
    if (result) return result;
    await sleep(30);
  } while (Date.now() < end);
  throw new Error('等待本地服务或任务完成超时。');
}

async function createFixture(t, legacy, magius = false) {
  const dataDir = await mkdtemp(join(tmpdir(), 'image-studio-test-'));
  if (legacy) await writeFile(join(dataDir, 'store.json'), JSON.stringify(legacy));
  const requests = [];
  const pending = [];
  let timedOut = false;
  // 异步任务协议由 config 的 asyncTasks 开关启用（不再按域名）：
  // magius 测试时生成一份临时 models.json，把 gpt 的 asyncTasks 置为 true。
  let modelConfigPath = '';
  if (magius) {
    modelConfigPath = join(dataDir, 'models.async.json');
    const baseConfig = JSON.parse(await readFile(new URL('../config/models.json', import.meta.url), 'utf8'));
    for (const model of baseConfig.models) {
      if (model.id === 'gpt') model.asyncTasks = true;
    }
    await writeFile(modelConfigPath, JSON.stringify(baseConfig));
  }
  // DISABLE_SSRF_GUARD：测试用假域名（*.test）无法解析，需显式放行内网校验。
  const env = { DATA_DIR: dataDir, SKIP_TUNNEL: '1', SKIP_AUTO_BUILD: '1', DISABLE_SSRF_GUARD: '1', DEFAULT_ADMIN_PASSWORD: password, MAX_RUNNING_JOBS: '2', MAX_QUEUED_JOBS: '5', UPSTREAM_TIMEOUT_MS: magius ? '7500' : '700', ...(modelConfigPath ? { MODEL_CONFIG_PATH: modelConfigPath } : {}) };
  const keys = Object.keys(process.env).filter((key) => /^(?:DEFAULT_|GPT_IMAGE_API_KEY$|XAI_API_KEY$|APP_TOKEN_SECRET$)/i.test(key));
  const previous = new Map([...keys, ...Object.keys(env)].map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  // 请求通过 HTTP 内存流经过 Express，测试不会监听端口或访问真实上游。
  const baseUrl = magius ? 'https://img.magius-wing.me/v1' : 'https://image-upstream.test/v1';
  // 备用供应商：主上游 5xx 时用于验证故障顺延（见「主上游失败时按顺序顺延到备用供应商」用例）。
  const fallbackUrls = ['https://backup-one.test/v1', 'https://backup-two.test/v1'];
  const allowedPrefixes = [baseUrl + '/', ...fallbackUrls.map((url) => url + '/')];
  const magiusTasks = new Map();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const requestUrl = String(url);
    assert.ok(allowedPrefixes.some((prefix) => requestUrl.startsWith(prefix)), '上游必须使用本地模拟域名');
    // 备用供应商的 URL 去掉域名后路径与主上游一致（/v1/...），因此 pathname 直接复用。
    const path = new URL(requestUrl).pathname;
    const host = new URL(requestUrl).host;
    const key = new Headers(options.headers).get('authorization');
    let body = options.body ? {} : null;
    if (options.body instanceof FormData) {
      const form = options.body;
      const images = form.getAll(magius ? 'image' : 'image[]');
      const references = await Promise.all(images.map(async (image) => Buffer.from(await image.arrayBuffer()).toString('base64')));
      body = { model: form.get('model'), prompt: form.get('prompt'), size: form.get('size'), reference: references[0], references, format: form.get('response_format') };
      if (magius) assert.equal(form.has('image[]'), false);
    } else if (typeof options.body === 'string') {
      body = JSON.parse(options.body);
    }
    requests.push({ path, host, key, body, redirect: options.redirect });
    // 主上游模拟 503 驱动顺延；「primary + backup-one 都 503」再驱动顺延到第二个备用。
    if (host === 'image-upstream.test' && ['主上游 500 顺延到备用', '备用逐级顺延', '全部上游失败'].includes(body?.prompt)) {
      return Response.json({ error: { message: 'upstream temporarily unavailable' } }, { status: 503 });
    }
    if (host === 'backup-one.test' && ['备用逐级顺延', '全部上游失败'].includes(body?.prompt)) {
      return Response.json({ error: { message: 'backup one temporarily unavailable' } }, { status: 502 });
    }
    if (host === 'backup-two.test' && body?.prompt === '全部上游失败') {
      return Response.json({ error: { message: 'backup two temporarily unavailable' } }, { status: 503 });
    }
    if (magius && path === '/v1/images/tasks') {
      if (body.prompt === '提交结果未知测试') throw new Error('网络中断');
      const id = 'task-' + magiusTasks.size;
      magiusTasks.set(id, { prompt: body.prompt, polls: 0 });
      return Response.json({ id, status: 'running', poll_url: 'https://untrusted.test/poll' });
    }
    if (magius && path.startsWith('/v1/images/tasks/')) {
      const task = magiusTasks.get(path.split('/').at(-1));
      task.polls += 1;
      if (task.prompt === '上游拒绝任务测试') return Response.json({ status: 'failed', error: '模拟生图失败' });
      if (task.prompt === '上游限流后完成' && task.polls === 1) return Response.json({}, { status: 429 });
      if (task.prompt === '上游限流后完成' && task.polls === 2) return Response.json({ status: 'running', url: 'https://untrusted.test/not-ready' });
      if (task.prompt === '完成但缺少图链') return Response.json({ status: 'succeeded', poll_url: 'https://untrusted.test/poll' });
      return Response.json({ status: 'succeeded', url: 'https://8.8.8.8/result.png' });
    }
    if (path === '/v1/models') return Response.json({ data: [{ id: 'gpt-image-2.6' }] });
    if (body.prompt === '拒绝当前尺寸') return Response.json({ error: { message: 'size invalid' } }, { status: 400 });
    if (path === '/v1/responses') return Response.json({ output: [{ type: 'image_generation_call', result: png }] });
    if (body.prompt === '并发队列测试') await new Promise((resolve) => pending.push(resolve));
    if (body.prompt === '请求超时测试') await new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => {
        timedOut = true;
        reject(options.signal.reason);
      }, { once: true });
    });
    if (path === '/v1/chat/completions') return Response.json({ choices: [{ message: { content: '![图片](data:image/png;base64,' + png + ')' } }] });
    return Response.json({ data: [{ b64_json: png }] });
  });
  let app;
  const listen = t.mock.method(Server.prototype, 'listen', function () { app = this; return this; });
  try {
    await import(magius ? './index.js?magius' : legacy ? './index.js?legacy' : './index.js');
  } finally {
    listen.mock.restore();
  }
  assert.ok(app, '服务未创建 HTTP 处理器');
  const fetch = (path, options) => localRequest(app, path, options);
  const api = async (path, { method = 'GET', token, body, expected = 200 } = {}) => {
    const headers = token ? auth(token) : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    const text = await response.text();
    assert.equal(response.status, expected, method + ' ' + path + '\n' + text);
    return JSON.parse(text);
  };
  const submit = async (token, payload, expected = 202) => api('/api/jobs', { method: 'POST', token, expected, body: { providerId: 'gpt', method: 'generations', generationType: 'text-to-image', prompt: basePrompt, resolution: '4k', ratio: '16:9', ...payload } });
  const finish = (token, id) => waitFor(async () => {
    const { job } = await api('/api/jobs/' + id, { token });
    return ['completed', 'failed'].includes(job.status) && job;
  });
  return { api, submit, finish, requests, fetch, pending, timedOut: () => timedOut, dataDir, baseUrl };
}

test('生图接口和存储集成验证', { timeout: 30000 }, async (t) => {
  const f = await createFixture(t);
  const admin = await f.api('/api/auth/login', { method: 'POST', body: { username: 'admin', password } });
  const member = await f.api('/api/auth/register', { method: 'POST', expected: 201, body: { username: 'member', password: 'member-test' } });
  const other = await f.api('/api/auth/register', { method: 'POST', expected: 201, body: { username: 'other', password: 'other-test' } });
  const token = member.token;
  const credentials = { baseUrl: f.baseUrl, apiKey: 'fake-gpt-api-key', grokBaseUrl: f.baseUrl, grokApiKey: 'fake-grok-api-key', responsesModel: 'mock-responses', chatModel: 'mock-chat' };
  const settings = (value) => f.api('/api/settings', { method: 'PUT', token, body: value });
  let generated;
  let edit;
  let siblings;

  await t.test('账号认证、配置遮蔽及共享密钥隔离', async () => {
    await f.api('/api/me', { expected: 401 });
    await f.api('/api/me?token=' + token, { expected: 401 });
    await f.api('/api/admin/users', { token, expected: 403 });
    await f.api('/api/diagnostics/client', { method: 'POST', token, body: { event: 'test' }, expected: 403 });
    const users = await f.api('/api/admin/users', { token: admin.token });
    // 管理员视角：密码列可解密显示（仅管理员接口返回），但永远不返回哈希值。
    assert.ok(users.users.every((user) => !('passwordHash' in user)));
    assert.equal(users.users.find((user) => user.username === 'member')?.password, 'member-test');
    const { settings: masked } = await settings(credentials);
    assert.notEqual(masked.apiKey, credentials.apiKey);
    assert.notEqual(masked.grokApiKey, credentials.grokApiKey);
    await settings(masked);
    await settings({ baseUrl: masked.baseUrl, apiKey: masked.apiKey });
    const { settings: saved } = await f.api('/api/settings', { token });
    assert.equal(saved.grokApiKey, masked.grokApiKey);
    assert.equal(saved.grokBaseUrl, masked.grokBaseUrl);
    await f.api('/api/admin/settings', { method: 'PUT', token: admin.token, body: { grokBaseUrl: credentials.grokBaseUrl, grokApiKey: credentials.grokApiKey } });
    const modelList = await f.api('/api/settings/models', { method: 'POST', token, body: { providerId: 'gpt' } });
    assert.deepEqual(modelList.models, ['gpt-image-2.6']);
    assert.equal(f.requests.at(-1).key, 'Bearer ' + credentials.apiKey);
    await f.api('/api/admin/settings', { method: 'PUT', token: admin.token, body: { baseUrl: 'https://other-upstream.test/v1', apiKey: 'shared-test-api-key' } });
    const { settings: defaults } = await f.api('/api/admin/settings', { token: admin.token });
    assert.equal(defaults.grokApiKey, masked.grokApiKey);
    await f.api('/api/settings', { method: 'PUT', token: other.token, body: { baseUrl: f.baseUrl } });
    const count = f.requests.length;
    await f.submit(other.token, {}, 400);
    assert.equal(f.requests.length, count);
    const stored = JSON.parse(await readFile(join(f.dataDir, 'store.json'), 'utf8'));
    assert.ok(stored.users.every((user) => !('password' in user) && typeof user.passwordHash === 'string'));
  });

  await t.test('Images、Edits、Responses、Chat 和 Grok 传递尺寸', async () => {
    const create = async (payload) => {
      const { job } = await f.submit(token, payload);
      const complete = await f.finish(token, job.id);
      assert.equal(complete.status, 'completed', complete.error);
      return complete;
    };
    generated = await create({});
    assert.equal(generated.size, '3840x2160');
    assert.equal(f.requests.at(-1).path, '/v1/images/generations');
    assert.equal(f.requests.at(-1).body.size, '3840x2160');
    assert.equal(f.requests.at(-1).body.model, 'gpt-image-2.6');
    ({ jobs: siblings } = await f.submit(token, { generationType: 'image-to-image', ratio: 'original', resolution: '2k', imageCount: 2, inputImages: [{ dataUrl: 'data:image/png;base64,' + referencePng, width: 9, height: 16, name: 'reference.png' }] }));
    const edits = await Promise.all(siblings.map((job) => f.finish(token, job.id)));
    for (const job of edits) assert.equal(job.status, 'completed', job.error);
    [edit] = edits;
    assert.equal(edit.size, '1152x2048');
    assert.equal(f.requests.at(-1).path, '/v1/images/edits');
    assert.equal(f.requests.at(-1).body.size, '1152x2048');
    assert.equal(f.requests.at(-1).body.model, 'gpt-image-2.6');
    assert.equal(f.requests.at(-1).body.reference, referencePng);
    for (const [method, endpoint] of [['responses', '/v1/responses'], ['chat', '/v1/chat/completions']]) {
      const result = await create({ method, ratio: '1:1', resolution: '1k' });
      assert.equal(result.size, '1024x1024');
      assert.equal(f.requests.at(-1).path, endpoint);
      assert.equal(f.requests.at(-1).body.tools[0].size, '1024x1024');
      assert.equal(f.requests.at(-1).body.tools[0].model, 'gpt-image-2.6');
    }
    await settings({ ...credentials, chatModel: '' });
    await create({ method: 'auto', resolution: '2k' });
    assert.equal(f.requests.at(-1).path, '/v1/responses');
    await create({ providerId: 'grok', ratio: '21:9', resolution: '2k' });
    assert.equal(f.requests.at(-1).body.aspect_ratio, '21:9');
    assert.equal(f.requests.at(-1).body.resolution, '2k');
    assert.equal(f.requests.at(-1).key, 'Bearer ' + credentials.grokApiKey);
  });

  await t.test('规则拒绝及上游失败不自动降级', async () => {
    const before = f.requests.length;
    for (const payload of [{ resolution: '8k' }, { ratio: 'original' }, { providerId: 'grok' }, { generationType: 'image-to-image', inputImages: Array(17).fill(png) }]) await f.submit(token, payload, 400);
    assert.equal(f.requests.length, before);
    const { job } = await f.submit(token, { prompt: '拒绝当前尺寸' });
    const failed = await f.finish(token, job.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /size invalid/);
    assert.equal(f.requests.length, before + 1);
    assert.equal(f.requests.at(-1).body.size, '3840x2160');
  });

  await t.test('历史分组、图片读取和引用去重', async () => {
    const history = await f.api('/api/history', { token });
    assert.ok(history.groups.some((group) => group.length === 2 && group[0].batchId === edit.batchId));
    assert.deepEqual((await f.api('/api/history', { token: other.token })).groups, []);
    assert.equal((await f.fetch(generated.imageUrl + '?token=' + token)).status, 401);
    const image = await f.fetch(generated.imageUrl, { headers: auth(token) });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), png);
    const referenceUrl = edit.inputImages[0].dataUrl;
    const blocked = await f.fetch(referenceUrl, { headers: auth(other.token) });
    assert.equal(blocked.status, 404);
    await blocked.text();
    assert.equal((await readdir(join(f.dataDir, 'images'))).length, 2);
    assert.ok(!(await readFile(join(f.dataDir, 'store.json'), 'utf8')).includes(png));
    await f.api('/api/jobs/' + edit.id, { method: 'DELETE', token: admin.token });
    const sibling = await f.finish(token, siblings[1].id);
    const remaining = await f.fetch(sibling.inputImages[0].dataUrl, { headers: auth(token) });
    assert.equal(remaining.status, 200);
    assert.equal(Buffer.from(await remaining.arrayBuffer()).toString('base64'), referencePng);
    await f.api('/api/jobs/' + sibling.id, { method: 'DELETE', token: admin.token });
    assert.equal((await readdir(join(f.dataDir, 'images'))).length, 1);
  });

  await t.test('并发上限、排队和上游请求超时', async () => {
    const { jobs } = await f.submit(token, { imageCount: 3, prompt: '并发队列测试' });
    await waitFor(() => f.pending.length === 2);
    const { jobs: active } = await f.api('/api/jobs/active', { token });
    assert.equal(active.filter((job) => job.status === 'running').length, 2);
    assert.equal(active.filter((job) => job.status === 'queued').length, 1);
    f.pending.shift()();
    await waitFor(() => f.pending.length === 2);
    f.pending.splice(0).forEach((release) => release());
    for (const job of await Promise.all(jobs.map(({ id }) => f.finish(token, id)))) assert.equal(job.status, 'completed');
    const { job } = await f.submit(token, { prompt: '请求超时测试' });
    const failed = await f.finish(token, job.id);
    assert.ok(f.timedOut());
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /超时/);
  });

  await t.test('主上游失败时按顺序顺延到备用供应商', async () => {
    // 重新配置：主上游 + 2 个备用，主上游命中 503 时顺延。
    await settings({
      ...credentials,
      baseUrl: f.baseUrl,
      apiKey: 'primary-api-key',
      fallbacks: [
        { baseUrl: 'https://backup-one.test/v1', apiKey: 'backup-one-key', generationModel: 'gpt-image-2.6' },
        { baseUrl: 'https://backup-two.test/v1', apiKey: 'backup-two-key', generationModel: 'gpt-image-2.6' }
      ]
    });
    const masked = (await f.api('/api/settings', { token })).settings;
    assert.ok(masked.fallbacks.every((item) => item.apiKey !== 'backup-one-key' && item.apiKey !== 'backup-two-key'));
    assert.deepEqual(masked.fallbacks.map((item) => item.baseUrl), ['https://backup-one.test/v1', 'https://backup-two.test/v1']);

    // 主上游 503 → 顺延到备用 #1，任务成功。
    const before = f.requests.length;
    const { job } = await f.submit(token, { prompt: '主上游 500 顺延到备用' });
    const done = await f.finish(token, job.id);
    assert.equal(done.status, 'completed', done.error);
    const chain = f.requests.slice(before).map((item) => item.host);
    assert.deepEqual(chain, ['image-upstream.test', 'backup-one.test']);
    assert.equal(f.requests.at(-1).key, 'Bearer backup-one-key');

    // 主上游 503 + 备用 #1 502 → 顺延到备用 #2，任务成功。
    const before2 = f.requests.length;
    const { job: second } = await f.submit(token, { prompt: '备用逐级顺延' });
    const done2 = await f.finish(token, second.id);
    assert.equal(done2.status, 'completed', done2.error);
    assert.deepEqual(f.requests.slice(before2).map((item) => item.host), ['image-upstream.test', 'backup-one.test', 'backup-two.test']);
    assert.equal(f.requests.at(-1).key, 'Bearer backup-two-key');

    // 三个都失败 → 只尝试三次就报错，不无限重试。
    await settings({ ...credentials, fallbacks: [
      { baseUrl: 'https://backup-one.test/v1', apiKey: 'backup-one-key', generationModel: 'gpt-image-2.6' },
      { baseUrl: 'https://backup-two.test/v1', apiKey: 'backup-two-key', generationModel: 'gpt-image-2.6' }
    ] });
    const before3 = f.requests.length;
    const { job: allFail } = await f.submit(token, { prompt: '全部上游失败' });
    const failed3 = await f.finish(token, allFail.id);
    assert.equal(failed3.status, 'failed');
    assert.deepEqual(f.requests.slice(before3).map((item) => item.host), ['image-upstream.test', 'backup-one.test', 'backup-two.test']);

    // 4xx 参数错误不顺延：只打主上游一次就失败。
    await settings({ ...credentials, fallbacks: [{ baseUrl: 'https://backup-one.test/v1', apiKey: 'backup-one-key', generationModel: 'gpt-image-2.6' }] });
    const before4xx = f.requests.length;
    const { job: bad } = await f.submit(token, { prompt: '拒绝当前尺寸' });
    const failed = await f.finish(token, bad.id);
    assert.equal(failed.status, 'failed');
    assert.equal(f.requests.length, before4xx + 1);
    assert.equal(f.requests.at(-1).host, 'image-upstream.test');

    // 掩码原样回传：备用项 apiKey 仍是掩码，保存后不应被覆盖成掩码字面量。
    await settings({ ...credentials, fallbacks: [{ baseUrl: 'https://backup-one.test/v1', apiKey: 'backup-one-key', generationModel: 'gpt-image-2.6' }] });
    const current = (await f.api('/api/settings', { token })).settings;
    await settings(current);
    const stored = (await f.api('/api/settings', { token })).settings;
    assert.equal(stored.fallbacks[0].apiKey, current.fallbacks[0].apiKey);
    // 清理备用项，避免影响后续断言。
    await settings({ ...credentials, fallbacks: [] });
  });
  await t.test('修改密码后旧令牌失效', async () => {
    const changed = await f.api('/api/me/password', { method: 'PUT', token, body: { currentPassword: 'member-test', newPassword: 'member-new-test' } });
    await f.api('/api/me', { token, expected: 401 });
    await f.api('/api/me', { token: changed.token });
  });
});

test('旧数据启动时迁移密码、恢复排队任务并保留历史图片', async (t) => {
  const createdAt = new Date().toISOString();
  const base = { providerId: 'gpt', userId: 'admin', username: 'admin', createdAt, prompt: basePrompt, generationType: 'text-to-image', size: '1024x1024' };
  const f = await createFixture(t, {
    users: [{ id: 'admin', username: 'admin', role: 'admin', password: 'admin123' }],
    settings: { apiKey: 'fake-test-key', baseUrl: 'https://image-upstream.test/v1' },
    jobs: [
      { ...base, id: 'interrupted', status: 'running' },
      { ...base, id: 'waiting', status: 'queued' },
      { ...base, id: 'legacy', status: 'completed', imageUrl: 'data:image/png;base64,' + png }
    ]
  });
  const { token } = await f.api('/api/auth/login', { method: 'POST', body: { username: 'admin', password } });
  assert.equal((await f.finish(token, 'interrupted')).status, 'failed');
  assert.equal((await f.finish(token, 'waiting')).status, 'completed');
  assert.equal(f.requests.length, 1);
  await waitFor(async () => JSON.parse(await readFile(join(f.dataDir, 'store.json'), 'utf8')).jobs.some((job) => job.id === 'waiting' && job.status === 'completed'));
  const store = JSON.parse(await readFile(join(f.dataDir, 'store.json'), 'utf8'));
  assert.equal(store.users[0].password, undefined);
  assert.ok(store.users[0].passwordHash);
  const result = await f.fetch('/api/jobs/legacy/image', { headers: auth(token) });
  assert.equal(Buffer.from(await result.arrayBuffer()).toString('base64'), png);
});


test('Magius 自动选择异步文生图并上传本地参考图', { timeout: 20000 }, async (t) => {
  const f = await createFixture(t, undefined, true);
  const { token } = await f.api('/api/auth/login', { method: 'POST', body: { username: 'admin', password } });
  await f.api('/api/admin/settings', { method: 'PUT', token, body: { baseUrl: f.baseUrl, apiKey: 'fake-magius-key', responsesModel: 'unused' } });
  const { providers } = await f.api('/api/models', { token });
  const gpt = providers.find((provider) => provider.id === 'gpt');
  assert.equal(gpt.maxReferenceImages, 4);
  assert.equal(gpt.supportsResponses, false);
  assert.equal(gpt.supportsChatCompletions, false);

  const downloads = [];
  const download = t.mock.method(https, 'request', (url, options, callback) => {
    downloads.push(url.href);
    assert.equal(url.href, 'https://8.8.8.8/result.png');
    assert.equal(options.headers, undefined);
    const response = Readable.from([Buffer.from(png, 'base64')]);
    response.statusCode = 200;
    response.headers = { 'content-type': 'image/png' };
    const request = { on: () => request, end: () => callback(response) };
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => { download.mock.restore(); syncBuiltinESMExports(); });

  await t.test('按张提交并轮询，限流只重试查询', async () => {
    const { jobs } = await f.submit(token, { method: 'auto', imageCount: 2, prompt: '上游限流后完成' });
    for (const job of await Promise.all(jobs.map(({ id }) => f.finish(token, id)))) {
      assert.equal(job.status, 'completed', job.error);
      const image = await f.fetch(job.imageUrl, { headers: auth(token) });
      assert.equal(image.status, 200);
      assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), png);
    }
    const commits = f.requests.filter(({ path }) => path === '/v1/images/tasks');
    assert.equal(commits.length, 2);
    assert.ok(commits.every(({ body }) => body.model === 'gpt-image-2.6' && body.size === '3840x2160' && !('n' in body)));
    assert.equal(f.requests.filter(({ path }) => path.startsWith('/v1/images/tasks/')).length, 6);
    assert.ok(f.requests.every(({ key, redirect }) => key === 'Bearer fake-magius-key' && redirect === 'error'));
    assert.equal(downloads.length, 2);
  });

  await t.test('三档有独立的尺寸请求，错误终态和提交中断均不重提', async () => {
    for (const [resolution, prompt, expected] of [['1k', '上游拒绝任务测试', /模拟生图失败/], ['2k', '完成但缺少图链', /未返回有效的图片链接/], ['4k', '提交结果未知测试', /提交结果未知/]]) {
      const start = f.requests.length;
      const { job } = await f.submit(token, { prompt, resolution, ratio: '1:1' });
      const failed = await f.finish(token, job.id);
      assert.equal(failed.status, 'failed');
      assert.match(failed.error, expected);
      const submitted = f.requests.slice(start).filter(({ path }) => path === '/v1/images/tasks');
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0].body.size, { '1k': '1024x1024', '2k': '2048x2048', '4k': '2880x2880' }[resolution]);
    }
    assert.equal(downloads.length, 2);
  });

  await t.test('图生图跟随原图并限制四张，拦截不支持的接口', async () => {
    const inputImages = Array.from({ length: 4 }, (_, index) => ({ dataUrl: 'data:image/png;base64,' + referencePng, name: 'ref-' + index + '.png' }));
    const edit = { generationType: 'image-to-image', ratio: 'original', inputImages };
    const before = f.requests.length;
    await f.submit(token, { ...edit, inputImages: [...inputImages, inputImages[0]] }, 400);
    await f.submit(token, { method: 'responses' }, 400);
    await f.submit(token, { method: 'chat' }, 400);
    assert.equal(f.requests.length, before);
    const { job } = await f.submit(token, edit);
    assert.equal(job.size, 'auto');
    assert.equal((await f.finish(token, job.id)).status, 'completed');
    const { path, body } = f.requests.at(-1);
    assert.equal(path, '/v1/images/edits');
    assert.equal(body.size, 'auto');
    assert.equal(body.format, 'url');
    assert.deepEqual(body.references, Array(4).fill(referencePng));
  });
});


test('异步任务协议按 Base URL 推导地址，轮询超时不重提任务', async (t) => {
  // 不再按域名判定：任意 Base URL 都能推导出 tasks 端点
  assert.equal(tasksEndpoint('https://img.magius-wing.me'), 'https://img.magius-wing.me/v1/images/tasks');
  assert.equal(tasksEndpoint('https://IMG.MAGIUS-WING.ME/v1/'), 'https://IMG.MAGIUS-WING.ME/v1/images/tasks');
  assert.equal(tasksEndpoint('https://third-party.example/v1'), 'https://third-party.example/v1/images/tasks');
  assert.equal(tasksEndpoint('https://third-party.example/'), 'https://third-party.example/v1/images/tasks');
  assert.equal(tasksEndpoint('not-a-url'), '');
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'error');
    return Response.json(options.method === 'POST' ? { id: 'fixture' } : { status: 'running' });
  });
  await assert.rejects(
    generateMagiusImage({ prompt: basePrompt }, 'fixture-key', 50, 'https://img.magius-wing.me/v1'),
    /等待超时，任务可能仍在运行/
  );
  assert.deepEqual(urls, ['https://img.magius-wing.me/v1/images/tasks', 'https://img.magius-wing.me/v1/images/tasks/fixture']);
});
