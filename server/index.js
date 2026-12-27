import express from 'express';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { startTunnel } from './tunnel.js';
import { resolveImageSize, xaiImageSizeParams } from './image-size.js';
import { hashPassword, verifyPassword } from './password.js';
import { encryptPassword, decryptPassword } from './password-crypto.js';
import { generateMagiusImage, magiusReferenceLimit, tasksEndpoint } from './magius.js';
import { assertPublicEndpoint, downloadRemoteImage } from './remote-image.js';
import { decodeDataImage, detectImageType, readImage, removeUnusedImages, saveImage } from './image-storage.js';
import { loadRuntimeConfig, getRuntimeConfig, saveRuntimeConfig, runtimeConfigFields, runtimeConfigFilePath } from './runtime-config.js';

const app = express();
// 关闭 ETag，避免 GET API 返回 304 让前端拿到空 body 而解析失败（弹窗打不开）。
app.set('etag', false);
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
const port = process.env.SERVER_PORT || process.env.PORT || 3001;
const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = join(__dirname, '..', 'dist');
const dataDir = process.env.DATA_DIR || join(__dirname, '..', 'data');
const storePath = join(dataDir, 'store.json');
const imageDir = join(dataDir, 'images');
// 模型配置路径可用 MODEL_CONFIG_PATH 覆盖（测试用不同配置启用 asyncTasks 等）。
const modelConfigPath = process.env.MODEL_CONFIG_PATH || join(__dirname, '..', 'config', 'models.json');
const tokenSecret = loadTokenSecret();
// 密码可逆存储（管理员可在用户管理里查看），密钥独立存放，不进仓库。
const passwordKey = loadPasswordKey();
const defaultAdminPassword = process.env.DEFAULT_ADMIN_PASSWORD || '';
// 参考图数量上限：图生图统一最多 4 张（与 Magius 限制一致）。
const maxReferenceImageCount = 4;
// 可热生效的运行时配置（管理后台「通用配置」可改），见 server/runtime-config.js
loadRuntimeConfig();
const maxRunningJobs = () => getRuntimeConfig().maxRunningJobs;
const maxQueuedJobs = () => getRuntimeConfig().maxQueuedJobs;
const upstreamTimeoutMs = () => getRuntimeConfig().upstreamTimeoutMs;
const magiusTimeoutMs = () => getRuntimeConfig().magiusTimeoutMs;
const maxInputImageLength = () => getRuntimeConfig().maxInputImageLength;
const maxInputImagesTotalBytes = () => getRuntimeConfig().maxInputImagesTotalBytes;
const historyRetentionMs = () => getRuntimeConfig().historyRetentionDays * 24 * 60 * 60 * 1000;
const runningJobs = new Set();
const jobSubscribers = new Map();
const clientDiagnostics = [];

app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '16mb' }));

// API 响应一律不缓存，避免 304 导致前端拿到空 body。
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const providers = loadModelConfig();

const missingModelMessage = '请先完成模型配置，或联系管理员配置。';

// 标记为可直接展示给调用方的错误；其余上游原文一律只进日志，不回显。
function userFacingError(message) {
  const error = new Error(message);
  error.userFacing = true;
  return error;
}

// 对可能随错误信息外泄的凭据片段做脱敏。
function redactSecrets(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(sk|pk|api)[-_][A-Za-z0-9_-]{8,}\b/gi, '$1-***');
}

const store = loadStore();
pruneExpiredJobs();
resumeRunningJobs();

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/diagnostics/client', requireAuth, requireAdmin, (req, res) => {
  if (JSON.stringify(req.body || {}).length > 4096) return res.status(413).json({ error: '诊断内容过长。' });
  const entry = {
    at: new Date().toISOString(),
    event: String(req.body?.event || 'unknown'),
    path: String(req.body?.path || ''),
    detail: req.body?.detail || {}
  };
  clientDiagnostics.push(entry);
  if (clientDiagnostics.length > 200) clientDiagnostics.splice(0, clientDiagnostics.length - 200);
  res.json({ ok: true });
});

app.get('/api/diagnostics/client', requireAuth, requireAdmin, (_req, res) => {
  res.json({ events: clientDiagnostics.slice(-80) });
});

app.get('/api/models', requireAuth, (req, res) => {
  const settings = settingsForUser(req.user);
  // 一并下发前端要用的运行时限制，前端文案/校验跟随「通用配置」变化。
  res.json({
    providers: providers.map((provider) => publicProvider(provider, usesMagius(provider, settings))),
    limits: {
      maxReferenceImages: maxReferenceImageCount,
      maxReferenceImageLength: maxInputImageLength(),
      maxReferenceTotalBytes: maxInputImagesTotalBytes()
    }
  });
});

// 登录失败限流：同一账号/IP 连续失败过多时临时锁定，避免暴力破解。
const loginFailures = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_LOCK_MS = 10 * 60 * 1000;

function loginThrottleKey(req, username) {
  return `${req.ip || 'unknown'}|${username}`;
}

function loginLockedUntil(key, now) {
  const entry = loginFailures.get(key);
  if (!entry) return 0;
  if (entry.lockedUntil && entry.lockedUntil > now) return entry.lockedUntil;
  if (now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.delete(key);
    return 0;
  }
  return 0;
}

function recordLoginFailure(key, now) {
  const entry = loginFailures.get(key);
  if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.set(key, { firstAt: now, count: 1, lockedUntil: 0 });
    return;
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) entry.lockedUntil = now + LOGIN_LOCK_MS;
  loginFailures.set(key, entry);
}

app.post('/api/auth/login', (req, res) => {
  const credentials = normalizeCredentials(req.body ?? {});
  const validationError = validateCredentials(credentials, { allowAdmin: true });
  if (validationError) return res.status(400).json({ error: validationError });

  const now = Date.now();
  const throttleKey = loginThrottleKey(req, credentials.username);
  const lockedUntil = loginLockedUntil(throttleKey, now);
  if (lockedUntil) {
    res.setHeader('Retry-After', String(Math.ceil((lockedUntil - now) / 1000)));
    return res.status(429).json({ error: '尝试次数过多，请稍后再试。' });
  }

  const existing = store.users.find((item) => item.username === credentials.username);
  if (!verifyPassword(existing, credentials.password)) {
    recordLoginFailure(throttleKey, now);
    return res.status(401).json({ error: '账号或密码不正确。' });
  }
  loginFailures.delete(throttleKey);

  res.json({
    token: createToken(existing),
    user: publicUser(existing)
  });
});

