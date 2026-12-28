import 'server-only';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { headers } from 'next/headers';
import { db } from '@/lib/db/drizzle';
import { rateLimits } from '@/lib/db/schema';

const WINDOW_SECONDS = 15 * 60;

export const TOO_MANY_ATTEMPTS =
  'Too many attempts. Please wait 15 minutes and try again.';

/**
 * The address appended by the proxy in front of the app. Earlier entries of
 * x-forwarded-for come from the caller and are not trusted.
 */
async function getClientAddress() {
  const forwarded = (await headers()).get('x-forwarded-for');
  return forwarded?.split(',').pop()?.trim() || null;
}

/** Counts one attempt and tells whether the key is still within its limit. */
async function withinLimit(name: string, limit: number) {
  const key = createHash('sha256').update(name).digest('hex');
  const windowIsOver = sql`${rateLimits.windowStart} < now() - make_interval(secs => ${WINDOW_SECONDS})`;

  const [row] = await db
    .insert(rateLimits)
    .values({ key, attempts: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        attempts: sql`case when ${windowIsOver} then 1 else ${rateLimits.attempts} + 1 end`,
        windowStart: sql`case when ${windowIsOver} then now() else ${rateLimits.windowStart} end`
      }
    })
    .returning({ attempts: rateLimits.attempts });

  return row.attempts <= limit;
}

export async function allowSignIn(email: string) {
  const address = await getClientAddress();
  const account = email.toLowerCase();

  return (
    (await withinLimit(`sign-in:address:${address}`, address ? 50 : 500)) &&
    (await withinLimit(`sign-in:pair:${address}:${account}`, 10)) &&
    (await withinLimit(`sign-in:account:${account}`, 50))
  );
}

export async function allowSignUp() {
  const address = await getClientAddress();
  return withinLimit(`sign-up:address:${address}`, address ? 10 : 100);
}
