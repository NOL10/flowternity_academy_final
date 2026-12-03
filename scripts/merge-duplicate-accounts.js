/**
 * Migration: Merge duplicate email accounts
 * 
 * Case: User with typo email (prathapsounthiri@gmail..com) has membership
 *       User with correct email (prathapsounthiri@gmail.com) has no membership
 * 
 * Solution: Merge all data from typo account to correct account, then delete typo account
 * 
 * Run: node scripts/merge-duplicate-accounts.js
 */

import { MongoClient } from 'mongodb';
import dotenv from 'dotenv';

dotenv.config();

const TYPO_EMAIL = 'prathapsounthiri@gmail..com';
const CORRECT_EMAIL = 'prathapsounthiri@gmail.com';

async function migrate() {
  const client = new MongoClient(process.env.MONGO_URL);
  
  try {
    await client.connect();
    const db = client.db(process.env.DB_NAME);
    
    console.log('🔍 Finding duplicate accounts...');
    
    const typoUser = await db.collection('users').findOne({ email: TYPO_EMAIL });
    const correctUser = await db.collection('users').findOne({ email: CORRECT_EMAIL });
    
    if (!typoUser) {
      console.log('✓ Typo account not found — no migration needed');
      return;
    }
    
    if (!correctUser) {
      console.log('⚠ Correct account not found — aborting');
      return;
    }
    
    console.log(`Found typo account: ${typoUser.id}`);
    console.log(`Found correct account: ${correctUser.id}`);
    
    const typoId = typoUser.id;
    const correctId = correctUser.id;
    
    // Collections that reference user_id
    const collections = [
      'user_memberships',
      'child_profiles',
      'bookings',
      'payments',
      'athlete_metrics',
      'athlete_levels',
      'attendance',
      'password_resets',
      'leadership_metrics',
      'trial_leads',
      'game_participants',
      'game_history',
      'player_social',
    ];
    
    console.log('\n📋 Migrating data...');
    
    for (const collName of collections) {
      const result = await db.collection(collName).updateMany(
        { user_id: typoId },
        { $set: { user_id: correctId } }
      );
      
      if (result.modifiedCount > 0) {
        console.log(`  ✓ ${collName}: updated ${result.modifiedCount} documents`);
      }
    }
    
    // Handle parent_id references for child_profiles
    const childResult = await db.collection('child_profiles').updateMany(
      { parent_id: typoId },
      { $set: { parent_id: correctId } }
    );
    if (childResult.modifiedCount > 0) {
      console.log(`  ✓ child_profiles (parent_id): updated ${childResult.modifiedCount} documents`);
    }
    
    console.log('\n🗑️ Deleting typo account...');
    
    const deleteResult = await db.collection('users').deleteOne({ id: typoId });
    
    if (deleteResult.deletedCount === 1) {
      console.log(`✓ Deleted typo account: ${TYPO_EMAIL}`);
    }
    
    console.log('\n✅ Migration complete!');
    console.log(`User ${CORRECT_EMAIL} now has all membership and booking data.`);
    
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exit(1);
  } finally {
    await client.close();
  }
}

migrate();