app.post('/api/auth/register', (req, res) => {
  const credentials = normalizeCredentials(req.body ?? {});
  const validationError = validateCredentials(credentials, { allowAdmin: false });
  if (validationError) return res.status(400).json({ error: validationError });

  const existing = store.users.find((item) => item.username === credentials.username);
  if (existing) {
    return res.status(409).json({ error: '账号已存在，请换一个账号。' });
  }

  const user = createUser(credentials.username, credentials.password);
  saveStore();

  res.status(201).json({
    token: createToken(user),
    user: publicUser(user)
  });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

app.put('/api/me/password', requireAuth, (req, res) => {
  const currentPassword = stripSpaces(req.body?.currentPassword);
  const newPassword = stripSpaces(req.body?.newPassword);

  if (!currentPassword) return res.status(400).json({ error: '请输入当前密码。' });
  if (!verifyPassword(req.user, currentPassword)) return res.status(401).json({ error: '当前密码不正确。' });

  const validationError = validatePassword(newPassword);
  if (validationError) return res.status(400).json({ error: validationError });
  if (newPassword === currentPassword) return res.status(400).json({ error: '新密码不能和当前密码相同。' });

  req.user.passwordHash = hashPassword(newPassword);
  req.user.passwordEnc = encryptPassword(newPassword, passwordKey);
  req.user.passwordUpdatedAt = new Date().toISOString();
  saveStore();

  // 返回基于新密码指纹的 token：本设备无感续期，其他设备的旧 token 立即失效。
  res.json({ ok: true, token: createToken(req.user) });
});

app.get('/api/admin/users', requireAuth, requireAdmin, (_req, res) => {
  const users = store.users.map((user) => ({
    id: user.id,
    username: user.username,
    // 仅管理员可读：解密后返回，用于用户管理里查看密码。
    password: decryptPassword(user.passwordEnc, passwordKey),
    role: user.role,
    createdAt: user.createdAt || ''
  }));
  res.json({ users });
});

app.delete('/api/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
  const userIndex = store.users.findIndex((item) => item.id === req.params.id);
  const user = store.users[userIndex];

  if (!user) return res.status(404).json({ error: '账号不存在。' });
  if (user.username === 'admin') return res.status(403).json({ error: '管理员账号不能删除。' });

  // 连同该用户的历史任务与图片一起清理：
  // 先按 userId 找出任务，再交给 removeUnusedImages 按引用去重删除。
  const removedJobs = store.jobs.filter((job) => job.userId === user.id);
  store.jobs = store.jobs.filter((job) => job.userId !== user.id);
  store.users.splice(userIndex, 1);
  saveStore();
  removeUnusedImages(imageDir, removedJobs, store.jobs);

  res.json({ deleted: true });
});

app.get('/api/settings', requireAuth, (req, res) => {
  res.json({ settings: publicSettings(userOwnSettings(req.user)) });
});

app.put('/api/settings', requireAuth, async (req, res) => {
  const normalized = normalizeUserSettings(req.body ?? {});
  const validationError = validateUserSettings(normalized);
  if (validationError) return res.status(400).json({ error: validationError });
  for (const key of ['baseUrl', 'grokBaseUrl']) {
    if (!normalized[key]) continue;
    const endpointError = await assertPublicEndpoint(normalized[key]);
    if (endpointError) return res.status(400).json({ error: `${key === 'grokBaseUrl' ? 'Grok' : 'GPT'} ${endpointError}` });
  }

  const currentSettings = userOwnSettings(req.user);
  if (isMaskedSecret(normalized.apiKey, currentSettings.apiKey)) normalized.apiKey = currentSettings.apiKey;
  if (isMaskedSecret(normalized.grokApiKey, currentSettings.grokApiKey)) normalized.grokApiKey = currentSettings.grokApiKey;

  req.user.settings = {
    ...filledSettings({ ...currentSettings, ...normalized }),
    updatedAt: new Date().toISOString()
  };
  saveStore();

  res.json({ settings: publicSettings(req.user.settings) });
});

// 通用配置（运行时参数）：保存后立即生效，不需要重启。
app.get('/api/admin/runtime-config', requireAuth, requireAdmin, (_req, res) => {
  const values = getRuntimeConfig();
  const fields = runtimeConfigFields().map((field) => ({
    key: field.key,
    env: field.env,
    label: field.label,
    hint: field.hint,
    value: values[field.key]
  }));
  res.json({ fields, path: runtimeConfigFilePath() });
});

app.put('/api/admin/runtime-config', requireAuth, requireAdmin, (req, res) => {
  try {
    const saved = saveRuntimeConfig(req.body ?? {});
    res.json({ ok: true, values: saved });
  } catch (error) {
    if (error?.details) return res.status(400).json({ error: '配置校验失败，请检查填写内容。', details: error.details });
    res.status(400).json({ error: error?.message || '保存失败。' });
  }
});

app.get('/api/admin/settings', requireAuth, requireAdmin, (_req, res) => {
  res.json({ settings: publicSettings(adminDefaultSettings()) });
});

app.put('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const normalized = normalizeUserSettings(req.body ?? {});
  const validationError = validateUserSettings(normalized);
  if (validationError) return res.status(400).json({ error: validationError });
  for (const key of ['baseUrl', 'grokBaseUrl']) {
    if (!normalized[key]) continue;
    const endpointError = await assertPublicEndpoint(normalized[key]);
    if (endpointError) return res.status(400).json({ error: `${key === 'grokBaseUrl' ? 'Grok' : 'GPT'} ${endpointError}` });
  }

  const currentSettings = adminDefaultSettings();
  if (isMaskedSecret(normalized.apiKey, currentSettings.apiKey)) normalized.apiKey = currentSettings.apiKey;
  if (isMaskedSecret(normalized.grokApiKey, currentSettings.grokApiKey)) normalized.grokApiKey = currentSettings.grokApiKey;

  store.settings = {
    ...currentSettings,
    ...normalized,
    updatedAt: new Date().toISOString()
  };
  saveStore();

  res.json({ settings: publicSettings(store.settings) });
});

app.post('/api/settings/models', requireAuth, async (req, res) => {
  // fallbackIndex 存在时表示要获取某个备用供应商的模型列表，用该备用的 baseUrl / apiKey。
  const { providerId, mode, fallbackIndex } = req.body ?? {};
  const provider = providerId ? providers.find((item) => item.id === providerId) : providers[0];

  if (!provider) return res.status(400).json({ error: '当前没有可用模型配置。' });

  // 错误文案里的前缀：备用供应商 / Grok / GPT（catch 里也要用，所以提到 try 之外）。
  const label = Number.isInteger(fallbackIndex) && fallbackIndex >= 0
    ? '备用供应商'
    : (provider.id === 'grok' ? 'Grok' : 'GPT');
  try {
    const baseSettings = mode === 'admin' && req.user.role === 'admin' ? adminDefaultSettings() : userOwnSettings(req.user);
    const settings = mergeDraftSettings(baseSettings, req.body?.settings);
    let fallback = null;
    if (Number.isInteger(fallbackIndex) && fallbackIndex >= 0) {
      fallback = Array.isArray(settings.fallbacks) ? settings.fallbacks[fallbackIndex] : null;
      if (!fallback) return res.status(400).json({ error: '备用供应商不存在，请重新添加。' });
    }
    const apiKey = fallback ? fallback.apiKey : (provider.id === 'grok' ? settings.grokApiKey : settings.apiKey);
    const baseUrl = fallback
      ? resolvedValue(fallback.baseUrl, '', '')
      : (provider.id === 'grok' ? resolvedValue(settings.grokBaseUrl, '', '') : resolvedValue(settings.baseUrl, '', ''));

    if (!baseUrl) {
      return res.status(400).json({ error: `请先填写 ${label} Base URL。` });
    }

    if (!/^https?:\/\//.test(baseUrl)) {
      return res.status(400).json({ error: `${label} Base URL 必须以 http:// 或 https:// 开头。` });
    }

    const endpointError = await assertPublicEndpoint(baseUrl);
    if (endpointError) {
      return res.status(400).json({ error: `${label} ${endpointError}` });
    }

    if (!apiKey) {
      return res.status(400).json({ error: `请先填写 ${label} API Key。` });
    }

    const response = await fetch(routeFromBaseUrl(baseUrl, '/v1/models'), {
      method: 'GET',
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    });
    const bodyText = await response.text();
    const body = parseJsonBody(bodyText);
    if (response.status === 401 || response.status === 403) throw userFacingError(`${label} API Key 无效或权限不足。`);
    if (response.status === 404) throw userFacingError(`${label} Base URL 无法访问 /v1/models，请检查接口地址。`);
    if (!response.ok) throw userFacingError(`模型列表获取失败，接口返回 HTTP ${response.status}。`);

    const models = Array.isArray(body.data) ? body.data.map((item) => item.id).filter(Boolean) : [];
    if (!models.length) return res.status(400).json({ error: '接口已响应，但没有返回可用模型列表。' });
    res.json({ models });
  } catch (error) {
    if (error?.userFacing) {
      return res.status(400).json({ error: error.message });
    }
    // 上游原文仅写入服务端日志，不回显给调用方（可能含内部主机、请求 ID 或凭据片段）。
    console.error('[settings/models] 上游模型列表请求失败：', error?.message || error);
    res.status(400).json({ error: `${label} 模型列表获取失败，请检查接口地址与密钥后重试。` });
  }
});

