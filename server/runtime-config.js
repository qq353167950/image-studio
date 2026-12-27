import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 运行时配置：管理后台「通用配置」可改的项。
// 取值优先级：runtime-config.json > 环境变量 > 内置默认值。
// 保存后可立即生效（读取时始终走 get()），不需要重启服务。
//
// 启动一次性项（PORT / DATA_DIR / MODEL_CONFIG_PATH / JSON 请求体上限等）
// 不在此列，它们在模块加载时读取一次，改了必须重启进程。

const __dirname = dirname(fileURLToPath(import.meta.url));
export const RUNTIME_CONFIG_PATH = join(__dirname, '..', 'config', 'runtime-config.json');

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// 每一项：默认值 + 校验 + 文案（给管理后台用）
export const RUNTIME_CONFIG_FIELDS = [
  {
    key: 'maxRunningJobs',
    env: 'MAX_RUNNING_JOBS',
    label: '同时运行的任务数',
    hint: '同一时刻最多并行处理多少个生成任务。超过后会进入排队。默认 2。',
    default: (env) => positiveInt(env.MAX_RUNNING_JOBS, 2),
    validate: (value) => (Number.isSafeInteger(value) && value >= 1 && value <= 64 ? '' : '请填写 1～64 的整数。')
  },
  {
    key: 'maxQueuedJobs',
    env: 'MAX_QUEUED_JOBS',
    label: '排队任务上限',
    hint: '排队（未开始）的任务最多允许多少个，超出后新提交会被拒绝并提示稍后重试。默认 64。',
    default: (env) => positiveInt(env.MAX_QUEUED_JOBS, 64),
    validate: (value) => (Number.isSafeInteger(value) && value >= 1 && value <= 10000 ? '' : '请填写 1～10000 的整数。')
  },
  {
    key: 'upstreamTimeoutMs',
    env: 'UPSTREAM_TIMEOUT_MS',
    label: '上游请求超时（毫秒）',
    hint: '调用上游生图接口的超时时间。超时后任务标记失败，不会自动重试。默认 300000（5 分钟）。',
    default: (env) => positiveInt(env.UPSTREAM_TIMEOUT_MS, 300000),
    validate: (value) => (Number.isSafeInteger(value) && value >= 1000 && value <= 3600000 ? '' : '请填写 1000～3600000 的整数（毫秒）。')
  },
  {
    key: 'magiusTimeoutMs',
    env: 'MAGIUS_TIMEOUT_MS',
    label: '异步任务协议超时（毫秒）',
    hint: '异步任务协议（asyncTasks）轮询等待的最大时间。留空则跟随「上游请求超时」。',
    default: (env, resolved) => positiveInt(env.MAGIUS_TIMEOUT_MS, resolved.upstreamTimeoutMs || 310000),
    validate: (value) => (Number.isSafeInteger(value) && value >= 1000 && value <= 3600000 ? '' : '请填写 1000～3600000 的整数（毫秒）。')
  },
  {
    key: 'maxInputImageLength',
    env: 'MAX_INPUT_IMAGE_LENGTH',
    label: '单张参考图上限（字符）',
    hint: '单张参考图 Data URL 的最大长度，超出会被拒绝。前端会先压缩。默认 1400000。',
    default: (env) => positiveInt(env.MAX_INPUT_IMAGE_LENGTH, 1_400_000),
    validate: (value) => (Number.isSafeInteger(value) && value >= 10000 && value <= 20_000_000 ? '' : '请填写 10000～20000000 的整数。')
  },
  {
    key: 'maxInputImagesTotalBytes',
    env: 'MAX_INPUT_IMAGES_TOTAL_BYTES',
    label: '参考图总大小上限（字节）',
    hint: '所有参考图合计的最大字节数。默认 8388608（8 MiB）。',
    default: (env) => positiveInt(env.MAX_INPUT_IMAGES_TOTAL_BYTES, 8 * 1024 * 1024),
    validate: (value) => (Number.isSafeInteger(value) && value >= 1024 && value <= 512 * 1024 * 1024 ? '' : '请填写 1024～536870912 的整数（字节）。')
  },
  {
    key: 'historyRetentionDays',
    env: 'HISTORY_RETENTION_DAYS',
    label: '历史保留天数',
    hint: '任务历史与图片保留多少天，超过会被清理（排队/运行中的任务不会被清理）。默认 60。',
    default: (env) => positiveInt(env.HISTORY_RETENTION_DAYS, 60),
    validate: (value) => (Number.isSafeInteger(value) && value >= 1 && value <= 3650 ? '' : '请填写 1～3650 的整数。')
  }
];

const DEFAULTS_BY_KEY = new Map(RUNTIME_CONFIG_FIELDS.map((field) => [field.key, field]));

// 当前生效值（内存缓存，保存/加载时更新）
let current = {};

function readFileConfig(path) {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function buildDefaults(env) {
  const resolved = {};
  // 先算不依赖其它项的，再算 magiusTimeoutMs（它依赖 upstreamTimeoutMs）
  for (const field of RUNTIME_CONFIG_FIELDS) {
    if (field.key === 'magiusTimeoutMs') continue;
    resolved[field.key] = field.default(env, resolved);
  }
  for (const field of RUNTIME_CONFIG_FIELDS) {
    if (field.key === 'magiusTimeoutMs') resolved[field.key] = field.default(env, resolved);
  }
  return resolved;
}

function normalizeValue(field, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  return Math.trunc(value);
}

// 加载：runtime-config.json 覆盖 env / 默认值。只接受通过校验的值。
export function loadRuntimeConfig(path = RUNTIME_CONFIG_PATH, env = process.env) {
  const defaults = buildDefaults(env);
  const fileValues = readFileConfig(path);
  const next = { ...defaults };
  for (const field of RUNTIME_CONFIG_FIELDS) {
    if (!(field.key in fileValues)) continue;
    const value = normalizeValue(field, fileValues[field.key]);
    if (value === undefined) continue;
    if (field.validate(value)) continue;
    next[field.key] = value;
  }
  current = next;
  return current;
}

export function getRuntimeConfig() {
  return current;
}

export function getRuntimeConfigValue(key) {
  return current[key];
}

export function runtimeConfigFields() {
  return RUNTIME_CONFIG_FIELDS;
}

export function validateRuntimeConfigPatch(patch) {
  const errors = {};
  const next = {};
  for (const field of RUNTIME_CONFIG_FIELDS) {
    if (!(field.key in patch)) continue;
    const raw = patch[field.key];
    if (raw === '' || raw === null || raw === undefined) {
      errors[field.key] = '不能为空。';
      continue;
    }
    const value = normalizeValue(field, raw);
    if (value === undefined) {
      errors[field.key] = '请填写数字。';
      continue;
    }
    const message = field.validate(value);
    if (message) {
      errors[field.key] = message;
      continue;
    }
    next[field.key] = value;
  }
  return { errors, values: next };
}

// 保存：写盘 + 立即更新内存值，返回保存后的配置。
export function saveRuntimeConfig(patch, path = RUNTIME_CONFIG_PATH) {
  const { errors, values } = validateRuntimeConfigPatch(patch);
  if (Object.keys(errors).length) {
    const error = new Error('配置校验失败。');
    error.details = errors;
    throw error;
  }
  const existing = readFileConfig(path);
  const merged = { ...existing, ...values };
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
  loadRuntimeConfig(path);
  return current;
}

export function runtimeConfigFilePath() {
  return RUNTIME_CONFIG_PATH;
}
