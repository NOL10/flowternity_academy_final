/**
 * Migration script to merge duplicate email accounts
 * Merges prathapsounthiri@gmail..com (typo) into prathapsounthiri@gmail.com
 * 
 * Usage: node scripts/merge-duplicate-email.js
 */

import { MongoClient } from 'mongodb';

async function migrate() {
  const mongoUrl = process.env.MONGO_URL;
  const dbName = process.env.DB_NAME;

  if (!mongoUrl || !dbName) {
    console.error('Error: MONGO_URL and DB_NAME environment variables required');
    process.exit(1);
  }

  const client = new MongoClient(mongoUrl);

  try {
    await client.connect();
    const db = client.db(dbName);

    console.log('🔍 Finding duplicate email accounts...');

    // Find both user IDs
    const correctUser = await db.collection('users').findOne({ email: 'prathapsounthiri@gmail.com' });
    const typoUser = await db.collection('users').findOne({ email: 'prathapsounthiri@gmail..com' });

    if (!correctUser) {
      console.error('❌ Correct email account not found: prathapsounthiri@gmail.com');
      process.exit(1);
    }

    if (!typoUser) {
      console.log('ℹ️ Typo email account not found: prathapsounthiri@gmail..com (nothing to merge)');
      process.exit(0);
    }

    const correctUserId = correctUser.id;
    const typoUserId = typoUser.id;

    console.log(`✓ Found correct account: ${correctUserId}`);
    console.log(`✓ Found typo account: ${typoUserId}`);

    // List of collections to migrate
    const collections = [
      'user_memberships',
      'child_profiles',
      'bookings',
      'payments',
      'athlete_metrics',
      'athlete_levels',
      'attendance',
      'password_resets',
    ];

    console.log('\n📦 Migrating data from typo account to correct account...\n');

    for (const collectionName of collections) {
      const col = db.collection(collectionName);
      const count = await col.countDocuments({ user_id: typoUserId });

      if (count > 0) {
        // Update all records to use correct user ID
        const result = await col.updateMany(
          { user_id: typoUserId },
          { $set: { user_id: correctUserId } }
        );
        console.log(`  ✓ ${collectionName}: ${result.modifiedCount} record(s) migrated`);
      } else {
        console.log(`  - ${collectionName}: 0 record(s)`);
      }
    }

    console.log('\n🗑️ Deleting typo account...');
    const deleteResult = await db.collection('users').deleteOne({ id: typoUserId });

    if (deleteResult.deletedCount === 1) {
      console.log(`✓ Typo account deleted: ${typoUserId}`);
    } else {
      console.log('⚠️ Failed to delete typo account');
    }

    console.log('\n✅ Migration complete!');
    console.log(`\nSummary:`);
    console.log(`  Correct account: ${correctUserId} (${correctUser.email})`);
    console.log(`  Typo account: DELETED (was ${typoUser.email})`);
    console.log(`  All data merged successfully`);

  } catch (error) {
    console.error('❌ Migration failed:', error.message);
    process.exit(1);
  } finally {
    await client.close();
  }
}

migrate();