app.get('/api/jobs', requireAuth, (req, res) => {
  const jobs = [...visibleJobs(req.user)]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map((job) => publicJob(job, req.user));
  res.json({ jobs });
});

app.get('/api/history', requireAuth, (req, res) => {
  // 历史记录按批次分组分页：一批多张图算一条记录，服务端切页避免前端一次性加载全量数据。
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(20, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 10));

  const completed = visibleJobs(req.user)
    .filter((job) => job.status === 'completed')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const groupIndex = new Map();
  const groups = [];
  for (const job of completed) {
    const key = job.batchId || job.id;
    if (!groupIndex.has(key)) {
      groupIndex.set(key, groups.length);
      groups.push([]);
    }
    groups[groupIndex.get(key)].push(job);
  }

  const total = groups.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const pageGroups = groups
    .slice((page - 1) * pageSize, page * pageSize)
    .map((group) => group
      .sort((a, b) => (a.batchIndex || 0) - (b.batchIndex || 0))
      .map((job) => publicJob(job, req.user)));

  res.json({ groups: pageGroups, total, page, pageSize, totalPages });
});

app.get('/api/jobs/active', requireAuth, (req, res) => {
  const jobs = visibleJobs(req.user)
    .filter((job) => job.status === 'queued' || job.status === 'running')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map((job) => publicJob(job, req.user));
  res.json({ jobs });
});

app.get('/api/jobs/:id/events', requireAuth, (req, res) => {
  const job = store.jobs.find((item) => item.id === req.params.id);
  if (!job || !canViewJob(req.user, job)) {
    return res.status(404).end();
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const subscribers = jobSubscribers.get(job.id) || new Set();
  subscribers.add(res);
  jobSubscribers.set(job.id, subscribers);
  sendJobEvent(res, job, req.user);

  req.on('close', () => {
    subscribers.delete(res);
    if (!subscribers.size) jobSubscribers.delete(job.id);
  });
});

app.get('/api/jobs/:id', requireAuth, (req, res) => {
  const job = store.jobs.find((item) => item.id === req.params.id);
  if (!job || !canViewJob(req.user, job)) {
    return res.status(404).json({ error: '记录不存在。' });
  }

  res.json({ job: publicJob(job, req.user) });
});

app.get('/api/jobs/:id/image', requireAuth, async (req, res) => {
  const job = store.jobs.find((item) => item.id === req.params.id);

  if (!job || !canViewJob(req.user, job) || !(job.imageKey || job.imageUrl)) {
    return res.status(404).json({ error: '图片不存在。' });
  }

  try {
    if (job.imageKey) return sendStoredImage(res, readImage(imageDir, job.imageKey));
    if (job.imageUrl.startsWith('data:')) return sendDataImage(res, job.imageUrl);
    return sendStoredImage(res, await readRemoteImage(job.imageUrl));
  } catch {
    return res.status(502).json({ error: '上游图片暂不可用，链接可能已过期。' });
  }
});

app.get('/api/jobs/:id/references/:refId', requireAuth, (req, res) => {
  const job = store.jobs.find((item) => item.id === req.params.id);

  if (!job || !canViewJob(req.user, job)) {
    return res.status(404).json({ error: '参考图不存在。' });
  }

  const reference = normalizeInputImages(job.inputImages, job.inputImage, true).find((image) => image.id === req.params.refId);
  if (!reference) {
    return res.status(404).json({ error: '参考图不存在。' });
  }

  try {
    if (reference.imageKey) return sendStoredImage(res, readImage(imageDir, reference.imageKey));
    return sendDataImage(res, reference.dataUrl);
  } catch {
    return res.status(404).json({ error: '参考图不存在。' });
  }
});

app.delete('/api/jobs/:id', requireAuth, (req, res) => {
  const jobIndex = store.jobs.findIndex((item) => item.id === req.params.id);
  const job = store.jobs[jobIndex];

  if (!job || !canViewJob(req.user, job)) {
    return res.status(404).json({ error: '任务不存在。' });
  }

  if (req.user.role === 'admin') {
    store.jobs.splice(jobIndex, 1);
    saveStore();
    removeUnusedImages(imageDir, [job], store.jobs);
    for (const subscriber of jobSubscribers.get(job.id) || []) subscriber.end();
    jobSubscribers.delete(job.id);
    return res.json({ deleted: true, mode: 'removed' });
  }

  job.hiddenForUserIds = Array.from(new Set([...(job.hiddenForUserIds || []), req.user.id]));
  job.updatedAt = new Date().toISOString();
  saveStore();

  res.json({ deleted: true, mode: 'hidden' });
});

// dist/ 已随仓库提交，正常情况下容器直接使用现成的构建产物。
// 仅当 dist 完全缺失时才尝试兜底构建（注意：部分容器 Node 版本偏低，
// vite build 可能失败——此时请在本地构建后提交 dist/，不要依赖容器构建）。
if (!existsSync(distDir) && process.env.SKIP_AUTO_BUILD !== '1') {
  try {
    console.log('dist/ 缺失，尝试兜底构建（vite build）…若失败请在本地构建后提交 dist/。');
    execSync('npm run build', {
      cwd: join(__dirname, '..'),
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'production' }
    });
    console.log('前端构建完成。');
  } catch (error) {
    console.error('前端兜底构建失败，将只提供 API（请在本地构建后提交 dist/）：', error?.message || error);
  }
}

if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(join(distDir, 'index.html'));
  });
}

app.post('/api/jobs', requireAuth, (req, res) => {
  const result = createJobBatch(req.user, req.body ?? {});

  if (result.error) {
    return res.status(400).json({ error: result.error });
  }

  res.status(202).json({
    job: publicJob(result.jobs[0], req.user),
    jobs: result.jobs.map((job) => publicJob(job, req.user))
  });
});

app.post('/api/generate', requireAuth, (req, res) => {
  const result = createJobBatch(req.user, req.body ?? {});

  if (result.error) {
    return res.status(400).json({ error: result.error });
  }

  res.status(202).json({
    job: publicJob(result.jobs[0], req.user),
    jobs: result.jobs.map((job) => publicJob(job, req.user))
  });
});

