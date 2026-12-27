import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(network, prefix);
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked.addSubnet(network, prefix, 'ipv6');
const mimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

export async function downloadRemoteImage(source) {
  let url = new URL(source);
  const signal = AbortSignal.timeout(15000);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) break;
    const family = isIP(hostname);
    const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true });
    if (!addresses.length || addresses.some(({ address, family }) => family === 4
      ? blocked.check(address)
      : !globalIpv6.check(address, 'ipv6') || blocked.check(address, 'ipv6'))) break;
    const response = await new Promise((resolve, reject) => {
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      // 连接使用已校验的地址，避免请求时再次解析域名。
      send(url, { agent: false, signal, lookup: (_name, options, callback) => options.all
        ? callback(null, addresses)
        : callback(null, addresses[0].address, addresses[0].family) }, resolve).on('error', reject).end();
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      response.destroy();
      url = new URL(response.headers.location, url);
      continue;
    }
    const mimeType = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (response.statusCode !== 200 || !mimeTypes.has(mimeType)) {
      response.destroy();
      break;
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 32 * 1024 * 1024) throw new Error('上游图片超过 32 MB。');
      chunks.push(chunk);
    }
    if (length) return { data: Buffer.concat(chunks), mimeType };
    break;
  }
  throw new Error('上游图片链接不可用，或图片格式不受支持。');
}

/**
 * 校验「用户可配置的上游地址」不能指向内网/回环/保留地址。
 * 用于 Base URL 这类会被服务端直接请求的字段（防 SSRF）。
 * 返回 '' 表示通过，否则返回可展示的错误文案。
 */
export async function assertPublicEndpoint(baseUrl) {
  // 集成测试/自托管内网场景可用环境变量显式放行；生产默认启用校验。
  if (process.env.DISABLE_SSRF_GUARD === '1') return '';
  let url;
  try {
    url = new URL(String(baseUrl || ''));
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(url.protocol)) return '接口地址必须以 http:// 或 https:// 开头。';
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  let addresses;
  if (family) {
    addresses = [{ address: hostname, family }];
  } else {
    try {
      addresses = await lookup(hostname, { all: true });
    } catch {
      return '接口地址的域名无法解析，请检查后重试。';
    }
  }
  if (!addresses?.length) return '接口地址的域名无法解析，请检查后重试。';
  const blockedAddress = addresses.some(({ address, family: f }) => (f === 4
    ? blocked.check(address)
    : !globalIpv6.check(address, 'ipv6') || blocked.check(address, 'ipv6')));
  return blockedAddress ? '接口地址不能指向内网或保留地址。' : '';
}
