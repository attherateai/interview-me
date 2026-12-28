'use server';

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/lib/db/drizzle';
import {
  users,
  teams,
  teamMembers,
  activityLogs,
  type NewActivityLog,
  ActivityType,
  invitations
} from '@/lib/db/schema';
import { comparePasswords, hashPassword, setSession } from '@/lib/auth/session';
import {
  allowSignIn,
  allowSignUp,
  TOO_MANY_ATTEMPTS
} from '@/lib/auth/rate-limit';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { getUser, getUserWithTeam } from '@/lib/db/queries';
import {
  validatedAction,
  validatedActionWithUser
} from '@/lib/auth/middleware';

const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

// Hash of a random value nobody knows. Compared for unknown addresses, so that
// they take as long to answer as registered ones.
const UNKNOWN_USER_HASH = hashPassword(randomBytes(32).toString('hex'));

function hashInviteToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function isUniqueViolation(error: unknown) {
  const { code, cause } = (error ?? {}) as { code?: string; cause?: unknown };
  return (
    code === '23505' || (cause as { code?: string } | undefined)?.code === '23505'
  );
}

type Database = Pick<typeof db, 'insert'>;

async function logActivity(
  teamId: number | null | undefined,
  userId: number,
  type: ActivityType,
  database: Database = db
) {
  if (teamId === null || teamId === undefined) {
    return;
  }
  const newActivity: NewActivityLog = {
    teamId,
    userId,
    action: type,
    ipAddress: ''
  };
  await database.insert(activityLogs).values(newActivity);
}

const signInSchema = z.object({
  email: z.string().email().min(3).max(255),
  password: z.string().min(8).max(100)
});

export const signIn = validatedAction(signInSchema, async (data, formData) => {
  const { email, password } = data;

  if (!(await allowSignIn(email))) {
    return { error: TOO_MANY_ATTEMPTS, email, password };
  }

  const userWithTeam = await db
    .select({
      user: users,
      team: teams
    })
    .from(users)
    .leftJoin(teamMembers, eq(users.id, teamMembers.userId))
    .leftJoin(teams, eq(teamMembers.teamId, teams.id))
    .where(eq(users.email, email))
    .limit(1);

  if (userWithTeam.length === 0) {
    await comparePasswords(password, await UNKNOWN_USER_HASH);
    return {
      error: 'Invalid email or password. Please try again.',
      email,
      password
    };
  }

  const { user: foundUser, team: foundTeam } = userWithTeam[0];

  const isPasswordValid = await comparePasswords(
    password,
    foundUser.passwordHash
  );

  if (!isPasswordValid) {
    return {
      error: 'Invalid email or password. Please try again.',
      email,
      password
    };
  }

  await Promise.all([
    setSession(foundUser),
    logActivity(foundTeam?.id, foundUser.id, ActivityType.SIGN_IN)
  ]);

  redirect('/dashboard');
});

const signUpSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(100),
  inviteToken: z.string().max(128).optional()
});

class SignUpError extends Error {}

export const signUp = validatedAction(signUpSchema, async (data) => {
  const { email, password, inviteToken } = data;

  if (!(await allowSignUp())) {
    return { error: TOO_MANY_ATTEMPTS, email, password };
  }

  const passwordHash = await hashPassword(password);

  // One transaction: a refused invitation must not leave an account behind.
  let createdUser: typeof users.$inferSelect;
  try {
    createdUser = await db.transaction(async (tx) => {
      let teamId: number;
      let role = 'owner';

      if (inviteToken) {
        // Accepting is part of the update, so a token works only once.
        const [invitation] = await tx
          .update(invitations)
          .set({ status: 'accepted' })
          .where(
            and(
              eq(invitations.tokenHash, hashInviteToken(inviteToken)),
              eq(invitations.email, email),
              eq(invitations.status, 'pending'),
              gt(invitations.expiresAt, new Date())
            )
          )
          .returning();

        if (!invitation) {
          throw new SignUpError('Invalid or expired invitation.');
        }

        teamId = invitation.teamId;
        role = invitation.role;
      } else {
        const [team] = await tx
          .insert(teams)
          .values({ name: `${email}'s Team`.slice(0, 100) })
          .returning();
        teamId = team.id;
      }

      const [user] = await tx
        .insert(users)
        .values({ email, passwordHash, role })
        .returning();

      await tx.insert(teamMembers).values({ userId: user.id, teamId, role });
      await logActivity(
        teamId,
        user.id,
        inviteToken ? ActivityType.ACCEPT_INVITATION : ActivityType.CREATE_TEAM,
        tx
      );
      await logActivity(teamId, user.id, ActivityType.SIGN_UP, tx);

      return user;
    });
  } catch (error) {
    if (error instanceof SignUpError) {
      return { error: error.message, email, password };
    }
    if (isUniqueViolation(error)) {
      return {
        error: 'Failed to create user. Please try again.',
        email,
        password
      };
    }
    throw error;
  }

  await setSession(createdUser);
  redirect('/dashboard');
});