function createJobBatch(user, payload) {
  pruneExpiredJobs();

  const { prompt, providerId, style, inputImage } = payload;
  const inputImages = normalizeInputImages(payload.inputImages, inputImage);
  const requestedType = payload.generationType === 'image-to-image' ? 'image-to-image' : 'text-to-image';
  const method = normalizeGenerationMethod(payload.method);

  if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 4) {
    return { error: '请输入至少 4 个字符的提示词。' };
  }

  const provider = providerId ? providers.find((item) => item.id === providerId) : providers[0];
  const generationType = requestedType;

  if (!provider) {
    return { error: '当前没有可用模型配置。' };
  }

  if (generationType === 'text-to-image' && !provider.supportsTextToImage) {
    return { error: '当前模型暂未启用文生图。' };
  }

  if (generationType === 'text-to-image' && method === 'responses' && !provider.supportsResponses) {
    return { error: '当前模型暂未启用 Responses 生图。' };
  }

  if (generationType === 'text-to-image' && method === 'chat' && !provider.supportsChatCompletions) {
    return { error: '当前模型暂未启用 Chat 生图。' };
  }

  if (generationType === 'image-to-image' && !provider.supportsImageToImage) {
    return { error: '当前模型暂未启用图生图。' };
  }

  if (generationType === 'image-to-image' && !inputImages.length) {
    return { error: '请选择参考图后再生成图生图。' };
  }

  const settings = settingsForUser(user);
  const magius = usesMagius(provider, settings);
  if (magius && generationType === 'text-to-image' && ['responses', 'chat'].includes(method)) {
    return { error: '当前上游为异步任务协议，文生图请选择自动或 Images 调用方式。' };
  }
  const referenceLimit = magius ? magiusReferenceLimit : maxReferenceImageCount;
  if (Array.isArray(payload.inputImages) && payload.inputImages.length > referenceLimit) {
    return { error: '最多上传 ' + referenceLimit + ' 张参考图。' };
  }

  if (inputImages.some((image) => String(image.dataUrl || image).length > maxInputImageLength())) {
    return { error: '参考图仍然过大，请压缩后再上传。' };
  }

  const totalInputImageBytes = inputImages.reduce((total, image) => total + dataUrlToApproxBytes(image.dataUrl), 0);
  if (totalInputImageBytes > maxInputImagesTotalBytes()) {
    return { error: `参考图总大小不能超过 ${formatBytes(maxInputImagesTotalBytes())}，请删除部分参考图后再提交。` };
  }

  if (inputImages.some(({ dataUrl }) => !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(dataUrl))) {
    return { error: '参考图需为有效的 PNG、JPEG 或 WebP 图片。' };
  }
  let dimensions;
  try {
    dimensions = resolveImageSize(payload, { ...provider, magius }, generationType, inputImages[0]);
  } catch (error) {
    return { error: error.message };
  }
  const settingsError = validateJobModelSettings({ settings, provider, generationType, method });
  if (settingsError) return { error: settingsError };

  // 同一提示词可一次生成 1-4 张：每张一个独立任务，共享 batchId 便于前端按批展示。
  const imageCount = Math.min(4, Math.max(1, Number.parseInt(payload.imageCount, 10) || 1));
  // 未完成的任务（排队 + 正在运行）都计入配额，避免 running 溢出。
  const unfinished = store.jobs.filter((job) => job.status === 'queued' || job.status === 'running').length;
  if (unfinished + imageCount > maxQueuedJobs()) {
    return { error: '当前待处理任务较多，请稍后重试。' };
  }
  let storedReferences;
  try {
    storedReferences = generationType === 'image-to-image' ? persistReferences(inputImages) : [];
  } catch (error) {
    return { error: error.message };
  }
  const batchId = randomUUID();
  const createdAt = new Date().toISOString();
  const jobs = [];

  for (let index = 0; index < imageCount; index += 1) {
    const job = {
      id: randomUUID(),
      batchId,
      batchSize: imageCount,
      batchIndex: index,
      userId: user.id,
      username: user.username,
      prompt: prompt.trim().slice(0, 600),
      providerId: provider.id,
      providerName: provider.name,
      generationType,
      method: generationType === 'image-to-image' ? 'edits' : method,
      ...dimensions,
      style: style || '',
      inputImages: storedReferences,
      imageKey: '',
      status: 'queued',
      progress: 4,
      progressMessage: '任务已创建，等待开始生成',
      error: '',
      warning: '',
      createdAt,
      updatedAt: createdAt,
      completedAt: ''
    };
    jobs.push(job);
    store.jobs.push(job);
  }

  saveStore();
  setImmediate(pumpQueue);

  return { jobs };
}

function persistReferences(images) {
  const decoded = images.map(({ dataUrl }) => decodeDataImage(dataUrl));
  if (decoded.some(({ mimeType }) => !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType))) {
    throw new Error('参考图需为 PNG、JPEG 或 WebP 图片。');
  }
  return images.map(({ dataUrl, ...metadata }, index) => ({
    ...metadata,
    id: randomUUID(),
    imageKey: saveImage(imageDir, decoded[index].data)
  }));
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function loadTokenSecret() {
  if (process.env.APP_TOKEN_SECRET) return process.env.APP_TOKEN_SECRET;
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'token-secret');
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const secret = readFileSync(path, 'utf8').trim();
  if (!secret) throw new Error('登录签名密钥文件为空，请从备份恢复。');
  return secret;
}

// 密码加密密钥：32 字节，存在 DATA_DIR，首次启动生成；不随仓库提交。
function loadPasswordKey() {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'password-key');
  if (!existsSync(path)) {
    writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  const raw = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(raw)) throw new Error('密码密钥文件无效，请从备份恢复。');
  return Buffer.from(raw, 'hex');
}

function loadStore() {
  mkdirSync(dataDir, { recursive: true });
  const existing = existsSync(storePath);
  const current = existing ? JSON.parse(readFileSync(storePath, 'utf8')) : { users: [], jobs: [], settings: {} };
  let changed = !existing;
  for (const user of current.users) {
    if (typeof user.password !== 'string') continue;
    const replaceDefault = user.username === 'admin' && user.password === 'admin123';
    if (replaceDefault) validateInitialPassword();
    user.passwordHash = hashPassword(replaceDefault ? defaultAdminPassword : user.password);
    user.passwordEnc = encryptPassword(replaceDefault ? defaultAdminPassword : user.password, passwordKey);
    delete user.password;
    changed = true;
  }
  if (!current.users.some((user) => user.username === 'admin')) {
    validateInitialPassword();
    current.users.push({ id: 'admin', username: 'admin', passwordHash: hashPassword(defaultAdminPassword), passwordEnc: encryptPassword(defaultAdminPassword, passwordKey), role: 'admin', createdAt: new Date().toISOString() });
    changed = true;
  }
  if (changed) writeStore(current);
  return current;
}

function validateInitialPassword() {
  if (validatePassword(defaultAdminPassword)) {
    throw new Error('首次启动或替换旧默认密码时，请设置 6～20 位的 DEFAULT_ADMIN_PASSWORD。');
  }
}

function loadModelConfig() {
  if (!existsSync(modelConfigPath)) {
    return [];
  }

  const config = JSON.parse(readFileSync(modelConfigPath, 'utf8'));
  return (config.models || []).filter((model) => model.id && model.name && model.defaultBaseUrl);
}

function publicProvider(provider, magius) {
  return {
    id: provider.id,
    name: provider.name,
    provider: provider.provider,
    modeLabel: provider.modeLabel,
    supportsTextToImage: Boolean(provider.supportsTextToImage),
    supportsImageToImage: Boolean(provider.supportsImageToImage),
    supportsResponses: !magius && Boolean(provider.supportsResponses),
    supportsChatCompletions: !magius && Boolean(provider.supportsChatCompletions),
    magius,
    asyncTasks: magius,
    maxReferenceImages: magius ? magiusReferenceLimit : maxReferenceImageCount,
    defaultBaseUrl: provider.defaultBaseUrl,
    defaultGenerationModel: provider.defaultGenerationModel,
    defaultEditModel: provider.defaultEditModel,
    defaultResponsesModel: provider.defaultResponsesModel,
    defaultChatModel: provider.defaultChatModel
  };
}

function saveStore() {
  writeStore(store);
}

function writeStore(value) {
  const temp = storePath + '.tmp';
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, storePath);
}

