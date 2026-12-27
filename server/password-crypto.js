import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// 密码的可逆存储：AES-256-GCM。密钥文件由 index.js 在 DATA_DIR 下生成并传入。
// 仅管理员接口可读取明文；登录校验依然用 scrypt 哈希（password.js）。

export function encryptPassword(plain, key) {
  if (!plain) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
}

export function decryptPassword(payload, key) {
  try {
    const [ivB64, tagB64, dataB64] = String(payload || '').split(':');
    if (!ivB64 || !tagB64 || !dataB64) return '';
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    // 密钥不匹配或数据损坏：返回空，不阻断用户列表。
    return '';
  }
}
