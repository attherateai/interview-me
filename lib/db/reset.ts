import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import * as schema from './schema';
import { config } from 'dotenv';

// Load environment variables
config();

async function resetDatabase() {
  console.log('🔄 Starting database reset...');
  
  if (!process.env.POSTGRES_URL) {
    console.error('❌ POSTGRES_URL environment variable is not set');
    console.log('Please run "pnpm db:setup" first to configure your database');
    process.exit(1);
  }

  const sql = postgres(process.env.POSTGRES_URL, { max: 1 });
  const db = drizzle(sql, { schema });

  try {
    console.log('📋 Dropping all tables...');
    
    // Drop all tables in the correct order (respecting foreign key constraints)
    await sql`DROP TABLE IF EXISTS activity_logs CASCADE`;
    await sql`DROP TABLE IF EXISTS invitations CASCADE`;
    await sql`DROP TABLE IF EXISTS team_members CASCADE`;
    await sql`DROP TABLE IF EXISTS teams CASCADE`;
    await sql`DROP TABLE IF EXISTS users CASCADE`;
    
    console.log('✅ All tables dropped successfully');
    
    console.log('🔄 Running migrations to recreate tables...');
    
    // Run migrations to recreate all tables
    await migrate(db, { migrationsFolder: './lib/db/migrations' });
    
    console.log('✅ Database schema recreated successfully');
    
    console.log('🌱 Seeding database with initial data...');
    
    // Import and run the seed function
    const { seed } = await import('./seed');
    await seed();
    
    console.log('✅ Database seeded successfully');
    
    console.log('🎉 Database reset completed!');
    console.log('📝 Default user credentials:');
    console.log('   Email: test@test.com');
    console.log('   Password: admin123');
    
  } catch (error) {
    console.error('❌ Error during database reset:', error);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

// Run the reset function
resetDatabase().catch(console.error); 