function pruneExpiredJobs() {
  const cutoff = Date.now() - historyRetentionMs();
  const previous = store.jobs;
  store.jobs = store.jobs.filter((job) => {
    if (job.status === 'queued' || job.status === 'running') return true;
    const dateValue = job.completedAt || job.createdAt;
    const timestamp = Date.parse(dateValue || '');
    if (!Number.isFinite(timestamp)) return true;
    return timestamp >= cutoff;
  });

  if (store.jobs.length !== previous.length) {
    saveStore();
    const kept = new Set(store.jobs);
    removeUnusedImages(imageDir, previous.filter((job) => !kept.has(job)), store.jobs);
  }
}

function normalizeCredentials(payload) {
  return {
    username: stripSpaces(payload.username),
    password: stripSpaces(payload.password)
  };
}

function normalizeInputImages(inputImages, legacyInputImage, stored = false) {
  const source = Array.isArray(inputImages) ? inputImages : legacyInputImage ? [{ dataUrl: legacyInputImage }] : [];
  return source.slice(0, maxReferenceImageCount).map((image, index) => {
    if (!image) return {};
    if (typeof image === 'string') return { id: 'reference-' + index, dataUrl: image, name: `参考图 ${index + 1}` };
    return {
      id: String(image.id || 'reference-' + index),
      dataUrl: String(image.dataUrl || ''),
      imageKey: stored ? String(image.imageKey || '') : '',
      name: String(image.name || `参考图 ${index + 1}`),
      width: Number(image.width || 0),
      height: Number(image.height || 0),
      bytes: Number(image.bytes || 0)
    };
  }).filter((image) => image.dataUrl || image.imageKey);
}

function stripSpaces(value) {
  return String(value || '').replace(/\s+/g, '');
}

function validateCredentials({ username, password }, { allowAdmin }) {
  if (!username) return '请输入账号。';
  if (!/^[A-Za-z]+$/.test(username)) return '账号只能使用英文字母，不能包含数字、符号或空格。';
  if (username.length < 5) return '账号最少 5 位。';
  if (username.length > 15) return '账号最长 15 位。';
  if (!allowAdmin && username === 'admin') return '账号不能注册为 admin。';
  if (allowAdmin && username === 'admin') return validateAdminLoginPassword(password);
  return validatePassword(password);
}

function validateAdminLoginPassword(password) {
  // 与普通账号同一口径：6~20 位，不再单独要求 12 位以上。
  return validatePassword(password);
}

function validatePassword(password) {
  if (!password) return '请输入密码。';
  if (!/^[A-Za-z0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]+$/.test(password)) return '密码只能使用英文、数字和常见特殊符号。';
  if (password.length < 6) return '密码最少 6 位。';
  if (password.length > 20) return '密码最长 20 位。';
  return '';
}

function createUser(username, password) {
  const user = {
    id: randomUUID(),
    username,
    passwordHash: hashPassword(password),
    passwordEnc: encryptPassword(password, passwordKey),
    role: username === 'admin' ? 'admin' : 'user',
    createdAt: new Date().toISOString(),
    settings: {}
  };
  store.users.push(user);
  return user;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role
  };
}

function settingsForUser(user) {
  const shared = { ...filledSettings(environmentDefaultSettings()), ...filledSettings(adminDefaultSettings()) };
  const own = filledSettings(user.settings || {});
  const effective = { ...shared, ...own };
  for (const provider of providers) {
    const grok = provider.provider === 'xai';
    const [urlKey, key] = grok ? ['grokBaseUrl', 'grokApiKey'] : ['baseUrl', 'apiKey'];
    const sharedUrl = shared[urlKey] || provider.defaultBaseUrl;
    if (own[urlKey] && own[urlKey].replace(/\/+$/, '') !== sharedUrl.replace(/\/+$/, '')) {
      effective[key] = own[key] || '';
      const models = grok ? ['grokModel'] : ['generationModel', 'editModel', 'responsesModel', 'chatModel'];
      for (const model of models) effective[model] = own[model] || '';
      // 用户换了自己的上游：备用供应商也只用自己的，不混用管理员默认配置里的
      effective.fallbacks = Array.isArray(own.fallbacks) ? own.fallbacks : [];
    } else {
      effective[key] = own[key] || shared[key] || process.env[provider.apiKeyEnv] || '';
    }
  }
  return effective;
}

function userOwnSettings(user) {
  return {
    ...(user.settings || {})
  };
}

function filledSettings(settings) {
  return Object.fromEntries(
    Object.entries(settings || {}).filter(([, value]) => String(value || '').trim() !== '')
  );
}

function adminDefaultSettings() {
  return {
    ...(store.settings || {})
  };
}

function environmentDefaultSettings() {
  return {
    baseUrl: process.env.DEFAULT_GPT_BASE_URL || '',
    apiKey: process.env.DEFAULT_GPT_API_KEY || '',
    generationModel: process.env.DEFAULT_GPT_IMAGE_MODEL || '',
    editModel: process.env.DEFAULT_GPT_EDIT_MODEL || '',
    responsesModel: process.env.DEFAULT_GPT_RESPONSES_MODEL || '',
    chatModel: process.env.DEFAULT_GPT_CHAT_MODEL || '',
    grokBaseUrl: process.env.DEFAULT_GROK_BASE_URL || '',
    grokApiKey: process.env.DEFAULT_GROK_API_KEY || '',
    grokModel: process.env.DEFAULT_GROK_IMAGE_MODEL || ''
  };
}

function publicSettings(settings) {
  const result = {
    ...settings,
    apiKey: maskSecret(settings.apiKey),
    grokApiKey: maskSecret(settings.grokApiKey)
  };
  if (Array.isArray(settings.fallbacks)) {
    result.fallbacks = settings.fallbacks.map((item) => ({ ...item, apiKey: maskSecret(item.apiKey) }));
  }
  return result;
}

function maskSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 8) return '********';
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

// 只有与「当前已存密钥的掩码输出」完全相等时才视为占位回显，
// 避免真实 Key 恰好含 **** 被误判成掩码而丢弃新输入。
function isMaskedSecret(value, current) {
  const text = String(value || '');
  if (!text) return false;
  if (text === String(current || '')) return false;
  return text === maskSecret(current);
}

// 备用供应商：最多 2 个，按顺序在主供应商失败时顺延。
// 每项只保留 baseUrl / apiKey / 模型字段。
const MAX_FALLBACKS = 2;
const FALLBACK_KEYS = ['baseUrl', 'apiKey', 'generationModel', 'editModel', 'responsesModel', 'chatModel'];

function normalizeFallbacks(payload) {
  if (!Array.isArray(payload)) return undefined;
  const list = [];
  for (const raw of payload.slice(0, MAX_FALLBACKS)) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = {};
    for (const key of FALLBACK_KEYS) {
      if (Object.hasOwn(raw, key)) entry[key] = String(raw[key] || '').trim();
    }
    // 至少要有一个 Base URL 才算有效备用项
    if (entry.baseUrl) list.push(entry);
  }
  return list;
}

function normalizeUserSettings(payload) {
  const current = typeof payload === 'object' && payload ? payload : {};
  const normalized = {};

  for (const key of ['baseUrl', 'apiKey', 'generationModel', 'editModel', 'responsesModel', 'chatModel', 'grokBaseUrl', 'grokApiKey', 'grokModel']) {
    if (Object.hasOwn(current, key)) {
      normalized[key] = String(current[key] || '').trim();
    }
  }

  const fallbacks = normalizeFallbacks(current.fallbacks);
  if (fallbacks !== undefined) normalized.fallbacks = fallbacks;

  return normalized;
}

