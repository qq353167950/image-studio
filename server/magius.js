import { setTimeout as delay } from 'node:timers/promises';

// 异步任务协议（/v1/images/tasks → 轮询 → 取 url）不再绑定某个域名：
// 任何配置为 asyncTasks 的上游都按它的 Base URL 走同一套字段约定。
export const magiusReferenceLimit = 4;

// 从 Base URL 推导任务接口地址。兼容 `https://host`、`https://host/v1`、`https://host/v1/`。
export function tasksEndpoint(baseUrl) {
  const origin = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!/^https?:\/\//i.test(origin)) return '';
  return origin + '/v1/images/tasks';
}

export async function generateMagiusImage(payload, apiKey, timeoutMs, baseUrl) {
  const endpoint = tasksEndpoint(baseUrl);
  if (!endpoint) throw new Error('异步任务上游地址无效，请检查 Base URL。');
  const headers = { Authorization: 'Bearer ' + apiKey };
  const requestOptions = { headers, redirect: 'error' };
  let response;
  let task;
  try {
    response = await fetch(endpoint, {
      ...requestOptions,
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.min(timeoutMs, 15000))
    });
    task = await readTask(response);
  } catch {
    throw new Error('异步任务提交结果未知，未自动重提。请先在上游查看任务记录。');
  }
  if (!response.ok) throw taskError(response, task);
  if (typeof task?.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(task.id)) {
    throw new Error('上游未返回有效的任务编号，未自动重提。请先在上游查看任务记录。');
  }
  return pollTask(endpoint + '/' + task.id, requestOptions, Math.min(timeoutMs, 310000));
}

async function pollTask(url, requestOptions, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    while (true) {
      signal.throwIfAborted();
      const result = await getTask(url, requestOptions, signal);
      if (result) {
        if (result.status === 'succeeded') {
          if (typeof result.url !== 'string' || !/^https?:\/\//i.test(result.url)) {
            throw new Error('Magius 任务已完成，但未返回有效的图片链接。');
          }
          return result.url;
        }
        if (result.status === 'failed') {
          throw new Error('Magius 生图失败：' + (messageFromTask(result) || '上游未返回失败原因。'));
        }
        // 状态缺失（200 空体 / 网关占位页）视为瞬态，继续轮询而不是直接判失败。
        if (result.status && !['queued', 'pending', 'running', 'processing'].includes(result.status)) {
          throw new Error('Magius 返回了无法识别的任务状态，请先在上游查看任务记录。');
        }
      }
      await delay(3000, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error('Magius 等待超时，任务可能仍在运行。请先在上游查看任务记录。');
    throw error;
  }
}

async function getTask(url, requestOptions, signal) {
  let response;
  let task;
  try {
    response = await fetch(url, { ...requestOptions, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      return null;
    }
    task = await readTask(response);
  } catch {
    // 轮询请求可以重试。提交请求可能已接单，不能用同样的重试策略。
    return null;
  }
  if (!response.ok) throw taskError(response, task);
  return task;
}

async function readTask(response) {
  const body = await response.text();
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // 空体 / 网关占位页：返回 null，由调用方按瞬态处理。
    return null;
  }
}

function messageFromTask(task) {
  // task 可能为 null（空响应体 / 非法 JSON）。
  const message = typeof task?.error === 'string' ? task.error : task?.error?.message || task?.message;
  return typeof message === 'string' ? message.slice(0, 240) : '';
}

function taskError(response, task) {
  const message = messageFromTask(task);
  return new Error('Magius 请求失败（HTTP ' + response.status + '）' + (message ? '：' + message : '。'));
}
