# Email Validation & Duplicate Account Merge Testing

## What was fixed

### 1. Email Validation on Registration
- **Rejects**: emails with consecutive dots (`..`) e.g., `prathapsounthiri@gmail..com`
- **Rejects**: duplicate emails (case-insensitive)
- **Files updated**: `app/api/[[...path]]/route.js` lines 668-680

### 2. Duplicate Account Merge
- **Purpose**: Merge user data from typo email account to correct email account
- **Script**: `scripts/merge-duplicate-accounts.js`
- **Collections migrated**: user_memberships, child_profiles, bookings, payments, athlete_metrics, athlete_levels, attendance, password_resets, leadership_metrics, etc.

---

## Testing Email Validation

### Test 1: Reject consecutive dots
```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "full_name": "Test User",
    "email": "test@example..com",
    "password": "password123"
  }'

# Expected response (400):
# {"error":"Invalid email: contains consecutive dots"}
```

### Test 2: Accept valid email
```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "full_name": "Test User",
    "email": "test@example.com",
    "password": "password123"
  }'

# Expected: 200 OK with user data
```

### Test 3: Reject duplicate (case-insensitive)
If `Test@Example.com` already exists in DB:
```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "full_name": "Another User",
    "email": "test@example.com",
    "password": "password123"
  }'

# Expected response (409):
# {"error":"Email already registered"}
```

---

## Running Account Merge Migration

### Prerequisites
- Node.js with dotenv
- MongoDB connection string in `.env` (MONGO_URL, DB_NAME)

### Run Migration
```bash
cd /Users/noel/Desktop/P\ R\ O\ J\ E\ C\ T\ S/flowternity_academy-main\ final
node scripts/merge-duplicate-accounts.js
```

### Output Example
```
🔍 Finding duplicate accounts...
Found typo account: <typo_user_id>
Found correct account: <correct_user_id>

📋 Migrating data...
  ✓ user_memberships: updated 1 documents
  ✓ child_profiles: updated 1 documents
  ✓ bookings: updated 2 documents
  ✓ payments: updated 1 documents
  ✓ athlete_metrics: updated 5 documents
  ...

🗑️ Deleting typo account...
✓ Deleted typo account: prathapsounthiri@gmail..com

✅ Migration complete!
User prathapsounthiri@gmail.com now has all membership and booking data.
```

---

## Verification After Merge

### 1. User can log in with correct email
```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "prathapsounthiri@gmail.com",
    "password": "<their_password>"
  }'

# Should return user with active memberships
```

### 2. User sees all memberships
In `/dashboard`, user should see:
- Basketball membership with correct expiry
- All past bookings from both merged accounts
- All payment history combined

### 3. User can book classes
Attempting to book a class should work without "no active membership" errors

---

## Code Changes Summary

### register endpoint (app/api/[[...path]]/route.js)
```javascript
// Before:
const existing = await db.collection('users').findOne({ email: email.toLowerCase() });

// After:
const normalizedEmail = email.toLowerCase().trim();
if (normalizedEmail.includes('..')) return err('Invalid email: contains consecutive dots', 400);
const existing = await db.collection('users').findOne({ email: normalizedEmail });
```

### Migration script (scripts/merge-duplicate-accounts.js)
- Finds typo and correct accounts
- Updates all user_id references in 13+ collections
- Deletes typo account
- Logs each step for verification

---

## Why This Matters

**Problem**: 
- User registered with typo email (`prathapsounthiri@gmail..com`), purchased Basketball membership
- User then tried to register with correct email (`prathapsounthiri@gmail.com`)
- Two accounts existed: typo with membership, correct without
- After password reset on correct email, dashboard showed no active membership

**Solution**:
- Merge data from typo account to correct account (all membership, booking, payment history preserved)
- Delete typo account
- Prevent future duplicates by validating at registration time
- Case-insensitive email checking ensures one account per unique email

**Result**:
- User can log in with correct email and see all memberships
- Can book classes without errors
- No ability to register duplicate/typo emails in future