function mergeDraftSettings(baseSettings, draft) {
  const normalized = normalizeUserSettings(draft);
  if (isMaskedSecret(normalized.apiKey, baseSettings.apiKey)) normalized.apiKey = baseSettings.apiKey;
  if (isMaskedSecret(normalized.grokApiKey, baseSettings.grokApiKey)) normalized.grokApiKey = baseSettings.grokApiKey;
  // 备用供应商的掩码密钥回填（按下标对应已有项）
  if (Array.isArray(normalized.fallbacks) && Array.isArray(baseSettings.fallbacks)) {
    normalized.fallbacks = normalized.fallbacks.map((entry, index) => {
      const previous = baseSettings.fallbacks[index] || {};
      const next = { ...entry };
      if (isMaskedSecret(next.apiKey, previous.apiKey)) next.apiKey = previous.apiKey;
      return next;
    });
  }
  return {
    ...baseSettings,
    ...normalized
  };
}

function validateUserSettings(settings) {
  for (const key of ['baseUrl', 'grokBaseUrl']) {
    if (settings[key] && !/^https?:\/\//.test(settings[key])) {
      return '接口地址必须以 http:// 或 https:// 开头。';
    }
  }

  if (Array.isArray(settings.fallbacks)) {
    for (const item of settings.fallbacks) {
      if (item.baseUrl && !/^https?:\/\//.test(item.baseUrl)) {
        return '备用供应商地址必须以 http:// 或 https:// 开头。';
      }
    }
  }

  return '';
}

function normalizeGenerationMethod(value) {
  if (value === 'auto') return 'auto';
  if (value === 'responses') return 'responses';
  if (value === 'chat') return 'chat';
  return 'generations';
}

function validateJobModelSettings({ settings, provider, generationType, method }) {
  if (provider.provider === 'openai' && !settings.apiKey) return missingModelMessage;
  if (provider.provider === 'xai' && !settings.grokApiKey) return missingModelMessage;
  const configured = (value) => String(value || '').trim();

  if (provider.provider === 'xai') {
    return configured(settings.grokModel || provider.defaultGenerationModel)
      ? ''
      : missingModelMessage;
  }

  if (provider.provider !== 'openai') return '当前模型提供商不受支持。';

  if (generationType === 'image-to-image') {
    const editModel = configured(settings.editModel || settings.generationModel || provider.defaultEditModel);
    return editModel ? '' : missingModelMessage;
  }

  if (method === 'responses') {
    return configured(settings.responsesModel)
      ? ''
      : missingModelMessage;
  }

  if (method === 'chat') {
    return configured(settings.chatModel)
      ? ''
      : missingModelMessage;
  }

  if (method === 'generations') {
    return configured(settings.generationModel || provider.defaultGenerationModel)
      ? ''
      : missingModelMessage;
  }

  return configured(settings.generationModel || settings.responsesModel || settings.chatModel || provider.defaultGenerationModel)
    ? ''
    : missingModelMessage;
}

function resolvedValue(userValue, providerDefault, envValue) {
  return String(userValue || providerDefault || envValue || '').trim();
}

function parseJsonBody(text) {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

function passwordFingerprint(user) {
  // 密码指纹：绑定 token 与签发时的密码，密码修改后所有旧 token 自动失效。
  return createHmac('sha256', tokenSecret).update(user.passwordHash).digest('base64url').slice(0, 16);
}

function createToken(user) {
  const payload = Buffer.from(JSON.stringify({ id: user.id, username: user.username, pwd: passwordFingerprint(user) })).toString('base64url');
  const signature = createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyToken(token) {
  const [payload, signature, extra] = String(token || '').split('.');
  if (!payload || !signature || extra !== undefined) return null;

  const expected = createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  if (!/^[A-Za-z0-9_-]{43}$/.test(signature) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;

  const parsed = parseJsonBody(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!parsed?.id) return null;
  const user = store.users.find((item) => item.id === parsed.id) || null;
  if (!user) return null;
  // 旧版 token 无 pwd 字段或密码已修改 → 一律视为失效，要求重新登录。
  if (parsed.pwd !== passwordFingerprint(user)) return null;
  return user;
}

function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer /i, '');
  const user = verifyToken(token);

  if (!user) {
    return res.status(401).json({ error: '请先登录。' });
  }

  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: '只有管理员可以执行该操作。' });
  }

  next();
}

function sendJobEvent(res, job, user = { role: 'user', id: job.userId }) {
  res.write(`data: ${JSON.stringify(publicJob(job, user))}\n\n`);
}

function notifyJob(job) {
  const subscribers = jobSubscribers.get(job.id);
  if (!subscribers) return;

  for (const res of subscribers) {
    sendJobEvent(res, job);
  }

  if (job.status === 'completed' || job.status === 'failed') {
    for (const res of subscribers) {
      res.end();
    }
    jobSubscribers.delete(job.id);
  }
}

function visibleJobs(user) {
  if (user.role === 'admin') return store.jobs;
  return store.jobs.filter((job) => job.userId === user.id && !job.hiddenForUserIds?.includes(user.id));
}

function canViewJob(user, job) {
  return user.role === 'admin' || (job.userId === user.id && !job.hiddenForUserIds?.includes(user.id));
}

function publicJob(job, user) {
  const includeOwner = user.role === 'admin';

  return {
    id: job.id,
    batchId: job.batchId || job.id,
    batchSize: job.batchSize || 1,
    batchIndex: job.batchIndex || 0,
    prompt: job.prompt,
    providerId: job.providerId,
    providerName: job.providerName,
    generationType: job.generationType,
    method: job.method || 'generations',
    ratio: job.ratio,
    resolution: job.resolution,
    size: job.size || job.ratio,
    style: job.style,
    warning: job.warning || '',
    imageUrl: (job.imageKey || job.imageUrl) ? `/api/jobs/${job.id}/image` : '',
    inputImages: job.generationType === 'image-to-image' ? normalizeInputImages(job.inputImages, job.inputImage, true).map((image) => ({
      id: image.id,
      dataUrl: `/api/jobs/${job.id}/references/${image.id}`,
      name: image.name,
      width: image.width,
      height: image.height
    })) : [],
    status: job.status,
    progress: job.progress,
    progressMessage: job.progressMessage,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
    username: includeOwner ? job.username : ''
  };
}

function resumeRunningJobs() {
  // 运行中的请求可能已被上游接单，重启后不自动重复提交。
  const interrupted = store.jobs.filter((job) => job.status === 'running');
  for (const job of interrupted) {
    job.status = 'failed';
    job.error = '服务在生成期间重启，请手动重新提交。';
    job.progressMessage = '生成中断';
    job.updatedAt = new Date().toISOString();
  }
  if (interrupted.length) saveStore();
  setImmediate(pumpQueue);
}

function pumpQueue() {
  for (const job of store.jobs) {
    if (runningJobs.size >= maxRunningJobs()) break;
    if (job.status === 'queued') void runGeneration(job).catch((error) => console.error('任务状态写入失败', error.message));
  }
}

