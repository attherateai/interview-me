import { NextResponse } from 'next/server';
import { db } from '@/lib/db/drizzle';
import { users, teams, teamMembers, activityLogs, invitations } from '@/lib/db/schema';

export async function GET() {
  try {
    // Get data from each table using Drizzle
    const [
      usersData,
      teamsData,
      teamMembersData,
      activityLogsData,
      invitationsData
    ] = await Promise.all([
      db.select().from(users),
      db.select().from(teams),
      db.select().from(teamMembers),
      db.select().from(activityLogs),
      db.select().from(invitations)
    ]);
    
    return NextResponse.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      database: 'connected',
      message: 'Database connection is working properly',
      data: {
        users: {
          count: usersData.length,
          data: usersData.map(user => ({
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt
            // Excluding passwordHash for security
          }))
        },
        teams: {
          count: teamsData.length,
          data: teamsData
        },
        teamMembers: {
          count: teamMembersData.length,
          data: teamMembersData
        },
        activityLogs: {
          count: activityLogsData.length,
          data: activityLogsData
        },
        invitations: {
          count: invitationsData.length,
          data: invitationsData
        }
      }
    }, { status: 200 });
    
  } catch (error) {
    console.error('Health check failed:', error);
    
    return NextResponse.json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      database: 'disconnected',
      error: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 503 });
  }
} 