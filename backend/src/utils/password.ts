import bcrypt from "bcrypt";

const SALT_ROUNDS = 12;

// A login for an address without an account is compared against this hash, so
// it costs the same bcrypt run as a wrong password. It is the hash of random
// bytes that were not kept, and its cost has to stay SALT_ROUNDS.
export const DUMMY_PASSWORD_HASH = "$2b$12$.Qt1/nn6lWmWbnZflkpKPu.YwYhWo1gDuAK6EHpmE5wzLmQVB3Fyi";

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export function hashPasswordSync(password: string): string {
  return bcrypt.hashSync(password, SALT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