// Windows 上其他程序正在读文件时，替换操作可能暂时失败。每次重试写入最新状态。
async function saveJobState() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return saveStore();
    } catch (error) {
      if (attempt >= 3 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

async function runGeneration(job) {
  runningJobs.add(job.id);
  try {
    job.status = 'running';
    job.progress = 15;
    job.progressMessage = '正在请求模型生成图片';
    job.updatedAt = new Date().toISOString();
    await saveJobState();
    if (!store.jobs.includes(job)) return;
    notifyJob(job);
    try {
      const source = await generateImage(job);
      if (!store.jobs.includes(job)) return;
      const { data } = source.startsWith('data:') ? decodeDataImage(source) : await readRemoteImage(source);
      if (data.length > 32 * 1024 * 1024) throw new Error('上游图片超过 32 MB。');
      if (!store.jobs.includes(job)) return;
      job.imageKey = saveImage(imageDir, data);
      delete job.imageUrl;
      job.status = 'completed';
      job.progress = 100;
      job.progressMessage = '图片生成完成';
      job.completedAt = new Date().toISOString();
    } catch (error) {
      if (!store.jobs.includes(job)) return;
      job.status = 'failed';
      job.progressMessage = '生成失败';
      job.error = ['TimeoutError', 'AbortError'].includes(error.name)
        ? '上游请求超时，请稍后重试。'
        : redactSecrets(error.message);
    }
    job.updatedAt = new Date().toISOString();
    await saveJobState();
    if (!store.jobs.includes(job)) return;
    notifyJob(job);
  } catch (error) {
    if (job.status === 'running') {
      job.status = 'failed';
      job.error = '任务状态写入失败，未向上游提交。';
    }
    if (store.jobs.includes(job)) notifyJob(job);
    throw error;
  } finally {
    runningJobs.delete(job.id);
    setImmediate(pumpQueue);
  }
}

// 判断一次上游失败是否值得顺延到备用供应商：
// 只有「网络错误 / 超时 / 5xx」才顺延；4xx（参数/鉴权等）不顺延。
function isFailoverWorthy(error) {
  if (!error) return false;
  if (['TimeoutError', 'AbortError'].includes(error.name)) return true;
  const status = error.upstreamStatus;
  if (typeof status === 'number') return status >= 500;
  // 没有 status 的（fetch 网络错误、DNS 失败等）也视为可顺延
  return !error.userFacing;
}

async function generateImage(job) {
  const provider = providers.find((item) => item.id === job.providerId);
  const user = store.users.find((item) => item.id === job.userId);
  const settings = settingsForUser(user || {});

  // 主配置 + 最多 2 个备用，按顺序尝试；只对可顺延的错误换下一个。
  const candidates = [settings, ...(Array.isArray(settings.fallbacks) ? settings.fallbacks : [])];
  let lastError;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      if (provider?.provider === 'openai') return await generateOpenAiImage(job, provider, candidate);
      if (provider?.provider === 'xai') return await generateXaiImage(job, provider, candidate);
      throw new Error('当前模型提供商不受支持。');
    } catch (error) {
      lastError = error;
      const hasNext = index < candidates.length - 1;
      if (!hasNext || !isFailoverWorthy(error)) throw error;
      // 顺延到下一个备用供应商
      console.warn(`[failover] 供应商 #${index} 失败，尝试下一个备用：`, error?.message || error);
    }
  }
  throw lastError;
}

// 是否走异步任务协议（/v1/images/tasks → 轮询）：由 config/models.json 的
// asyncTasks 开关决定，不再按域名判断，任何上游都能配置为异步协议。
function usesAsyncTasks(provider) {
  return provider.provider === 'openai' && Boolean(provider.asyncTasks);
}

function usesMagius(provider, settings) {
  return usesAsyncTasks(provider);
}

async function generateOpenAiImage(job, provider, settings) {
  const apiKey = settings.apiKey;

  if (!apiKey) throw new Error(missingModelMessage);

  if (job.generationType === 'image-to-image') {
    return generateOpenAiImageEdit(job, provider, settings, apiKey);
  }

  if (usesMagius(provider, settings)) {
    if (['responses', 'chat'].includes(job.method)) throw new Error('当前上游为异步任务协议，文生图请使用自动或 Images 调用方式。');
    const model = resolvedValue(settings.generationModel, provider.defaultGenerationModel, process.env.DEFAULT_GPT_IMAGE_MODEL);
    assertModel(model, 'Images 模型');
    const baseUrl = resolvedValue(settings.baseUrl, provider.defaultBaseUrl, process.env.DEFAULT_GPT_BASE_URL);
    return generateMagiusImage({ model, prompt: job.prompt, size: sizeForJob(job) }, apiKey, magiusTimeoutMs(), baseUrl);
  }

  const method = resolveOpenAiTextMethod(job, provider, settings);

  if (method === 'responses') {
    return generateOpenAiResponsesImage(job, provider, settings, apiKey);
  }

  if (method === 'chat') {
    return generateOpenAiChatImage(job, provider, settings, apiKey);
  }

  const payload = {
    model: resolvedValue(settings.generationModel, provider.defaultGenerationModel, process.env.DEFAULT_GPT_IMAGE_MODEL),
    prompt: job.prompt,
    size: sizeForJob(job),
    ...imageResponseFormat(settings, provider)
  };

  for (const [key, value] of Object.entries(provider.extraPayload || {})) {
    if (!Object.hasOwn(payload, key)) payload[key] = value;
  }

  assertModel(payload.model, 'Images 模型');

  const endpoint = routeFromBaseUrl(resolvedValue(settings.baseUrl, provider.defaultBaseUrl, process.env.DEFAULT_GPT_BASE_URL), '/v1/images/generations');
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(upstreamTimeoutMs()),
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  return readImageResponse(response, provider);
}

