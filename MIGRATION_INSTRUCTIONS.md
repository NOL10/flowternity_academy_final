# Migration: Merge Duplicate Email Accounts

## Situation
User R P SHAMRITH has two accounts:
- **Typo**: `prathapsounthiri@gmail..com` (has Basketball membership, 1 child profile, bookings)
- **Correct**: `prathapsounthiri@gmail.com` (empty, no data)

After password reset on the correct email, the user showed no active membership in the dashboard.

## Solution
1. Run migration script to merge both accounts
2. Verify the fix works
3. Email validation prevents future duplicates

---

## Step 1: Run Migration Script

### In Your Terminal
```bash
cd "/Users/noel/Desktop/P R O J E C T S/flowternity_academy-main final"
node scripts/merge-duplicate-accounts.js
```

### Expected Output
```
🔍 Finding duplicate accounts...
Found typo account: <user_id_1>
Found correct account: <user_id_2>

📋 Migrating data...
  ✓ user_memberships: updated 1 documents
  ✓ child_profiles: updated 1 documents
  ✓ bookings: updated 2 documents
  ✓ payments: updated 1 documents
  ✓ athlete_metrics: updated X documents
  ✓ athlete_levels: updated X documents
  ✓ attendance: updated X documents
  ✓ password_resets: updated X documents
  ✓ leadership_metrics: updated X documents
  ✓ trial_leads: updated X documents
  ✓ game_participants: updated X documents
  ✓ game_history: updated X documents
  ✓ player_social: updated X documents

🗑️ Deleting typo account...
✓ Deleted typo account: prathapsounthiri@gmail..com

✅ Migration complete!
User prathapsounthiri@gmail.com now has all membership and booking data.
```

---

## Step 2: Verify the Fix

### Test 1: User can log in with correct email
1. Go to `/auth`
2. Click "Login" tab
3. Enter:
   - Email: `prathapsounthiri@gmail.com`
   - Password: `<their_password>`
4. ✅ Should log in successfully

### Test 2: Dashboard shows active membership
1. After login, go to `/dashboard`
2. ✅ Should see "Basketball" membership
3. ✅ Expiry date should be displayed
4. ✅ "Book Now" button should be visible

### Test 3: User can book classes
1. Click "Book Now" button
2. Select a class
3. ✅ Should complete booking without "no active membership" error

### Test 4: History is preserved
1. In `/dashboard`, scroll down to past bookings
2. ✅ Should see bookings from before the merge
3. ✅ All payment history should be there

---

## Step 3: Email Validation is Now Active

### What it prevents:
- ❌ Registering with emails containing `..` (double dots)
- ❌ Registering with duplicate emails (case-insensitive)

### Examples:
```bash
# This will be rejected:
email: "prathapsounthiri@gmail..com"  # double dots

# This will be rejected if "test@example.com" exists:
email: "Test@Example.Com"  # case-insensitive duplicate

# This will be accepted:
email: "prathapsounthiri@gmail.com"  # valid, unique
```

---

## Troubleshooting

### Script fails: "Typo account not found"
- The typo account may have already been deleted
- This is fine — no migration needed

### Script fails: "Correct account not found"
- The correct account doesn't exist yet
- Create it manually or check email spelling

### Script fails: MongoDB connection error
- Check `.env` has correct `MONGO_URL` and `DB_NAME`
- Verify MongoDB is running
- Check connection string is valid

### After migration, user still can't log in
- Clear browser cookies
- Try incognito/private mode
- Verify email used is `prathapsounthiri@gmail.com` (exact)

### User can log in but still no membership shown
- Clear browser cache (Ctrl+Shift+Delete)
- Refresh page or restart app
- Check database directly:
  ```bash
  # In MongoDB:
  db.users.findOne({ email: "prathapsounthiri@gmail.com" })
  db.user_memberships.find({ user_id: "<user_id>" })
  ```

---

## Code Changes

### Email Validation Added to Registration
**File**: `app/api/[[...path]]/route.js` (lines 673-679)

Rejects:
- Double dots: `gmail..com`
- Duplicates: case-insensitive check

### Migration Script
**File**: `scripts/merge-duplicate-accounts.js`

Runs these migrations:
1. Find typo account: `prathapsounthiri@gmail..com`
2. Find correct account: `prathapsounthiri@gmail.com`
3. Update all records from typo_user_id → correct_user_id:
   - user_memberships
   - child_profiles
   - bookings
   - payments
   - athlete_metrics
   - athlete_levels
   - attendance
   - password_resets
   - leadership_metrics
   - trial_leads
   - game_participants
   - game_history
   - player_social
4. Delete typo account from users collection

---

## Build Status
✅ Build verified: `npm run build` passes  
✅ No breaking changes  
✅ All endpoints working  

---

## Questions?
See `scripts/test-email-validation.md` for detailed testing procedures.
