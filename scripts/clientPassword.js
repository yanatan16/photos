import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Changing any of these makes every stored hash useless.
const HASH_BYTES = 32;
const COST = {
  N: 2 ** 15,
  r: 8,
  p: 1,
  // This cost needs just over Node's default limit of 32 MiB.
  maxmem: 64 * 1024 * 1024,
};

const SALT_BYTES = 16;

// People retype these from a message, so capitals and separators do not count.
export const normalizePassword = (text) =>
  text.toLowerCase().replace(/[\s-]+/g, '-').replace(/^-|-$/g, '');

const derive = (password, salt) => new Promise((resolve, reject) => {
  scrypt(normalizePassword(password), salt, HASH_BYTES, COST, (error, hash) => {
    if (error) reject(error);
    else resolve(hash);
  });
});

export const hashPassword = async (password) => {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
};

export const verifyPassword = async (password, { salt, hash }) =>
  timingSafeEqual(await derive(password, Buffer.from(salt, 'base64')), Buffer.from(hash, 'base64'));