async function generateOpenAiImageEdit(job, provider, settings, apiKey) {
  const inputImages = normalizeInputImages(job.inputImages, job.inputImage, true);
  const magius = usesMagius(provider, settings);
  if (magius && inputImages.length > magiusReferenceLimit) throw new Error(`异步任务协议最多上传 ${magiusReferenceLimit} 张参考图。`);
  const formData = new FormData();
  const model = resolvedValue(settings.editModel, settings.generationModel || provider.defaultEditModel || provider.defaultGenerationModel, process.env.DEFAULT_GPT_EDIT_MODEL);

  assertModel(model, 'Edits 模型');
  formData.append('model', model);
  formData.append('prompt', job.prompt);
  formData.append('size', magius && job.ratio === 'original' ? 'auto' : sizeForJob(job));
  const format = magius ? 'url' : imageResponseFormat(settings, provider).response_format;
  if (format) formData.append('response_format', format);
  inputImages.forEach((image, index) => {
    const { data, mimeType } = image.imageKey ? readImage(imageDir, image.imageKey) : decodeDataImage(image.dataUrl);
    formData.append(magius ? 'image' : 'image[]', new Blob([data], { type: mimeType }), image.name || 'reference-' + (index + 1) + '.jpg');
  });

  for (const [key, value] of Object.entries(magius ? {} : provider.extraPayload || {})) {
    if (!formData.has(key)) formData.append(key, value);
  }

  const response = await fetch(routeFromBaseUrl(resolvedValue(settings.baseUrl, provider.defaultBaseUrl, process.env.DEFAULT_GPT_BASE_URL), '/v1/images/edits'), {
    method: 'POST',
    signal: AbortSignal.timeout(upstreamTimeoutMs()),
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`
    },
    body: formData
  });

  return readImageResponse(response, provider);
}

async function generateOpenAiResponsesImage(job, provider, settings, apiKey) {
  const model = resolvedValue(settings.responsesModel, provider.defaultResponsesModel, process.env.DEFAULT_GPT_RESPONSES_MODEL);
  assertModel(model, 'Responses 模型');

  const payload = {
    model,
    input: job.prompt,
    tools: [
      {
        type: 'image_generation',
        model: resolvedValue(settings.generationModel, provider.defaultGenerationModel),
        size: sizeForJob(job),
        quality: 'auto',
        background: 'auto',
        output_format: 'png',
        moderation: 'low'
      }
    ],
    tool_choice: {
      type: 'image_generation'
    }
  };

  const endpoint = routeFromBaseUrl(resolvedValue(settings.baseUrl, provider.defaultBaseUrl, process.env.DEFAULT_GPT_BASE_URL), '/v1/responses');
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(upstreamTimeoutMs()),
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  return readImageResponse(response, provider);
}

async function generateOpenAiChatImage(job, provider, settings, apiKey) {
  const model = resolvedValue(settings.chatModel, provider.defaultChatModel, process.env.DEFAULT_GPT_CHAT_MODEL);
  assertModel(model, 'Chat 模型');

  const payload = {
    model,
    messages: [
      {
        role: 'user',
        content: job.prompt
      }
    ],
    tools: [
      {
        type: 'image_generation',
        model: resolvedValue(settings.generationModel, provider.defaultGenerationModel),
        size: sizeForJob(job),
        quality: 'auto',
        background: 'auto',
        output_format: 'png'
      }
    ],
    tool_choice: {
      type: 'image_generation'
    }
  };

  const endpoint = routeFromBaseUrl(resolvedValue(settings.baseUrl, provider.defaultBaseUrl, process.env.DEFAULT_GPT_BASE_URL), '/v1/chat/completions');
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(upstreamTimeoutMs()),
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  return readImageResponse(response, provider);
}

async function generateXaiImage(job, provider, settings) {
  const apiKey = settings.grokApiKey;

  if (!apiKey) throw new Error(missingModelMessage);

  if (job.generationType === 'image-to-image') {
    throw new Error('Grok 官方图片接口当前仅启用文生图。');
  }

  const model = resolvedValue(settings.grokModel, provider.defaultGenerationModel, process.env.DEFAULT_GROK_IMAGE_MODEL);
  assertModel(model, 'Grok 模型');

  const payload = {
    model,
    prompt: job.prompt,
    ...xaiImageSizeParams(job),
    response_format: provider.responseFormat || 'b64_json'
  };

  for (const [key, value] of Object.entries(provider.extraPayload || {})) {
    payload[key] = value;
  }

  const endpoint = routeFromBaseUrl(resolvedValue(settings.grokBaseUrl, provider.defaultBaseUrl, process.env.DEFAULT_GROK_BASE_URL), '/v1/images/generations');
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(upstreamTimeoutMs()),
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  return readImageResponse(response, provider);
}

// response_format 由 config/models.json 的 responseFormat 决定：
// 留空 = 不发送该参数（让上游用自己的默认），非空 = 按该值发送。
// 不再对 api.openai.com 做主机名特判，方便对接任意第三方供应商。
function imageResponseFormat(settings, provider) {
  const format = String(provider.responseFormat || '').trim();
  return format ? { response_format: format } : {};
}

async function readImageResponse(response, provider) {
  const body = await response.text();
  const data = parseJsonBody(body);
  if (!response.ok) {
    const error = new Error(formatProviderError(provider.name, response, data, body));
    error.upstreamStatus = response.status;
    throw error;
  }
  return extractImageUrl(data);
}

function formatProviderError(providerName, response, data, bodyText, fallback = '') {
  const rawMessage = data?.error?.message || data?.message || fallback || bodyText?.slice(0, 180) || `${providerName} 图片生成失败。`;
  // 上游原文可能带内部主机、请求 ID 或凭据片段，展示给用户前先脱敏并截断。
  const upstreamMessage = redactSecrets(rawMessage).slice(0, 200);
  if (response.status >= 500) return `${providerName} 上游服务暂时异常（HTTP ${response.status}）：${upstreamMessage}`;
  if (response.status === 401 || response.status === 403) return `${providerName} API Key 无效或权限不足。`;
  if (response.status === 404) return `${providerName} 图片接口地址无效，请检查 Base URL。`;
  return `${providerName} 图片生成失败（HTTP ${response.status}）：${upstreamMessage}`;
}

function extractImageUrl(data) {
  const found = findImageInResponse(data);
  if (found) return found;
  throw new Error('模型返回中未找到图片。');
}

function findImageInResponse(value, seen = new WeakSet()) {
  if (value == null) return '';

  if (typeof value === 'string') {
    const text = value.trim().replace(/\\\//g, '/');
    const markdownMatch = /!\[[^\]]*]\(\s*<?((?:https?:\/\/|data:image\/)[^)\s>]+)>?/i.exec(text);
    if (markdownMatch) return markdownMatch[1];
    if (text.startsWith('http://') || text.startsWith('https://') || text.startsWith('data:image/')) return text;
    if (looksLikeBase64Image(text)) return `data:image/png;base64,${text.replace(/\s/g, '')}`;
    return '';
  }

  if (typeof value !== 'object') return '';
  if (seen.has(value)) return '';
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findImageInResponse(item, seen);
      if (found) return found;
    }
    return '';
  }

  for (const key of ['b64_json', 'image_base64', 'base64', 'result']) {
    if (typeof value[key] === 'string' && looksLikeBase64Image(value[key])) {
      return value[key].startsWith('data:image/') ? value[key] : `data:image/png;base64,${value[key].replace(/\s/g, '')}`;
    }
  }

  for (const key of ['url', 'image_url', 'output_url']) {
    if (typeof value[key] === 'string') {
      const found = findImageInResponse(value[key], seen);
      if (found) return found;
    }
  }

  for (const child of Object.values(value)) {
    const found = findImageInResponse(child, seen);
    if (found) return found;
  }

  return '';
}

function looksLikeBase64Image(value) {
  const text = String(value || '').trim();
  if (text.startsWith('data:image/')) return true;
  return text.length > 80 && /^[A-Za-z0-9+/=\s]+$/.test(text);
}

function routeFromBaseUrl(baseUrl, route) {
  const input = String(baseUrl || '').trim().replace(/\/+$/, '');
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const routeWithoutV1 = normalizedRoute.replace(/^\/v1\//, '/');

  if (input.endsWith(normalizedRoute) || input.endsWith(routeWithoutV1)) return input;
  if (input.endsWith('/v1')) return `${input}${routeWithoutV1}`;
  return `${input}/v1${routeWithoutV1}`;
}

function resolveOpenAiTextMethod(job, provider, settings) {
  if (job.method && job.method !== 'auto') return job.method;
  if (provider.supportsTextToImage && settings.generationModel) return 'generations';
  if (provider.supportsResponses && settings.responsesModel) return 'responses';
  if (provider.supportsChatCompletions && settings.chatModel) return 'chat';
  if (provider.defaultGenerationModel) return 'generations';
  throw new Error(missingModelMessage);
}

function assertModel(model, label) {
  if (!model) throw new Error(missingModelMessage);
}

async function readRemoteImage(source) {
  const { data } = await downloadRemoteImage(source);
  return { data, mimeType: detectImageType(data) };
}

function sendDataImage(res, dataUrl) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) return res.status(404).json({ error: '图片不存在。' });
  const data = Buffer.from(match[2], 'base64');
  // 旧版本可能保存了 SVG 占位图，保留沙箱响应以兼容原有历史。
  return sendStoredImage(res, { data, mimeType: match[1] === 'image/svg+xml' ? match[1] : detectImageType(data) });
}

function sendStoredImage(res, { data, mimeType }) {
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, no-store');
  return res.type(mimeType).send(data);
}

function dataUrlToApproxBytes(dataUrl) {
  const base64 = String(dataUrl || '').split(',')[1] || '';
  return Math.ceil((base64.length * 3) / 4);
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function sizeForJob(job) {
  if (/^\d{2,4}x\d{2,4}$/.test(job.size || '')) return job.size;
  return sizeForRatio(job.ratio);
}

function sizeForRatio(ratio) {
  if (ratio === '16:9') return '1536x864';
  if (ratio === '9:16') return '864x1536';
  if (ratio === '4:3') return '1280x960';
  return '1024x1024';
}

const host = process.env.BIND_HOST || '0.0.0.0';
app.listen(port, host, () => {
  console.log(`Image Studio API running on http://${host}:${port}`);
  if (process.env.SKIP_TUNNEL !== '1') startTunnel(port);
});