export async function signOut() {
  const user = await getUser();
  if (user) {
    const userWithTeam = await getUserWithTeam(user.id);
    await Promise.all([
      // Revokes every token of this user, copied ones included.
      db
        .update(users)
        .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
        .where(eq(users.id, user.id)),
      logActivity(userWithTeam?.teamId, user.id, ActivityType.SIGN_OUT)
    ]);
  }
  (await cookies()).delete('session');
}

const updatePasswordSchema = z.object({
  currentPassword: z.string().min(8).max(100),
  newPassword: z.string().min(8).max(100),
  confirmPassword: z.string().min(8).max(100)
});

export const updatePassword = validatedActionWithUser(
  updatePasswordSchema,
  async (data, _, user) => {
    const { currentPassword, newPassword, confirmPassword } = data;

    const isPasswordValid = await comparePasswords(
      currentPassword,
      user.passwordHash
    );

    if (!isPasswordValid) {
      return {
        currentPassword,
        newPassword,
        confirmPassword,
        error: 'Current password is incorrect.'
      };
    }

    if (currentPassword === newPassword) {
      return {
        currentPassword,
        newPassword,
        confirmPassword,
        error: 'New password must be different from the current password.'
      };
    }

    if (confirmPassword !== newPassword) {
      return {
        currentPassword,
        newPassword,
        confirmPassword,
        error: 'New password and confirmation password do not match.'
      };
    }

    const newPasswordHash = await hashPassword(newPassword);
    const userWithTeam = await getUserWithTeam(user.id);

    const [[updatedUser]] = await Promise.all([
      db
        .update(users)
        .set({
          passwordHash: newPasswordHash,
          sessionVersion: sql`${users.sessionVersion} + 1`
        })
        .where(eq(users.id, user.id))
        .returning(),
      logActivity(userWithTeam?.teamId, user.id, ActivityType.UPDATE_PASSWORD)
    ]);

    // Other sessions end here; this browser gets a new one.
    await setSession(updatedUser);

    return {
      success: 'Password updated successfully.'
    };
  }
);

const deleteAccountSchema = z.object({
  password: z.string().min(8).max(100)
});

export const deleteAccount = validatedActionWithUser(
  deleteAccountSchema,
  async (data, _, user) => {
    const { password } = data;

    const isPasswordValid = await comparePasswords(password, user.passwordHash);
    if (!isPasswordValid) {
      return {
        password,
        error: 'Incorrect password. Account deletion failed.'
      };
    }

    const userWithTeam = await getUserWithTeam(user.id);

    await logActivity(
      userWithTeam?.teamId,
      user.id,
      ActivityType.DELETE_ACCOUNT
    );

    // Soft delete
    await db
      .update(users)
      .set({
        deletedAt: sql`CURRENT_TIMESTAMP`,
        email: sql`CONCAT(email, '-', id, '-deleted')` // Ensure email uniqueness
      })
      .where(eq(users.id, user.id));

    if (userWithTeam?.teamId) {
      await db
        .delete(teamMembers)
        .where(
          and(
            eq(teamMembers.userId, user.id),
            eq(teamMembers.teamId, userWithTeam.teamId)
          )
        );
    }

    (await cookies()).delete('session');
    redirect('/sign-in');
  }
);

const updateAccountSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100),
  email: z.string().email('Invalid email address').max(255),
  currentPassword: z.string().max(100).optional()
});

