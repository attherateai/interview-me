import { compare, hash } from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import { User } from '@/lib/db/schema';

const key = new TextEncoder().encode(process.env.AUTH_SECRET);
const SALT_ROUNDS = 10;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
// Renewal keeps an active session alive, but never beyond this age.
const MAX_SESSION_AGE_MS = 7 * ONE_DAY_MS;

export async function hashPassword(password: string) {
  return hash(password, SALT_ROUNDS);
}

export async function comparePasswords(
  plainTextPassword: string,
  hashedPassword: string
) {
  return compare(plainTextPassword, hashedPassword);
}

type SessionData = {
  user: { id: number };
  expires: string;
  // When the user signed in; carried over unchanged on renewal.
  authenticatedAt: number;
  sessionVersion: number;
};

export async function signToken(payload: SessionData) {
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1 day from now')
    .sign(key);
}

export async function verifyToken(input: string) {
  const { payload } = await jwtVerify(input, key, {
    algorithms: ['HS256'],
  });
  const session = payload as unknown as SessionData;
  if (
    typeof session.authenticatedAt !== 'number' ||
    typeof session.sessionVersion !== 'number' ||
    Date.now() - session.authenticatedAt > MAX_SESSION_AGE_MS
  ) {
    throw new Error('Session is too old, sign in again');
  }
  return session;
}

export async function getSession() {
  const session = (await cookies()).get('session')?.value;
  if (!session) return null;
  return await verifyToken(session);
}

export async function setSession(user: Pick<User, 'id' | 'sessionVersion'>) {
  const expiresInOneDay = new Date(Date.now() + ONE_DAY_MS);
  const session: SessionData = {
    user: { id: user.id },
    expires: expiresInOneDay.toISOString(),
    authenticatedAt: Date.now(),
    sessionVersion: user.sessionVersion,
  };
  const encryptedSession = await signToken(session);
  (await cookies()).set('session', encryptedSession, {
    expires: expiresInOneDay,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
  });
}
