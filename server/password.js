import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

// 不存在的账号也执行一次等价的 scrypt 计算，让耗时与真实账号一致，避免时序枚举。
const DUMMY_SALT = '00000000000000000000000000000000';

export function verifyPassword(user, password) {
  const stored = String(user?.passwordHash || '');
  const [salt, hash] = stored.split(':');
  const valid = Boolean(salt) && /^[a-f0-9]{128}$/.test(hash || '');
  // 无论账号是否存在都算一次 scrypt：invalid 只需比对空串，成本与真实校验对齐。
  const actual = scryptSync(password, valid ? salt : DUMMY_SALT, 64);
  if (!valid) return false;
  return timingSafeEqual(Buffer.from(hash, 'hex'), actual);
}