export const updateAccount = validatedActionWithUser(
  updateAccountSchema,
  async (data, _, user) => {
    const { name, email, currentPassword } = data;

    // The email is the sign-in name, so changing it needs the password.
    if (
      email !== user.email &&
      !(await comparePasswords(currentPassword ?? '', user.passwordHash))
    ) {
      return {
        name,
        error: 'Enter your current password to change your email.'
      };
    }

    const userWithTeam = await getUserWithTeam(user.id);

    try {
      await db.update(users).set({ name, email }).where(eq(users.id, user.id));
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { name, error: 'This email cannot be used.' };
      }
      throw error;
    }
    await logActivity(
      userWithTeam?.teamId,
      user.id,
      ActivityType.UPDATE_ACCOUNT
    );

    return { name, success: 'Account updated successfully.' };
  }
);

const removeTeamMemberSchema = z.object({
  memberId: z.coerce.number().int().positive()
});

export const removeTeamMember = validatedActionWithUser(
  removeTeamMemberSchema,
  async (data, _, user) => {
    const { memberId } = data;
    const userWithTeam = await getUserWithTeam(user.id);

    if (!userWithTeam?.teamId) {
      return { error: 'User is not part of a team' };
    }

    if (userWithTeam.teamRole !== 'owner') {
      return { error: 'Only a team owner can remove members' };
    }

    const { teamId } = userWithTeam;
    const removed = await db.transaction(async (tx) => {
      // Locks the owners, so that two removals cannot leave a team without one.
      const owners = await tx
        .select({ id: teamMembers.id })
        .from(teamMembers)
        .where(
          and(eq(teamMembers.teamId, teamId), eq(teamMembers.role, 'owner'))
        )
        .for('update');

      if (owners.length === 1 && owners[0].id === memberId) {
        return false;
      }

      await tx
        .delete(teamMembers)
        .where(
          and(eq(teamMembers.id, memberId), eq(teamMembers.teamId, teamId))
        );
      return true;
    });

    if (!removed) {
      return { error: 'A team needs at least one owner' };
    }

    await logActivity(
      userWithTeam.teamId,
      user.id,
      ActivityType.REMOVE_TEAM_MEMBER
    );

    return { success: 'Team member removed successfully' };
  }
);

const inviteTeamMemberSchema = z.object({
  email: z.string().email('Invalid email address').max(255),
  role: z.enum(['member', 'owner'])
});

export const inviteTeamMember = validatedActionWithUser(
  inviteTeamMemberSchema,
  async (data, _, user) => {
    const { email, role } = data;
    const userWithTeam = await getUserWithTeam(user.id);

    if (!userWithTeam?.teamId) {
      return { error: 'User is not part of a team' };
    }

    if (userWithTeam.teamRole !== 'owner') {
      return { error: 'Only a team owner can invite members' };
    }

    const existingMember = await db
      .select()
      .from(users)
      .leftJoin(teamMembers, eq(users.id, teamMembers.userId))
      .where(
        and(eq(users.email, email), eq(teamMembers.teamId, userWithTeam.teamId))
      )
      .limit(1);

    if (existingMember.length > 0) {
      return { error: 'User is already a member of this team' };
    }

    // Check if there's an existing invitation
    const existingInvitation = await db
      .select()
      .from(invitations)
      .where(
        and(
          eq(invitations.email, email),
          eq(invitations.teamId, userWithTeam.teamId),
          eq(invitations.status, 'pending'),
          gt(invitations.expiresAt, new Date())
        )
      )
      .limit(1);

    if (existingInvitation.length > 0) {
      return { error: 'An invitation has already been sent to this email' };
    }

    const inviteToken = randomBytes(32).toString('base64url');
    await db.insert(invitations).values({
      teamId: userWithTeam.teamId,
      email,
      role,
      invitedBy: user.id,
      status: 'pending',
      tokenHash: hashInviteToken(inviteToken),
      expiresAt: new Date(Date.now() + INVITATION_LIFETIME_MS)
    });

    await logActivity(
      userWithTeam.teamId,
      user.id,
      ActivityType.INVITE_TEAM_MEMBER
    );

    // TODO: Email this link to the invited address. Until then the owner passes
    // it on; it is shown once and only its hash is stored.
    const inviteUrl = new URL(
      '/sign-up',
      process.env.BASE_URL || 'http://localhost:3000'
    );
    inviteUrl.searchParams.set('inviteToken', inviteToken);

    return {
      success: 'Invitation created. Send this link to the person you invited:',
      inviteLink: inviteUrl.toString()
    };
  }
);
