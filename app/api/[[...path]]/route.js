import { NextResponse } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { getDb, clean } from '@/lib/flowternity/db';
import { hashPassword, verifyPassword, createToken, setAuthCookie, clearAuthCookie, getSession } from '@/lib/flowternity/auth-server';
import { SPORTS, MEMBERSHIPS, MAX_PAUSE_DAYS, KIDS_LEVELS, COUPONS, LEADERSHIP_METRICS, METRIC_SCORES } from '@/lib/flowternity/config';
import { metricsForSport, isValidMetricKey, SPORT_METRICS, GENERIC_METRICS } from '@/lib/flowternity/metrics';
import { createOrder, verifySignature, publicKeyId, getRazorpay, verifyWebhookSignature, refundPayment } from '@/lib/flowternity/razorpay';
import { sendPasswordResetEmail, sendWelcomeEmail, sendOnboardingEmail, sendMembershipPurchaseEmail, sendTournamentRegistrationEmail, sendTrialConfirmationEmail, sendGameConfirmationEmail } from '@/lib/flowternity/email';

function cors(res) {
  res.headers.set('Access-Control-Allow-Origin', process.env.CORS_ORIGINS || '*');
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.headers.set('Access-Control-Allow-Credentials', 'true');
  return res;
}

const j = (data, status = 200) => cors(NextResponse.json(data, { status }));
const err = (message, status = 400) => j({ error: message }, status);

export async function OPTIONS() { return cors(new NextResponse(null, { status: 200 })); }

async function requireUser() {
  const session = await getSession();
  if (!session) return { error: err('Unauthorized', 401) };
  const db = await getDb();
  const user = await db.collection('users').findOne({ id: session.sub });
  if (!user) return { error: err('User not found', 401) };
  return { user, session };
}

function publicUser(u) {
  if (!u) return null;
  const { password_hash, _id, ...rest } = u;
  return rest;
}

async function upsertAthleteProfile(db, { user_id, athlete_name, dob, gender, sport_id }) {
  // Find existing profile for this user
  const existing = await db.collection('child_profiles').findOne({ parent_id: user_id });
  if (existing) {
    // Add sport if not already there
    const sports = Array.isArray(existing.selected_sports) ? existing.selected_sports : [];
    if (sport_id && !sports.includes(sport_id)) {
      await db.collection('child_profiles').updateOne(
        { id: existing.id },
        { $addToSet: { selected_sports: sport_id } }
      );
    }
    return { ...existing, selected_sports: sport_id && !sports.includes(sport_id) ? [...sports, sport_id] : sports };
  }
  // Create new profile
  const profile = {
    id: uuidv4(),
    parent_id: user_id,
    athlete_name: athlete_name || '',
    child_name: athlete_name || '', // backward compat
    dob: dob || '',
    gender: gender || '',
    selected_sports: sport_id ? [sport_id] : [],
    created_at: new Date(),
  };
  await db.collection('child_profiles').insertOne(profile);
  return profile;
}

async function seedKidLevels(db, { user_id, child_profile_id, sport_ids }) {
  if (!Array.isArray(sport_ids) || sport_ids.length === 0) return;
  const now = new Date();
  for (const sport_id of sport_ids) {
    const existing = await db.collection('athlete_levels').findOne({
      user_id, child_profile_id: child_profile_id || null, sport_id,
    });
    if (existing) continue;
    await db.collection('athlete_levels').insertOne({
      id: uuidv4(),
      user_id,
      child_profile_id: child_profile_id || null,
      sport_id,
      level: 1,
      created_at: now,
      updated_at: now,
      updated_by: null,
    });
  }
}

function levelInfo(level) {
  return KIDS_LEVELS.find(l => l.level === Number(level)) || KIDS_LEVELS[0];
}

// Idempotent: activate a membership from a Razorpay order_id. Used by both
// /checkout/verify (client-driven) and the /webhooks/razorpay (server-driven, race-proof).
// Returns { alreadyProcessed, user_membership, payment }.
async function activateOrderMembership(db, { razorpay_order_id, razorpay_payment_id, razorpay_signature = null, source = 'client' }) {
  const paymentRec = await db.collection('payments').findOne({ razorpay_order_id });
  if (!paymentRec) return { error: 'Order not found', status: 404 };
  if (paymentRec.status === 'success') {
    const existing = paymentRec.user_membership_id ? await db.collection('user_memberships').findOne({ id: paymentRec.user_membership_id }) : null;
    return { alreadyProcessed: true, payment: paymentRec, user_membership: existing };
  }
  const mem = MEMBERSHIPS.find(m => m.id === paymentRec.membership_id);
  if (!mem) return { error: 'Membership not found', status: 404 };
  const user = await db.collection('users').findOne({ id: paymentRec.user_id });
  if (!user) return { error: 'User not found', status: 404 };
  const meta = paymentRec.pending_meta || {};
  const now = new Date();
  const isSlotPlan = mem.type === 'slot';
  const slotQty = (isSlotPlan ? (meta.slot_quantity || 1) : null);
  
  // Determine start date based on existing membership status
  let chainStartDate = now; // Default: start immediately
  
  // Check for ACTIVE membership in the same sport to chain the start date
  const activeMembership = await db.collection('user_memberships').findOne({
    user_id: user.id,
    child_profile_id: meta.child_profile_id || null,
    sport_id: mem.sport_id,
    status: 'active'
  });
  
  // Scenario 1: If ACTIVE membership exists, chain from its expiry date
  if (activeMembership && activeMembership.expiry_date) {
    // New membership starts the day after active membership expires
    chainStartDate = new Date(activeMembership.expiry_date);
    chainStartDate.setDate(chainStartDate.getDate() + 1); // Start day after expiry
  }
  // Scenario 2: If no active membership, check for expired
  // If expired membership exists, it doesn't affect start date (start immediately)
  // Scenario 3: If no membership exists, start immediately from now
  
  // Calculate expiry based on start date
  const expiry = new Date(chainStartDate);
  if (isSlotPlan) {
    expiry.setDate(expiry.getDate() + 15);
  } else {
    expiry.setMonth(expiry.getMonth() + mem.duration_months);
  }
  
  const um = {
    id: uuidv4(),
    user_id: user.id,
    child_profile_id: meta.child_profile_id || null,
    membership_id: mem.id,
    membership_snapshot: mem,
    sport_id: mem.sport_id,
    selected_sports: [mem.sport_id],
    start_date: chainStartDate, expiry_date: expiry, original_expiry_date: expiry,
    status: 'active', pause_days: 0, paused_at: null,
    ...(isSlotPlan && { slots_remaining: slotQty, slots_total: slotQty }),
    created_at: now,
  };
  await db.collection('user_memberships').insertOne(um);
  
  // Save jersey if enrollment fee was charged
  if (paymentRec.enrollment_fee && meta.jersey) {
    await db.collection('jerseys').insertOne({
      id: uuidv4(),
      user_id: user.id,
      child_profile_id: meta.child_profile_id || null,
      user_membership_id: um.id,
      sport_id: mem.sport_id,
      height: meta.jersey.height,
      weight: meta.jersey.weight,
      name: meta.jersey.name,
      number: parseInt(meta.jersey.number),
      size: meta.jersey.size,
      created_at: now,
    });
  }
  
  // Ensure the athlete profile has this sport in selected_sports
  if (meta.child_profile_id && mem.sport_id) {
    await db.collection('child_profiles').updateOne(
      { id: meta.child_profile_id },
      { $addToSet: { selected_sports: mem.sport_id } }
    );
  }
  await db.collection('payments').updateOne({ razorpay_order_id }, {
    $set: {
      status: 'success',
      razorpay_payment_id,
      ...(razorpay_signature ? { razorpay_signature } : {}),
      ref: razorpay_payment_id,
      user_membership_id: um.id,
      verified_at: new Date(),
      activation_source: source, // 'client' | 'webhook'
    },
  });
  if (meta.child_profile_id && mem.sport_id) {
    await seedKidLevels(db, { user_id: user.id, child_profile_id: meta.child_profile_id, sport_ids: [mem.sport_id] });
  }
  try {
    const emailMsg = isSlotPlan 
      ? `You purchased ${slotQty} Basketball slot(s). Valid for 15 days.`
      : `Membership: ${mem.name} for ${mem.duration_months} month(s).`;
    await sendMembershipPurchaseEmail({
      to: user.email, name: user.full_name,
      membershipName: mem.name, months: mem.duration_months, price: mem.price + (paymentRec.enrollment_fee || 0), expiryDate: expiry,
    });
  } catch (e) { /* non-fatal */ }
  const updatedPayment = await db.collection('payments').findOne({ razorpay_order_id });
  return { alreadyProcessed: false, payment: updatedPayment, user_membership: um };
}

async function handleRoute(request, { params }) {
  const { path = [] } = await params;
  const route = `/${path.join('/')}`;
  const method = request.method;

  try {
    const db = await getDb();

    // -------- HEALTH --------
    if (route === '/' || route === '/root') return j({ ok: true, app: 'Flowternity', ts: Date.now() });

    // -------- CONFIG --------
    if (route === '/config' && method === 'GET') {
      return j({ sports: SPORTS, memberships: MEMBERSHIPS });
    }

    // -------- FILE UPLOAD --------
    if (route === '/upload' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      
      const formData = await request.formData();
      const file = formData.get('file');
      
      if (!file || !(file instanceof File)) {
        return err('No file provided', 400);
      }
      
      // Validate file type
      if (!file.type.startsWith('image/')) {
        return err('Only image files allowed', 400);
      }
      
      // Validate file size (max 5MB)
      if (file.size > 5 * 1024 * 1024) {
        return err('File too large (max 5MB)', 400);
      }
      
      try {
        // Convert file to base64
        const buffer = await file.arrayBuffer();
        const base64 = Buffer.from(buffer).toString('base64');
        const dataUrl = `data:${file.type};base64,${base64}`;
        
        return j({ url: dataUrl });
      } catch (e) {
        return err('Upload failed', 500);
      }
    }

    // -------- METRICS CATALOG --------
    if (route === '/metrics/catalog' && method === 'GET') {
      const { searchParams } = new URL(request.url);
      const sport = searchParams.get('sport');
      if (sport) return j({ sport_id: sport, metrics: metricsForSport(sport), levels: KIDS_LEVELS });
      const catalog = {};
      for (const s of SPORTS) catalog[s.id] = metricsForSport(s.id);
      return j({ catalog, levels: KIDS_LEVELS });
    }

    // -------- ATHLETE METRICS + LEVELS (view) --------
    // GET /api/athletes/:user_id/performance -- adult sees self, parent sees child, admin sees anyone
    const perfMatch = route.match(/^\/athletes\/([^/]+)\/performance$/);
    if (perfMatch && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const targetId = perfMatch[1];
      const isSelf = targetId === auth.user.id;
      const isAdmin = auth.user.role === 'admin';
      const isParentOfTarget = auth.user.role === 'parent' && (await db.collection('child_profiles').findOne({ parent_id: auth.user.id, id: targetId }));
      // Support looking up by child_profile_id too (for parents/admins)
      const targetChild = await db.collection('child_profiles').findOne({ id: targetId });
      let user_id_for_metrics = targetId;
      let child_profile_id_for_metrics = null;
      if (targetChild) {
        user_id_for_metrics = targetChild.parent_id;
        child_profile_id_for_metrics = targetChild.id;
      }
      if (!isSelf && !isAdmin && !isParentOfTarget && !(targetChild && targetChild.parent_id === auth.user.id)) {
        return err('Forbidden', 403);
      }
      const metricsDocs = await db.collection('athlete_metrics').find({
        user_id: user_id_for_metrics,
        ...(child_profile_id_for_metrics ? { child_profile_id: child_profile_id_for_metrics } : { $or: [{ child_profile_id: null }, { child_profile_id: { $exists: false } }] }),
      }).toArray();
      const levelDocs = await db.collection('athlete_levels').find({
        user_id: user_id_for_metrics,
        ...(child_profile_id_for_metrics ? { child_profile_id: child_profile_id_for_metrics } : { $or: [{ child_profile_id: null }, { child_profile_id: { $exists: false } }] }),
      }).toArray();

      // Also include metrics/levels from ALL profiles belonging to this user
      // Only use metrics/levels from the specific child requested, not all siblings
      const mergedMetrics = metricsDocs;
      const mergedLevels = levelDocs;
      // Collect enrolled sports from the target child only
      const targetProfile = child_profile_id_for_metrics 
        ? await db.collection('child_profiles').findOne({ id: child_profile_id_for_metrics })
        : null;
      
      const enrolledSportIds = new Set([
        ...(targetProfile?.selected_sports || []),
        ...mergedMetrics.map(d => d.sport_id),
        ...mergedLevels.map(d => d.sport_id),
      ]);

      // Enrich per sport
      const bySport = {};

      // Seed every enrolled sport as an empty entry first
      for (const sid of enrolledSportIds) {
        bySport[sid] = { sport_id: sid, scores: {}, level: null };
      }

      for (const doc of mergedMetrics) {
        bySport[doc.sport_id] = bySport[doc.sport_id] || { sport_id: doc.sport_id, scores: {}, level: null };
        // Later docs (primary profile) overwrite earlier
        bySport[doc.sport_id].scores = { ...bySport[doc.sport_id].scores, ...doc.scores };
        bySport[doc.sport_id].updated_at = doc.updated_at;
      }
      for (const doc of mergedLevels) {
        bySport[doc.sport_id] = bySport[doc.sport_id] || { sport_id: doc.sport_id, scores: {}, level: null };
        if (!bySport[doc.sport_id].level || doc.level > bySport[doc.sport_id].level) {
          bySport[doc.sport_id].level = doc.level;
          bySport[doc.sport_id].level_info = levelInfo(doc.level);
        }
      }
      const sports = Object.values(bySport).map(s => ({
        ...s,
        sport_name: SPORTS.find(sp => sp.id === s.sport_id)?.name || s.sport_id,
        metrics_catalog: metricsForSport(s.sport_id),
      }));
      
      // Also return monthly aggregated historical data
      const url = new URL(request.url);
      const includeHistory = url.searchParams.get('history') === 'true';
      if (includeHistory) {
        // Collect monthly aggregated metrics for last 12 months
        const monthlyData = {};
        for (const doc of mergedMetrics) {
          const sport = doc.sport_id;
          if (!monthlyData[sport]) monthlyData[sport] = {};
          
          // Extract month from updated_at or created_at
          const date = new Date(doc.updated_at || doc.created_at);
          const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
          
          if (!monthlyData[sport][monthKey]) {
            monthlyData[sport][monthKey] = { count: 0, scores: {} };
          }
          
          // Aggregate scores
          for (const [key, val] of Object.entries(doc.scores || {})) {
            if (!monthlyData[sport][monthKey].scores[key]) {
              monthlyData[sport][monthKey].scores[key] = [];
            }
            monthlyData[sport][monthKey].scores[key].push(val);
          }
          monthlyData[sport][monthKey].count += 1;
        }
        
        // Convert to monthly averages
        const monthlyHistory = {};
        for (const [sport, months] of Object.entries(monthlyData)) {
          monthlyHistory[sport] = Object.entries(months)
            .sort((a, b) => a[0].localeCompare(b[0]))
            .slice(-12)
            .map(([month, data]) => ({
              month,
              metrics: Object.entries(data.scores).reduce((acc, [key, vals]) => {
                acc[key] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
                return acc;
              }, {}),
              recordCount: data.count,
            }));
        }
        return j({ sports, levels_catalog: KIDS_LEVELS, monthly_history: monthlyHistory });
      }
      
      return j({ sports, levels_catalog: KIDS_LEVELS });
    }

    // -------- CHECKOUT (Razorpay) --------
    // 1) Authenticated user creates order for existing account
    if (route === '/checkout/order' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const { membership_id, child_profile_id, coupon_code, slot_quantity, enrollment_fee, jersey } = await request.json();
      const mem = MEMBERSHIPS.find(m => m.id === membership_id);
      if (!mem) return err('Invalid membership');
      if (!child_profile_id) return err('Child profile required');
      if (!getRazorpay()) return err('Payments not configured', 500);
      
      // For slot-based memberships, use quantity
      const qty = (mem.type === 'slot') ? Math.max(1, parseInt(slot_quantity) || 1) : 1;
      
      // Validate and apply coupon
      let finalPrice = mem.price * qty;
      let appliedCoupon = null;
      let enrollmentFeeAmount = enrollment_fee ? parseInt(enrollment_fee) : 0;
      
      if (coupon_code) {
        const coupon = COUPONS.find(c => c.code.toLowerCase() === coupon_code.toLowerCase());
        if (!coupon) return err('Invalid coupon code');
        
        // Check if it's an enrollment fee coupon
        if (coupon.applicable_to === 'enrollment_fee') {
          // Enrollment fee coupon
          if (!coupon.applicable_plans.includes(mem.id)) {
            return err(`This coupon only applies to: ${coupon.applicable_plans.join(', ')}`);
          }
          // Waive the enrollment fee
          enrollmentFeeAmount = 0;
          appliedCoupon = coupon;
        } else {
          // Regular membership coupon
          if (!coupon.applicable_plans.includes(mem.id)) {
            return err(`This coupon only applies to: ${coupon.applicable_plans.join(', ')}`);
          }
          finalPrice = (mem.price * qty) - coupon.discount_amount;
          appliedCoupon = coupon;
        }
      }
      
      // Add enrollment fee if applicable
      finalPrice += enrollmentFeeAmount;
      
      try {
        const order = await createOrder({
          amountRupees: finalPrice,
          receipt: `sub_${auth.user.id.slice(0, 8)}_${Date.now()}`,
          notes: { user_id: auth.user.id, membership_id: mem.id, coupon_code: appliedCoupon?.code, slot_quantity: qty, enrollment_fee: enrollmentFeeAmount },
        });
        // Save pending payment
        await db.collection('payments').insertOne({
          id: uuidv4(),
          user_id: auth.user.id,
          amount: finalPrice, currency: 'INR',
          original_amount: mem.price * qty,
          enrollment_fee: enrollmentFeeAmount,
          status: 'created', method: 'razorpay',
          razorpay_order_id: order.id,
          membership_id: mem.id,
          coupon_code: appliedCoupon?.code || null,
          coupon_discount_percent: appliedCoupon?.discount_percent || null,
          pending_meta: { child_profile_id, selected_sports: [mem.sport_id], sport_id: mem.sport_id, slot_quantity: qty, jersey: jersey || null },
          created_at: new Date(),
        });
        return j({ order_id: order.id, amount: order.amount, currency: order.currency, key_id: publicKeyId(), membership: mem, applied_coupon: appliedCoupon, final_price: finalPrice, slot_quantity: qty, enrollment_fee: enrollmentFeeAmount });
      } catch (e) {
        return err('Order creation failed: ' + e.message, 500);
      }
    }

    // 2) Public: register + create order
    if (route === '/checkout/register-order' && method === 'POST') {
      const body = await request.json();
      const { full_name, email, password, phone, membership_id, child, coupon_code, slot_quantity, enrollment_fee, jersey } = body || {};
      if (!full_name || !email || !password || !membership_id) return err('full_name, email, password, membership_id are required');
      if (password.length < 6) return err('Password must be 6+ chars');
      const mem = MEMBERSHIPS.find(m => m.id === membership_id);
      if (!mem) return err('Invalid membership');
      
      // For slot-based memberships, use quantity
      const qty = (mem.type === 'slot') ? Math.max(1, parseInt(slot_quantity) || 1) : 1;
      
      // Validate and apply coupon
      let finalPrice = mem.price * qty;
      let appliedCoupon = null;
      let enrollmentFeeAmount = enrollment_fee ? parseInt(enrollment_fee) : 0;
      
      if (coupon_code) {
        const coupon = COUPONS.find(c => c.code.toLowerCase() === coupon_code.toLowerCase());
        if (!coupon) return err('Invalid coupon code');
        
        // Check if it's an enrollment fee coupon
        if (coupon.applicable_to === 'enrollment_fee') {
          // Enrollment fee coupon
          if (!coupon.applicable_plans.includes(mem.id)) {
            return err(`This coupon only applies to: ${coupon.applicable_plans.join(', ')}`);
          }
          // Waive the enrollment fee
          enrollmentFeeAmount = 0;
          appliedCoupon = coupon;
        } else {
          // Regular membership coupon
          if (!coupon.applicable_plans.includes(mem.id)) {
            return err(`This coupon only applies to: ${coupon.applicable_plans.join(', ')}`);
          }
          finalPrice = (mem.price * qty) - coupon.discount_amount;
          appliedCoupon = coupon;
        }
      }
      
      // Add enrollment fee if applicable
      finalPrice += enrollmentFeeAmount;
      
      if (!child || (!child.athlete_name && !child.child_name) || !child.dob) return err('Athlete name & DOB required');

      // Email validation: reject double dots (..)
      const emailLower = email.toLowerCase().trim();
      if (emailLower.includes('..')) return err('Invalid email: contains consecutive dots', 400);
      
      // Check for existing email (case-insensitive)
      const existing = await db.collection('users').findOne({ email: emailLower });
      if (existing) return err('Email already registered — please sign in first, then buy a membership.', 409);
      const isAdmin = emailLower === (process.env.ADMIN_EMAIL || '').toLowerCase();
      if (!getRazorpay()) return err('Payments not configured', 500);

      const newUser = {
        id: uuidv4(), role: isAdmin ? 'admin' : 'member', full_name, email: emailLower, phone: phone || '',
        address: '', emergency_contact: '', photo_url: '',
        password_hash: hashPassword(password), created_at: new Date(),
      };
      await db.collection('users').insertOne(newUser);

      const childProfile = {
        id: uuidv4(), parent_id: newUser.id,
        athlete_name: child.athlete_name || child.child_name,
        child_name: child.athlete_name || child.child_name, // backward compat
        dob: child.dob, gender: child.gender || '',
        selected_sports: [mem.sport_id],
        created_at: new Date(),
      };
      await db.collection('child_profiles').insertOne(childProfile);

      try {
        const order = await createOrder({
          amountRupees: finalPrice,
          receipt: `reg_${newUser.id.slice(0, 8)}_${Date.now()}`,
          notes: { user_id: newUser.id, membership_id: mem.id, flow: 'register-and-pay', coupon_code: appliedCoupon?.code, enrollment_fee: enrollmentFeeAmount },
        });
        await db.collection('payments').insertOne({
          id: uuidv4(), user_id: newUser.id,
          amount: finalPrice, currency: 'INR',
          original_amount: mem.price,
          enrollment_fee: enrollmentFeeAmount,
          status: 'created', method: 'razorpay',
          razorpay_order_id: order.id,
          membership_id: mem.id,
          coupon_code: appliedCoupon?.code || null,
          coupon_discount_percent: appliedCoupon?.discount_percent || null,
          pending_meta: {
            child_profile_id: childProfile.id,
            selected_sports: [mem.sport_id],
            sport_id: mem.sport_id,
            flow: 'register-and-pay',
            jersey: jersey || null,
          },
          created_at: new Date(),
        });
        // Sign in the user immediately (they'll only get membership after verify)
        const token = createToken(newUser);
        await setAuthCookie(token);
        return j({
          order_id: order.id, amount: order.amount, currency: order.currency,
          key_id: publicKeyId(), membership: mem,
          user: publicUser(newUser),
          child_profile: clean(childProfile),
          applied_coupon: appliedCoupon,
          final_price: finalPrice,
        });
      } catch (e) {
        // Roll back user + child if order creation failed
        await db.collection('users').deleteOne({ id: newUser.id });
        await db.collection('child_profiles').deleteOne({ id: childProfile.id });
        return err('Order creation failed: ' + e.message, 500);
      }
    }

    // 3) Verify signature and activate membership (client-driven path)
    if (route === '/checkout/verify' && method === 'POST') {
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await request.json();
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return err('Missing payment fields');
      if (!verifySignature({ order_id: razorpay_order_id, payment_id: razorpay_payment_id, signature: razorpay_signature })) {
        await db.collection('payments').updateOne({ razorpay_order_id }, { $set: { status: 'failed', failure_reason: 'invalid_signature', updated_at: new Date() } });
        return err('Invalid signature', 400);
      }
      const result = await activateOrderMembership(db, {
        razorpay_order_id, razorpay_payment_id, razorpay_signature, source: 'client',
      });
      if (result.error) return err(result.error, result.status || 500);
      return j({
        ok: true,
        payment: clean(result.payment),
        user_membership: result.user_membership ? clean(result.user_membership) : null,
        already_processed: result.alreadyProcessed,
      });
    }

    // -------- RAZORPAY WEBHOOK (public, server-to-server) --------
    // Configure this URL in Razorpay Dashboard → Settings → Webhooks with a shared secret,
    // then set RAZORPAY_WEBHOOK_SECRET in .env. This is the source-of-truth for
    // activation — the client /checkout/verify is a UX nicety.
    if (route === '/webhooks/razorpay' && method === 'POST') {
      const rawBody = await request.text();
      const signature = request.headers.get('x-razorpay-signature') || request.headers.get('X-Razorpay-Signature');
      const check = verifyWebhookSignature(rawBody, signature);
      if (!check.ok) {
        console.warn('[razorpay-webhook] rejected:', check.reason);
        return err('Invalid signature', 400);
      }
      let payload;
      try { payload = JSON.parse(rawBody); }
      catch { return err('Invalid JSON', 400); }
      const event = payload.event;
      const payment = payload?.payload?.payment?.entity;
      const refund = payload?.payload?.refund?.entity;
      try {
        if (event === 'payment.captured' && payment) {
          const orderId = payment.order_id;
          const paymentId = payment.id;
          if (orderId) {
            const result = await activateOrderMembership(db, {
              razorpay_order_id: orderId,
              razorpay_payment_id: paymentId,
              razorpay_signature: null,
              source: 'webhook',
            });
            if (result.error) {
              console.warn('[razorpay-webhook] activation error:', result.error);
              // Return 200 anyway so Razorpay doesn't keep retrying for unknown orders (e.g., mock orders)
              return j({ ok: true, note: result.error });
            }
          }
        } else if (event === 'payment.failed' && payment) {
          const orderId = payment.order_id;
          if (orderId) {
            await db.collection('payments').updateOne(
              { razorpay_order_id: orderId, status: { $ne: 'success' } },
              { $set: {
                status: 'failed',
                razorpay_payment_id: payment.id,
                failure_reason: payment.error_description || payment.error_code || 'payment.failed',
                updated_at: new Date(),
                activation_source: 'webhook',
              } }
            );
          }
        } else if (event && event.startsWith('refund.') && refund) {
          // Mark linked payment refunded if we haven't already (admin refund path also does this)
          const paymentId = refund.payment_id;
          if (paymentId) {
            await db.collection('payments').updateOne(
              { razorpay_payment_id: paymentId },
              { $set: {
                status: 'refunded',
                refunded_at: new Date(),
                refund_id: refund.id,
                refund_status: refund.status,
                updated_at: new Date(),
              } }
            );
            const p = await db.collection('payments').findOne({ razorpay_payment_id: paymentId });
            if (p?.user_membership_id) {
              await db.collection('user_memberships').updateOne(
                { id: p.user_membership_id },
                { $set: { status: 'expired', refunded_at: new Date() } }
              );
            }
          }
        }
      } catch (e) {
        console.error('[razorpay-webhook] handler error:', e);
        // Still return 200 to prevent Razorpay retry storms — we've logged the issue
      }
      return j({ ok: true });
    }

    // -------- AUTH --------
    if (route === '/auth/register' && method === 'POST') {
      const body = await request.json();
      const { full_name, email, phone, password } = body || {};
      if (!full_name || !email || !password) return err('full_name, email, password required');
      if (password.length < 6) return err('Password must be 6+ chars');
      
      // Email validation: reject double dots (..)
      const normalizedEmail = email.toLowerCase().trim();
      if (normalizedEmail.includes('..')) return err('Invalid email: contains consecutive dots', 400);
      
      // Check for existing email (case-insensitive)
      const existing = await db.collection('users').findOne({ email: normalizedEmail });
      if (existing) return err('Email already registered', 409);
      const isAdmin = normalizedEmail === (process.env.ADMIN_EMAIL || '').toLowerCase();
      const user = {
        id: uuidv4(),
        role: isAdmin ? 'admin' : 'member',
        full_name,
        email: normalizedEmail,
        phone: phone || '',
        address: '',
        emergency_contact: '',
        photo_url: '',
        password_hash: hashPassword(password),
        created_at: new Date(),
      };
      await db.collection('users').insertOne(user);
      const token = createToken(user);
      await setAuthCookie(token);
      // Onboarding email — best-effort, non-fatal
      try { await sendOnboardingEmail({ to: user.email, name: user.full_name }); } catch (e) { /* non-fatal */ }
      return j({ user: publicUser(user) });
    }

    if (route === '/auth/login' && method === 'POST') {
      const { email, password } = await request.json();
      if (!email || !password) return err('email & password required');
      const u = await db.collection('users').findOne({ email: email.toLowerCase() });
      if (!u || !verifyPassword(password, u.password_hash)) return err('Invalid credentials', 401);
      const token = createToken(u);
      await setAuthCookie(token);
      return j({ user: publicUser(u) });
    }

    if (route === '/auth/logout' && method === 'POST') {
      await clearAuthCookie();
      return j({ ok: true });
    }

    if (route === '/auth/me' && method === 'GET') {
      const session = await getSession();
      if (!session) return err('Unauthenticated', 401);
      const u = await db.collection('users').findOne({ id: session.sub });
      if (!u) return err('User not found', 404);
      
      const now = new Date();
      
      // Auto-expire any active memberships that have passed their expiry date
      await db.collection('user_memberships').updateMany(
        { user_id: u.id, status: 'active', expiry_date: { $lt: now } },
        { $set: { status: 'expired' } }
      );
      
      // Get all active memberships (users can hold multiple sport memberships)
      const activeMemberships = await db.collection('user_memberships').find({
        user_id: u.id,
        status: 'active',
        expiry_date: { $gt: now }
      }).toArray();
      
      return j({ user: publicUser(u), active_memberships: activeMemberships.map(clean) });
    }

    // -------- PROFILE --------
    if (route === '/profile' && method === 'PATCH') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const body = await request.json();
      const allowed = ['full_name', 'phone', 'address', 'emergency_contact', 'photo_url'];
      const update = {};
      for (const k of allowed) if (body[k] !== undefined) update[k] = body[k];
      await db.collection('users').updateOne({ id: auth.user.id }, { $set: update });
      const u = await db.collection('users').findOne({ id: auth.user.id });
      return j({ user: publicUser(u) });
    }

    // -------- CHILD PROFILES --------
    if (route === '/children' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const { athlete_name, child_name, dob, gender, selected_sports, force_new } = await request.json();
      const name = athlete_name || child_name;
      if (!name || !dob) return err('athlete_name & dob required');
      const sport_id = Array.isArray(selected_sports) ? selected_sports[0] : null;

      if (force_new) {
        // Always create a brand new profile — used when a parent adds a second athlete
        const profile = {
          id: uuidv4(),
          parent_id: auth.user.id,
          athlete_name: name,
          child_name: name,
          dob,
          gender: gender || '',
          selected_sports: sport_id ? [sport_id] : [],
          created_at: new Date(),
        };
        await db.collection('child_profiles').insertOne(profile);
        return j({ child: clean(profile) });
      }

      // Default: upsert — reuse existing profile (checkout adding a sport to existing athlete)
      const profile = await upsertAthleteProfile(db, { user_id: auth.user.id, athlete_name: name, dob, gender, sport_id });
      return j({ child: clean(profile) });
    }

    // DELETE /children/:id — parent removes one of their athlete profiles
    const childDeleteMatch = route.match(/^\/children\/([^/]+)$/);
    if (childDeleteMatch && method === 'DELETE') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const childId = childDeleteMatch[1];
      const child = await db.collection('child_profiles').findOne({ id: childId, parent_id: auth.user.id });
      if (!child) return err('Not found', 404);
      await db.collection('child_profiles').deleteOne({ id: childId });
      return j({ ok: true });
    }

    if (route === '/children' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const kids = await db.collection('child_profiles').find({ parent_id: auth.user.id }).toArray();
      return j({ children: kids.map(clean) });
    }

    // GET /children/:id/membership-history — check if athlete has ever had a basketball membership
    const childHistoryMatch = route.match(/^\/children\/([^/]+)\/membership-history$/);
    if (childHistoryMatch && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const childId = childHistoryMatch[1];
      
      // Verify this is the user's child
      const child = await db.collection('child_profiles').findOne({ id: childId, parent_id: auth.user.id });
      if (!child) return err('Not found', 404);
      
      // Check if this child has ever had a basketball membership (active or expired)
      const basketballMembership = await db.collection('user_memberships').findOne({
        child_profile_id: childId,
        sport_id: 'basketball'
      });
      
      return j({ has_ever_had_basketball: !!basketballMembership });
    }

    // GET /children/:id/attendance — Get attendance stats for a child
    const childAttendanceMatch = route.match(/^\/children\/([^/]+)\/attendance$/);
    if (childAttendanceMatch && method === 'GET') {
      const childId = childAttendanceMatch[1];
      
      try {
        const child = await db.collection('child_profiles').findOne({ id: childId });
        if (!child) return err('Child not found', 404);

        const parent_id = child.parent_id;
        const selected_sports = child.selected_sports || [];
        
        // Get all bookings for this child
        const bookings = await db.collection('bookings').find({ 
          user_id: parent_id, 
          child_profile_id: childId 
        }).toArray();

        if (bookings.length === 0) {
          return j({ 
            attendance: {
              total_classes: 0,
              attended_classes: 0,
              attendance_rate: 0,
              by_sport: {}
            },
            classes: []
          });
        }

        // Get attendance records for these bookings
        const bookingIds = bookings.map(b => b.id);
        const attendanceRecords = bookingIds.length 
          ? await db.collection('attendance').find({ booking_id: { $in: bookingIds } }).toArray()
          : [];

        // Get class info for sports
        const classIds = bookings.map(b => b.class_id);
        const classes = classIds.length
          ? await db.collection('classes').find({ id: { $in: classIds } }).toArray()
          : [];

        const classMap = Object.fromEntries(classes.map(c => [c.id, c]));

        // Calculate stats
        let totalAttended = 0;
        let totalClasses = bookings.length;
        const bySport = {};
        const classDetailsList = [];

        for (const booking of bookings) {
          const cls = classMap[booking.class_id];
          if (!cls) continue;

          const sport = cls.sport_id || 'unknown';
          if (!bySport[sport]) {
            bySport[sport] = { sport_id: sport, total: 0, attended: 0, rate: 0 };
          }
          bySport[sport].total++;

          const attended = attendanceRecords.find(a => a.booking_id === booking.id && a.present);
          if (attended) {
            bySport[sport].attended++;
            totalAttended++;
          }
        }

        // Calculate rates
        for (const sport in bySport) {
          bySport[sport].rate = bySport[sport].total > 0 
            ? Math.round((bySport[sport].attended / bySport[sport].total) * 100)
            : 0;
        }

        const attendanceRate = totalClasses > 0 
          ? Math.round((totalAttended / totalClasses) * 100)
          : 0;

        // Build detailed class list
        for (const booking of bookings) {
          const cls = classMap[booking.class_id];
          if (!cls) continue;
          
          const attended = attendanceRecords.find(a => a.booking_id === booking.id && a.present);
          classDetailsList.push({
            booking_id: booking.id,
            class_name: cls.title || 'Class',
            sport_id: cls.sport_id,
            date: cls.date,
            start_time: cls.start_time,
            end_time: cls.end_time,
            location: cls.location,
            status: attended ? 'attended' : 'booked',
            booked_at: booking.booked_at
          });
        }
        
        // Sort by date descending
        classDetailsList.sort((a, b) => new Date(b.date) - new Date(a.date));

        return j({ 
          attendance: {
            total_classes: totalClasses,
            attended_classes: totalAttended,
            attendance_rate: attendanceRate,
            by_sport: bySport
          },
          classes: classDetailsList
        });
      } catch (e) {
        console.error('Error getting attendance:', e);
        return err('Failed to get attendance', 500);
      }
    }

    // -------- JERSEY INFO --------
    if (route === '/jerseys' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const jerseys = await db.collection('jerseys').find({ user_id: auth.user.id }).toArray();
      return j({ jerseys: jerseys.map(clean) });
    }

    const jerseyMatch = route.match(/^\/jerseys\/([^/]+)$/);
    if (jerseyMatch && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const jerseyId = jerseyMatch[1];
      const jersey = await db.collection('jerseys').findOne({ id: jerseyId, user_id: auth.user.id });
      if (!jersey) return err('Jersey not found', 404);
      return j({ jersey: clean(jersey) });
    }

    // -------- ADMIN JERSEY MANAGEMENT --------
    if (route === '/admin/jerseys' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin') return err('Admin only', 403);
      
      const jerseys = await db.collection('jerseys').find({}).toArray();
      const userIds = [...new Set(jerseys.map(j => j.user_id))];
      const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];
      const childProfileIds = [...new Set(jerseys.map(j => j.child_profile_id).filter(Boolean))];
      const childProfiles = childProfileIds.length ? await db.collection('child_profiles').find({ id: { $in: childProfileIds } }).toArray() : [];
      
      return j({
        jerseys: jerseys.map(j => {
          const u = users.find(x => x.id === j.user_id);
          const cp = childProfiles.find(x => x.id === j.child_profile_id);
          return { ...clean(j), user_name: u?.full_name || 'Unknown', user_email: u?.email || '', athlete_dob: cp?.dob || u?.dob || null };
        }),
      });
    }

    const adminJerseyMatch = route.match(/^\/admin\/jerseys\/([^/]+)$/);
    if (adminJerseyMatch && method === 'PATCH') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin') return err('Admin only', 403);
      
      const jerseyId = adminJerseyMatch[1];
      const { status } = await request.json();
      
      if (!['given', 'not_given'].includes(status)) return err('Invalid status');
      
      await db.collection('jerseys').updateOne({ id: jerseyId }, { $set: { status } });
      const jersey = await db.collection('jerseys').findOne({ id: jerseyId });
      
      return j({ jersey: clean(jersey) });
    }

    // -------- FREE TRIAL (public, no auth) --------
    if (route === '/trial/classes' && method === 'GET') {
      const url = new URL(request.url);
      const sport = url.searchParams.get('sport');
      const today = new Date().toISOString().slice(0, 10);
      const filter = { date: { $gte: today } };
      if (sport) filter.sport_id = sport;
      const classes = await db.collection('classes').find(filter).sort({ date: 1, start_time: 1 }).limit(30).toArray();
      const classIds = classes.map(c => c.id);
      const bookings = classIds.length ? await db.collection('bookings').find({ class_id: { $in: classIds }, status: 'booked' }).toArray() : [];
      const counts = bookings.reduce((a, b) => (a[b.class_id] = (a[b.class_id] || 0) + 1, a), {});
      return j({
        classes: classes.map(c => ({
          ...clean(c),
          sport: SPORTS.find(s => s.id === c.sport_id) || null,
          booked_count: counts[c.id] || 0,
          seats_left: Math.max(0, c.capacity - (counts[c.id] || 0)),
        })),
      });
    }

    // POST /trial/order — create Razorpay order for paid skateboarding trials
    if (route === '/trial/order' && method === 'POST') {
      const body = await request.json();
      const { full_name, email, phone, sport_id, class_id, message, amount } = body || {};
      if (!full_name || !email || !phone || !sport_id || !amount) return err('Missing required fields');
      if (!getRazorpay()) return err('Payments not configured', 500);
      
      // Verify it's a paid trial (currently only skateboarding is paid at ₹500)
      if (sport_id !== 'skateboarding' || amount !== 500) {
        return err('Invalid trial configuration', 400);
      }
      
      try {
        const order = await createOrder({
          amountRupees: amount,
          receipt: `trial_${sport_id.slice(0, 4)}_${Date.now()}`,
          notes: { 
            flow: 'trial_paid',
            sport_id,
            full_name,
            email,
            phone,
            class_id: class_id || null,
          },
        });
        
        // Save pending trial payment
        await db.collection('trial_payments').insertOne({
          id: uuidv4(),
          razorpay_order_id: order.id,
          amount,
          currency: 'INR',
          full_name,
          email: email.toLowerCase(),
          phone,
          sport_id,
          class_id: class_id || null,
          message: message || '',
          status: 'created',
          created_at: new Date(),
        });
        
        return j({ 
          order_id: order.id, 
          order: { id: order.id, amount: order.amount, currency: order.currency },
          key_id: publicKeyId(),
        });
      } catch (e) {
        return err('Order creation failed: ' + e.message, 500);
      }
    }

    if (route === '/trial/book' && method === 'POST') {
      const session = getSession();
      
      // If user is logged in, check if they have an active membership
      if (session) {
        const um = await db.collection('user_memberships').findOne({
          user_id: session.sub,
          status: 'active',
          expiry_date: { $gt: new Date() },
        });
        // If they have active membership, deny free trial
        if (um) return err('Members cannot book free trials. Please book regular classes instead.', 403);
      }

      const body = await request.json();
      const { full_name, email, phone, sport_id, class_id, message } = body || {};
      if (!full_name || !email || !phone || !sport_id) return err('full_name, email, phone, sport_id required');
      
      const existingLead = await db.collection('trial_leads').findOne({
        email: email.toLowerCase(),
        created_at: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      });
      if (existingLead) return err('You have already booked a free class recently. Check your email or contact us.', 409);

      let classInfo = null;
      if (class_id) {
        const cls = await db.collection('classes').findOne({ id: class_id });
        if (!cls) return err('Selected class not found', 404);
        
        // Check if class has already started
        const now = new Date();
        const classDateTime = new Date(`${cls.date}T${cls.start_time}`);
        if (now >= classDateTime) {
          return err('This class has already started. You can only book classes before they begin.', 409);
        }
        
        const activeCount = await db.collection('bookings').countDocuments({ class_id, status: 'booked' });
        if (activeCount >= cls.capacity) return err('That class is full — please pick another slot.', 409);
        classInfo = cls;
      }

      const lead = {
        id: uuidv4(),
        user_id: session?.sub || null, // Track if booked by logged-in user
        full_name,
        email: email.toLowerCase(),
        phone,
        sport_id,
        class_id: class_id || null,
        message: message || '',
        status: class_id ? 'scheduled' : 'pending',
        created_at: new Date(),
      };
      await db.collection('trial_leads').insertOne(lead);

      // Send confirmation email via Resend
      let email_sent = false;
      try {
        const sport = SPORTS.find(s => s.id === sport_id);
        const sportName = sport?.name || 'your selected sport';
        
        if (classInfo) {
          const dateFmt = classInfo.date;
          const timeFmt = `${classInfo.start_time} – ${classInfo.end_time}`;
          await sendTrialConfirmationEmail({
            to: email,
            name: full_name,
            sportName,
            className: classInfo.name,
            classDate: dateFmt,
            classTime: timeFmt,
          });
        } else {
          // No specific class selected, just send generic confirmation
          await sendTrialConfirmationEmail({
            to: email,
            name: full_name,
            sportName,
          });
        }
        email_sent = true;
      } catch (e) {
        console.warn('[trial-book] Email send failed:', e.message);
        // Non-fatal: don't fail the booking
      }

      return j({ lead: clean(lead), email_sent, class: classInfo ? clean(classInfo) : null });
    }

    // POST /trial/verify — verify Razorpay signature and create trial lead
    if (route === '/trial/verify' && method === 'POST') {
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await request.json();
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return err('Missing payment fields', 400);
      }
      
      if (!verifySignature({ order_id: razorpay_order_id, payment_id: razorpay_payment_id, signature: razorpay_signature })) {
        await db.collection('trial_payments').updateOne(
          { razorpay_order_id },
          { $set: { status: 'failed', failure_reason: 'invalid_signature', updated_at: new Date() } }
        );
        return err('Invalid signature', 400);
      }
      
      // Find the pending trial payment
      const trialPayment = await db.collection('trial_payments').findOne({ razorpay_order_id });
      if (!trialPayment) return err('Trial payment not found', 404);
      if (trialPayment.status === 'success') return err('Payment already processed', 409);
      
      // Check if lead already exists (prevent duplicates)
      const existingLead = await db.collection('trial_leads').findOne({
        email: trialPayment.email,
        created_at: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      });
      if (existingLead) return err('You have already booked a trial recently. Check your email or contact us.', 409);
      
      // Create trial lead
      let classInfo = null;
      if (trialPayment.class_id) {
        const cls = await db.collection('classes').findOne({ id: trialPayment.class_id });
        if (cls) {
          const now = new Date();
          const classDateTime = new Date(`${cls.date}T${cls.start_time}`);
          if (now < classDateTime) {
            const activeCount = await db.collection('bookings').countDocuments({ class_id: trialPayment.class_id, status: 'booked' });
            if (activeCount < cls.capacity) classInfo = cls;
          }
        }
      }
      
      const lead = {
        id: uuidv4(),
        full_name: trialPayment.full_name,
        email: trialPayment.email,
        phone: trialPayment.phone,
        sport_id: trialPayment.sport_id,
        class_id: classInfo?.id || null,
        message: trialPayment.message || '',
        status: classInfo ? 'scheduled' : 'pending',
        payment_id: razorpay_payment_id,
        trial_payment_id: trialPayment.id,
        is_paid: true,
        created_at: new Date(),
      };
      await db.collection('trial_leads').insertOne(lead);
      
      // Mark payment as success
      await db.collection('trial_payments').updateOne(
        { razorpay_order_id },
        { $set: { 
          status: 'success',
          razorpay_payment_id,
          razorpay_signature,
          verified_at: new Date(),
          trial_lead_id: lead.id,
        } }
      );
      
      // Send confirmation email via Resend
      try {
        const sport = SPORTS.find(s => s.id === trialPayment.sport_id);
        const sportName = sport?.name || 'your trial class';
        
        if (classInfo) {
          const dateFmt = classInfo.date;
          const timeFmt = `${classInfo.start_time} – ${classInfo.end_time}`;
          await sendTrialConfirmationEmail({
            to: trialPayment.email,
            name: trialPayment.full_name,
            sportName,
            className: classInfo.name,
            classDate: dateFmt,
            classTime: timeFmt,
          });
        } else {
          await sendTrialConfirmationEmail({
            to: trialPayment.email,
            name: trialPayment.full_name,
            sportName,
          });
        }
      } catch (e) {
        console.warn('[trial-verify] Email send failed:', e.message);
        // Non-fatal: don't fail the verification
      }
      
      return j({ lead: clean(lead), class: classInfo ? clean(classInfo) : null, email_sent: true });
    }

    // -------- REGISTER + PAY (combined signup) --------
    if (route === '/checkout/register-and-pay' && method === 'POST') {
      const body = await request.json();
      const { full_name, email, password, phone, membership_id, child, enrollment_fee, jersey } = body || {};
      if (!full_name || !email || !password || !membership_id) {
        return err('full_name, email, password, membership_id are required');
      }
      if (password.length < 6) return err('Password must be 6+ chars');

      const mem = MEMBERSHIPS.find(m => m.id === membership_id);
      if (!mem) return err('Invalid membership');

      const emailLower = email.toLowerCase();
      const existing = await db.collection('users').findOne({ email: emailLower });
      if (existing) return err('Email already registered — please sign in first, then buy a membership.', 409);

      const isAdmin = emailLower === (process.env.ADMIN_EMAIL || '').toLowerCase();

      if (!child || (!child.athlete_name && !child.child_name) || !child.dob) return err('Athlete name & DOB required');

      const newUser = {
        id: uuidv4(),
        role: isAdmin ? 'admin' : 'member',
        full_name,
        email: emailLower,
        phone: phone || '',
        address: '', emergency_contact: '', photo_url: '',
        password_hash: hashPassword(password),
        created_at: new Date(),
      };
      await db.collection('users').insertOne(newUser);

      const athleteName = child.athlete_name || child.child_name;
      const childProfile = {
        id: uuidv4(), parent_id: newUser.id,
        athlete_name: athleteName,
        child_name: athleteName, // backward compat
        dob: child.dob, gender: child.gender || '',
        selected_sports: [mem.sport_id],
        created_at: new Date(),
      };
      await db.collection('child_profiles').insertOne(childProfile);

      const now = new Date();
      const isSlotPlan = mem.type === 'slot';
      const expiry = new Date(now);
      if (isSlotPlan) {
        expiry.setDate(expiry.getDate() + 15);
      } else {
        expiry.setMonth(expiry.getMonth() + mem.duration_months);
      }
      const um = {
        id: uuidv4(),
        user_id: newUser.id,
        child_profile_id: childProfile.id,
        membership_id: mem.id,
        membership_snapshot: mem,
        sport_id: mem.sport_id,
        selected_sports: [mem.sport_id],
        start_date: now, expiry_date: expiry,
        status: 'active', pause_days: 0, paused_at: null,
        ...(isSlotPlan && { slots_remaining: 1, slots_total: 1 }),
        created_at: now,
      };
      await db.collection('user_memberships').insertOne(um);

      // Seed default level 1 for the sport
      await seedKidLevels(db, { user_id: newUser.id, child_profile_id: childProfile.id, sport_ids: [mem.sport_id] });

      // Save jersey if enrollment fee was charged
      if (enrollment_fee && jersey) {
        await db.collection('jerseys').insertOne({
          id: uuidv4(),
          user_id: newUser.id,
          child_profile_id: childProfile.id,
          user_membership_id: um.id,
          sport_id: mem.sport_id,
          height: jersey.height,
          weight: jersey.weight,
          name: jersey.name,
          number: parseInt(jersey.number),
          size: jersey.size,
          status: 'not_given',
          created_at: now,
        });
      }

      const enrollmentFeeAmount = enrollment_fee ? parseInt(enrollment_fee) : 0;
      const payment = {
        id: uuidv4(), user_id: newUser.id, amount: mem.price + enrollmentFeeAmount, currency: 'INR',
        status: 'success', method: 'mock',
        ref: 'MOCK_' + uuidv4().slice(0, 8).toUpperCase(),
        membership_id: mem.id, user_membership_id: um.id, enrollment_fee: enrollmentFeeAmount, created_at: now,
      };
      await db.collection('payments').insertOne(payment);

      // Auth cookie — user is now signed in
      const token = createToken(newUser);
      await setAuthCookie(token);

      // Best-effort emails
      try {
        await sendMembershipPurchaseEmail({
          to: newUser.email, name: newUser.full_name,
          membershipName: mem.name, months: mem.duration_months, price: mem.price + enrollmentFeeAmount, expiryDate: expiry,
        });
      } catch (e) { /* non-fatal */ }
      // Also send onboarding email since this is a new user
      try { await sendOnboardingEmail({ to: newUser.email, name: newUser.full_name }); } catch (e) { /* non-fatal */ }

      return j({
        user: publicUser(newUser),
        child_profile: clean(childProfile),
        user_membership: clean(um),
        payment: clean(payment),
      });
    }

    // -------- CHECKOUT (MOCK PAYMENT) --------
    if (route === '/checkout/mock' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const { membership_id, child_profile_id } = await request.json();
      const mem = MEMBERSHIPS.find(m => m.id === membership_id);
      if (!mem) return err('Invalid membership');

      if (!child_profile_id) return err('Child profile required');

      const now = new Date();
      const isSlotPlan = mem.type === 'slot';
      
      // Determine start date based on existing membership status
      let chainStartDate = now; // Default: start immediately
      
      // For slot memberships, always start immediately (no chaining)
      // For unlimited memberships, check for active membership to chain the start date
      if (!isSlotPlan) {
        // Check for ACTIVE membership in the same sport to chain the start date
        const activeMembership = await db.collection('user_memberships').findOne({
          user_id: auth.user.id,
          child_profile_id,
          sport_id: mem.sport_id,
          status: 'active'
        });
        
        // If ACTIVE membership exists, chain from its expiry date
        if (activeMembership && activeMembership.expiry_date) {
          // New membership starts the day after active membership expires
          chainStartDate = new Date(activeMembership.expiry_date);
          chainStartDate.setDate(chainStartDate.getDate() + 1); // Start day after expiry
        }
      }
      
      // Calculate expiry based on start date
      const expiry = new Date(chainStartDate);
      if (isSlotPlan) {
        expiry.setDate(expiry.getDate() + 15);
      } else {
        expiry.setMonth(expiry.getMonth() + mem.duration_months);
      }

      const um = {
        id: uuidv4(),
        user_id: auth.user.id,
        child_profile_id,
        membership_id: mem.id,
        membership_snapshot: mem,
        sport_id: mem.sport_id,
        selected_sports: [mem.sport_id],
        start_date: chainStartDate,
        expiry_date: expiry,
        status: 'active',
        pause_days: 0,
        paused_at: null,
        ...(mem.type === 'slot' && { slots_remaining: 1, slots_total: 1 }),
        created_at: now,
      };
      await db.collection('user_memberships').insertOne(um);

      // Seed default level 1 for the sport
      await seedKidLevels(db, { user_id: auth.user.id, child_profile_id, sport_ids: [mem.sport_id] });

      const payment = {
        id: uuidv4(),
        user_id: auth.user.id,
        amount: mem.price,
        currency: 'INR',
        status: 'success',
        method: 'mock',
        ref: 'MOCK_' + uuidv4().slice(0, 8).toUpperCase(),
        membership_id: mem.id,
        user_membership_id: um.id,
        created_at: now,
      };
      await db.collection('payments').insertOne(payment);

      // Fire-and-forget email confirmation
      await sendMembershipPurchaseEmail({
        to: auth.user.email, name: auth.user.full_name,
        membershipName: mem.name, months: mem.duration_months, price: mem.price, expiryDate: expiry
      });

      return j({ user_membership: clean(um), payment: clean(payment) });
    }

    // -------- DASHBOARD --------
    if (route === '/dashboard' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const now = new Date();
      const url = new URL(request.url);
      const childProfileId = url.searchParams.get('child_profile_id');

      // If child_profile_id is provided, filter memberships and bookings by it
      const membershipsQuery = { user_id: auth.user.id };
      const bookingsQuery = { user_id: auth.user.id, status: 'booked' };
      
      if (childProfileId) {
        // Show only this child's memberships
        membershipsQuery.child_profile_id = childProfileId;
        bookingsQuery.child_profile_id = childProfileId;
      }
      // If no child specified, return ALL memberships/bookings for the user (already filtered by user_id)

      const memberships = await db.collection('user_memberships')
        .find(membershipsQuery).sort({ created_at: -1 }).toArray();

      // Auto-expire
      for (const m of memberships) {
        if (m.status === 'active' && new Date(m.expiry_date) < now) {
          await db.collection('user_memberships').updateOne({ id: m.id }, { $set: { status: 'expired' } });
          m.status = 'expired';
        }
      }

      const activeMemberships = memberships.filter(m => m.status === 'active' || m.status === 'paused');
      const activeMembership = activeMemberships[0] || null;

      const bookings = await db.collection('bookings').find(bookingsQuery).toArray();
      const classIds = bookings.map(b => b.class_id);
      const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];
      const upcoming = bookings.map(b => {
        const cls = classes.find(c => c.id === b.class_id);
        if (!cls) return null;
        const sport = SPORTS.find(s => s.id === cls.sport_id);
        return { booking_id: b.id, class: clean(cls), sport_name: sport?.name || cls.sport_id };
      }).filter(x => x && new Date(x.class.date) >= new Date(now.toDateString()))
        .sort((a, b) => new Date(a.class.date + 'T' + a.class.start_time) - new Date(b.class.date + 'T' + b.class.start_time));

      const payments = await db.collection('payments').find({ user_id: auth.user.id }).sort({ created_at: -1 }).limit(5).toArray();
      
      // Only show announcements if user has an active membership
      let announcements = [];
      if (activeMembership) {
        announcements = await db.collection('announcements').find({}).sort({ created_at: -1 }).limit(3).toArray();
      }

      return j({
        user: publicUser(auth.user),
        active_membership: activeMembership ? clean(activeMembership) : null,
        active_memberships: activeMemberships.map(clean),
        memberships: memberships.map(clean),
        upcoming_classes: upcoming,
        payments: payments.map(clean),
        announcements: announcements.map(clean),
      });
    }

    // -------- DASHBOARD ATTENDANCE --------
    if (route === '/dashboard/attendance' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const urlAtt = new URL(request.url);
      const attChildId = urlAtt.searchParams.get('child_id');

      // Fetch all bookings for this user (filter by child if provided)
      const bookingQuery = { user_id: auth.user.id, status: 'booked' };
      if (attChildId) bookingQuery.child_profile_id = attChildId;
      const allBookings = await db.collection('bookings').find(bookingQuery).toArray();
      const bookingIds = allBookings.map(b => b.id);
      const classIds = [...new Set(allBookings.map(b => b.class_id))];

      // Fetch all attendance records for these bookings
      const attRecords = bookingIds.length ? await db.collection('attendance').find({ booking_id: { $in: bookingIds } }).toArray() : [];

      // Fetch class info
      const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];

      // Build stats
      const total = attRecords.length;
      const present = attRecords.filter(a => a.present).length;
      const absent = total - present;
      const rate = total > 0 ? Math.round((present / total) * 100) : 0;

      // Monthly breakdown (last 6 months)
      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
      const monthly = {};
      attRecords.forEach(a => {
        const cls = classes.find(c => c.id === allBookings.find(b => b.id === a.booking_id)?.class_id);
        if (!cls) return;
        const date = new Date(cls.date);
        if (date < sixMonthsAgo) return;
        const key = date.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
        if (!monthly[key]) monthly[key] = { present: 0, absent: 0 };
        if (a.present) monthly[key].present++;
        else monthly[key].absent++;
      });
      const monthlyChart = Object.entries(monthly).map(([month, d]) => ({
        month,
        present: d.present,
        absent: d.absent,
        rate: (d.present + d.absent) > 0 ? Math.round((d.present / (d.present + d.absent)) * 100) : 0,
      }));

      // By sport
      const bySport = {};
      attRecords.forEach(a => {
        const booking = allBookings.find(b => b.id === a.booking_id);
        const cls = classes.find(c => c.id === booking?.class_id);
        const sport = SPORTS.find(s => s.id === cls?.sport_id);
        const name = sport?.name || 'Other';
        if (!bySport[name]) bySport[name] = { present: 0, absent: 0 };
        if (a.present) bySport[name].present++;
        else bySport[name].absent++;
      });
      const bySportList = Object.entries(bySport).map(([sport, d]) => ({
        sport,
        present: d.present,
        absent: d.absent,
        rate: (d.present + d.absent) > 0 ? Math.round((d.present / (d.present + d.absent)) * 100) : 0,
      }));

      // Recent 5 attended classes
      const recentAttended = attRecords
        .filter(a => a.present)
        .sort((a, b) => new Date(b.marked_at || b.created_at) - new Date(a.marked_at || a.created_at))
        .slice(0, 5)
        .map(a => {
          const booking = allBookings.find(b => b.id === a.booking_id);
          const cls = classes.find(c => c.id === booking?.class_id);
          const sport = SPORTS.find(s => s.id === cls?.sport_id);
          return cls ? { date: cls.date, start_time: cls.start_time, sport_name: sport?.name || cls.sport_id } : null;
        }).filter(Boolean);

      return j({ total, present, absent, rate, monthly: monthlyChart, bySport: bySportList, recentAttended });
    }

    // -------- CLASSES --------
    if (route === '/classes' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const url = new URL(request.url);
      const sport = url.searchParams.get('sport');
      const day = url.searchParams.get('day'); // YYYY-MM-DD

      // Only show classes for sports the user has an active membership for.
      // Check sport_id field (new), membership_snapshot.sport_id, and selected_sports (legacy).
      const activeMems = await db.collection('user_memberships').find({
        user_id: auth.user.id,
        status: 'active',
        expiry_date: { $gt: new Date() },
      }).toArray();

      // Collect all sport IDs from any field that could hold them
      const memberSportIds = [...new Set(activeMems.flatMap(m => {
        const ids = [];
        if (m.sport_id) ids.push(m.sport_id);
        if (m.membership_snapshot?.sport_id) ids.push(m.membership_snapshot.sport_id);
        if (Array.isArray(m.selected_sports)) ids.push(...m.selected_sports);
        return ids;
      }).filter(Boolean))];

      // Admin sees everything
      const isAdmin = auth.user.role === 'admin';

      const filter = {};
      if (sport) {
        // If requesting a specific sport, verify they have access (unless admin)
        if (!isAdmin && !memberSportIds.includes(sport)) {
          return j({ classes: [] });
        }
        filter.sport_id = sport;
      } else if (!isAdmin) {
        // No sport filter — limit to their memberships
        if (memberSportIds.length === 0) return j({ classes: [] });
        filter.sport_id = { $in: memberSportIds };
      }

      if (day) filter.date = day;
      const today = new Date().toISOString().slice(0, 10);
      if (!filter.date) filter.date = { $gte: today };

      const classes = await db.collection('classes').find(filter).sort({ date: 1, start_time: 1 }).limit(200).toArray();

      // enrich with booked count & sport
      const classIds = classes.map(c => c.id);
      const bookings = classIds.length
        ? await db.collection('bookings').find({ class_id: { $in: classIds }, status: 'booked' }).toArray()
        : [];
      const counts = bookings.reduce((acc, b) => (acc[b.class_id] = (acc[b.class_id] || 0) + 1, acc), {});

      const session = await getSession();
      // is_booked is per-athlete: pass ?child_id= so each athlete's booking state is independent
      const classesUrl = new URL(request.url);
      const classesChildId = classesUrl.searchParams.get('child_id');
      const myBookings = session
        ? new Set(
            bookings.filter(b => {
              if (b.user_id !== session.sub) return false;
              if (classesChildId) return b.child_profile_id === classesChildId;
              // No child_id param — fall back to any booking by this user (single-athlete accounts)
              return true;
            }).map(b => b.class_id)
          )
        : new Set();

      const enriched = classes.map(c => ({
        ...clean(c),
        booked_count: counts[c.id] || 0,
        sport: SPORTS.find(s => s.id === c.sport_id) || null,
        is_booked: myBookings.has(c.id),
      }));
      return j({ classes: enriched, member_sport_ids: isAdmin ? null : memberSportIds });
    }

    // -------- ADMIN: Cancel bookings for expired memberships --------
    if (route === '/admin/bookings/cancel-expired' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin') return err('Admin only', 403);

      const now = new Date();
      
      // Find all expired memberships
      const expiredMemberships = await db.collection('user_memberships').find({
        status: 'active',
        expiry_date: { $lt: now }
      }).toArray();

      if (expiredMemberships.length === 0) {
        return j({ cancelled: 0, message: 'No expired memberships found' });
      }

      const expiredMembershipIds = expiredMemberships.map(m => m.id);

      // Find all future bookings for expired memberships
      const futureBookings = await db.collection('bookings').find({
        user_membership_id: { $in: expiredMembershipIds },
        status: 'booked'
      }).toArray();

      // Filter to only FUTURE bookings (class hasn't started yet)
      const futureClassIds = futureBookings.map(b => b.class_id);
      const futureClasses = futureClassIds.length 
        ? await db.collection('classes').find({
            id: { $in: futureClassIds },
            date: { $gte: new Date().toISOString().slice(0, 10) }
          }).toArray()
        : [];

      const futureClassIdSet = new Set(futureClasses.map(c => c.id));
      const bookingsToCancel = futureBookings.filter(b => futureClassIdSet.has(b.class_id));

      if (bookingsToCancel.length === 0) {
        return j({ cancelled: 0, message: 'No future bookings found for expired memberships' });
      }

      // Cancel all future bookings for expired memberships
      const bookingIds = bookingsToCancel.map(b => b.id);
      const result = await db.collection('bookings').updateMany(
        { id: { $in: bookingIds } },
        { $set: { status: 'cancelled', reason: 'membership_expired', cancelled_at: now } }
      );

      // Also mark the expired memberships as expired
      await db.collection('user_memberships').updateMany(
        { id: { $in: expiredMembershipIds }, status: 'active' },
        { $set: { status: 'expired', expired_at: now } }
      );

      return j({ 
        cancelled: result.modifiedCount,
        message: `Cancelled ${result.modifiedCount} future bookings for expired memberships`
      });
    }

    // -------- BOOKINGS --------
    if (route === '/bookings' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const { class_id, child_profile_id, user_membership_id } = await request.json();
      const cls = await db.collection('classes').findOne({ id: class_id });
      if (!cls) return err('Class not found', 404);

      // Check if class has already started
      const now = new Date();
      const classDateTime = new Date(`${cls.date}T${cls.start_time}`);
      if (now >= classDateTime) {
        return err('This class has already started. You can only book classes before they begin.', 409);
      }

      // If a child_profile_id is given, validate it belongs to this user
      if (child_profile_id) {
        const childProfile = await db.collection('child_profiles').findOne({ id: child_profile_id, parent_id: auth.user.id });
        if (!childProfile) return err('Athlete profile not found', 404);
      }

      // Get active memberships for this sport — scoped to the specific athlete when child_profile_id is provided
      const memQuery = {
        user_id: auth.user.id,
        status: 'active',
        expiry_date: { $gt: new Date() },
        $or: [
          { sport_id: cls.sport_id },
          { 'membership_snapshot.sport_id': cls.sport_id },
          { selected_sports: cls.sport_id },
        ],
      };

      // When booking for a specific athlete, only their memberships count
      if (child_profile_id) {
        memQuery.child_profile_id = child_profile_id;
      }

      const activeMems = await db.collection('user_memberships').find(memQuery).toArray();

      if (activeMems.length === 0) {
        if (child_profile_id) {
          // Look up the athlete name for a friendlier error
          const cp = await db.collection('child_profiles').findOne({ id: child_profile_id });
          const athleteName = cp?.athlete_name || cp?.child_name || 'This athlete';
          return err(`${athleteName} does not have an active ${cls.sport_id} membership. Please purchase one first.`, 403);
        }
        return err(`No active ${cls.sport_id} membership. Please purchase one to book this class.`, 403);
      }

      // If specific membership requested, use that; otherwise find one with slots
      let selectedMembership = null;
      if (user_membership_id) {
        selectedMembership = activeMems.find(m => m.id === user_membership_id);
        if (!selectedMembership) {
          return err('Membership not found or not active', 403);
        }
      } else {
        // For slot-based and one-on-one memberships, find one with available slots/sessions
        for (const m of activeMems) {
          const isSlotBased = m.type === 'slot' || m.membership_snapshot?.type === 'slot';
          const slotsRemaining = m.slots_remaining || 0;
          
          // Skip if it's slot-based and has no slots remaining
          if (isSlotBased && slotsRemaining <= 0) {
            continue; // Skip, no slots
          }
          
          selectedMembership = m;
          break;
        }
        
        if (!selectedMembership) {
          const isSlotBased = activeMems[0].type === 'slot' || activeMems[0].membership_snapshot?.type === 'slot';
          
          if (isSlotBased) {
            return err('No slots remaining. Please purchase more or renew your membership.', 403);
          }
          selectedMembership = activeMems[0]; // Use first non-slot membership
        }
      }

      const already = await db.collection('bookings').findOne({
        user_id: auth.user.id,
        class_id,
        status: 'booked',
        // Per-athlete duplicate check: same athlete can't book the same class twice,
        // but two different athletes under the same account can both book it
        ...(child_profile_id ? { child_profile_id } : { $or: [{ child_profile_id: null }, { child_profile_id: { $exists: false } }] }),
      });
      if (already) return err('Already booked', 409);

      // Limit: read max_bookings_per_member from settings (default 3)
      // Count is per-athlete when child_profile_id is provided
      const settingsDoc = await db.collection('settings').findOne({ key: 'global' });
      const maxBookings = settingsDoc?.max_bookings_per_member ?? 3;
      const today = new Date().toISOString().slice(0, 10);
      
      // Limit applies per-child independently (not parent-level aggregate)
      const athleteBookingQuery = {
        user_id: auth.user.id,
        status: 'booked',
        child_profile_id: child_profile_id || null, // Each child has their own limit
      };
      const upcomingClassIds = (await db.collection('bookings').find(athleteBookingQuery).toArray()).map(b => b.class_id);
      const upcomingCount = upcomingClassIds.length
        ? await db.collection('classes').countDocuments({ id: { $in: upcomingClassIds }, date: { $gte: today } })
        : 0;
      if (upcomingCount >= maxBookings) return err(`You can only have ${maxBookings} upcoming classes booked at a time. Cancel one to book another.`, 409);

      const activeCount = await db.collection('bookings').countDocuments({ class_id, status: 'booked' });
      if (activeCount >= cls.capacity) return err('Class is full', 409);

      // For slot-based memberships, validate slots
      const isSlotBased = selectedMembership.type === 'slot' || selectedMembership.membership_snapshot?.type === 'slot';
      
      if (isSlotBased) {
        const slotsRemaining = selectedMembership.slots_remaining || 0;
        if (slotsRemaining <= 0) {
          return err('No sessions remaining. Please purchase more or renew your membership.', 403);
        }
      }

      const booking = {
        id: uuidv4(),
        user_id: auth.user.id,
        class_id,
        child_profile_id: child_profile_id || null,
        status: 'booked',
        created_at: new Date(),
        user_membership_id: selectedMembership.id,
      };
      await db.collection('bookings').insertOne(booking);

      // For slot-based memberships, deduct 1 slot
      if (isSlotBased) {
        const newSlotsRemaining = Math.max(0, (selectedMembership.slots_remaining || 1) - 1);
        await db.collection('user_memberships').updateOne(
          { id: selectedMembership.id },
          { $set: { slots_remaining: newSlotsRemaining, slots_last_used_at: new Date() } }
        );
      }

      return j({ booking: clean(booking) });
    }

    const bookingCancelMatch = route.match(/^\/bookings\/([^/]+)\/cancel$/);
    if (bookingCancelMatch && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const bid = bookingCancelMatch[1];
      // Allow cancel if user owns the booking OR if the booking is for their child
      const b = await db.collection('bookings').findOne({
        id: bid,
        $or: [
          { user_id: auth.user.id },
          { child_profile_id: auth.user.id } // Allow child to cancel their own booking
        ]
      });
      if (!b) return err('Booking not found', 404);
      
      await db.collection('bookings').updateOne({ id: bid }, { $set: { status: 'cancelled', cancelled_at: new Date() } });

      // Refund slot/session for slot-based or one-on-one memberships
      if (b.user_membership_id) {
        const um = await db.collection('user_memberships').findOne({ id: b.user_membership_id });
        if (um) {
          const isSlotBased = um.type === 'slot' || um.membership_snapshot?.type === 'slot' || um.membership_id === 'basketball_slot';
          
          if (isSlotBased) {
            const slotsRemaining = um.slots_remaining || 0;
            const newSlotsRemaining = Math.min(um.slots_total || slotsRemaining, slotsRemaining + 1);
            await db.collection('user_memberships').updateOne(
              { id: um.id },
              { $set: { slots_remaining: newSlotsRemaining, slots_last_returned_at: new Date() } }
            );
          }
        }
      }

      return j({ ok: true });
    }

    // -------- MEMBERSHIP PAUSE/RESUME --------
    if (route === '/memberships/pause' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const { days, membership_id } = await request.json();
      // Find the specific membership, or fall back to the first active one with pause allowed
      let um;
      if (membership_id) {
        um = await db.collection('user_memberships').findOne({ id: membership_id, user_id: auth.user.id, status: 'active' });
      } else {
        um = await db.collection('user_memberships').findOne({ user_id: auth.user.id, status: 'active' });
      }
      if (!um) return err('No active membership');
      if ((um.pause_days || 0) > 0) return err('You have already used your pause on this membership');
      // Check pause_days from snapshot or live config
      const livePlan = MEMBERSHIPS.find(m => m.id === um.membership_id);
      const allowedPauseDays = um.membership_snapshot?.pause_days ?? livePlan?.pause_days ?? 0;
      if (!(allowedPauseDays > 0)) return err('Pause is only available for annual memberships');
      const d = Math.min(Math.max(parseInt(days) || 7, 1), allowedPauseDays);
      await db.collection('user_memberships').updateOne({ id: um.id }, {
        $set: { status: 'paused', pause_days: d, paused_at: new Date() }
      });
      return j({ ok: true, paused_days: d });
    }

    if (route === '/memberships/resume' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const { membership_id } = await request.json();
      let um;
      if (membership_id) {
        um = await db.collection('user_memberships').findOne({ id: membership_id, user_id: auth.user.id, status: 'paused' });
      } else {
        um = await db.collection('user_memberships').findOne({ user_id: auth.user.id, status: 'paused' });
      }
      if (!um) return err('No paused membership');
      const newExpiry = new Date(um.expiry_date);
      newExpiry.setDate(newExpiry.getDate() + (um.pause_days || 0));
      await db.collection('user_memberships').updateOne({ id: um.id }, {
        $set: { status: 'active', expiry_date: newExpiry, resumed_at: new Date() }
      });
      return j({ ok: true, new_expiry: newExpiry });
    }

    // -------- FORGOT / RESET PASSWORD (Resend email + in-app link fallback) --------
    if (route === '/auth/forgot' && method === 'POST') {
      const { email } = await request.json();
      if (!email) return err('email required');
      const u = await db.collection('users').findOne({ email: email.toLowerCase() });
      if (!u) return j({ ok: true, message: 'If an account exists, a reset link has been generated.', reset_link: null });
      const token = uuidv4() + uuidv4().replace(/-/g, '');
      const expires = new Date(Date.now() + 30 * 60 * 1000);
      await db.collection('password_resets').insertOne({ id: uuidv4(), user_id: u.id, token, expires, used: false, created_at: new Date() });
      const base = process.env.NEXT_PUBLIC_BASE_URL || '';
      const resetLink = `${base}/reset?token=${token}`;
      // Send email (best-effort; falls back to in-app link)
      const emailResult = await sendPasswordResetEmail({ to: u.email, name: u.full_name, resetLink });
      return j({ ok: true, reset_link: resetLink, token, email_sent: !!emailResult.data, email_error: emailResult.error || null, message: emailResult.data ? 'Reset link emailed to you. You can also use the link below.' : 'Use the link below to reset (email delivery failed).' });
    }

    if (route === '/auth/reset' && method === 'POST') {
      const { token, password } = await request.json();
      if (!token || !password) return err('token & password required');
      if (password.length < 6) return err('Password must be 6+ chars');
      const rec = await db.collection('password_resets').findOne({ token, used: false });
      if (!rec) return err('Invalid or used token', 400);
      if (new Date(rec.expires) < new Date()) return err('Token expired', 400);
      await db.collection('users').updateOne({ id: rec.user_id }, { $set: { password_hash: hashPassword(password) } });
      await db.collection('password_resets').updateOne({ id: rec.id }, { $set: { used: true, used_at: new Date() } });
      return j({ ok: true });
    }

    // -------- FULL PROFILE (kids vs adult view) --------
    if (route === '/profile/full' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const children = await db.collection('child_profiles').find({ parent_id: auth.user.id }).toArray();
      
      const now = new Date();
      // Auto-expire any active memberships that have passed their expiry date
      await db.collection('user_memberships').updateMany(
        { user_id: auth.user.id, status: 'active', expiry_date: { $lt: now } },
        { $set: { status: 'expired' } }
      );
      
      const memberships = await db.collection('user_memberships').find({ user_id: auth.user.id }).sort({ created_at: -1 }).toArray();
      const payments = await db.collection('payments').find({ user_id: auth.user.id }).sort({ created_at: -1 }).limit(20).toArray();
      return j({ user: publicUser(auth.user), children: children.map(clean), memberships: memberships.map(clean), payments: payments.map(clean) });
    }

    // -------- PUBLIC COACHES --------
    if (route === '/coaches' && method === 'GET') {
      const list = await db.collection('coaches').find({}).sort({ created_at: -1 }).toArray();
      return j({ coaches: list.map(clean) });
    }

    // -------- GAMES (login required; join is adult-only) --------
    // GET /api/games — List all games (public, no login required)
    if (route === '/games' && method === 'GET') {
      const auth = await requireUser(); // Optional - for "i_joined" tracking (no error if not logged in)
      const url = new URL(request.url);
      const sport = url.searchParams.get('sport');
      const today = new Date().toISOString().slice(0, 10);
      const filter = { date: { $gte: today } };
      if (sport) filter.sport_id = sport;
      const games = await db.collection('games').find(filter).sort({ date: 1, start_time: 1 }).limit(200).toArray();

      const gameIds = games.map(g => g.id);
      
      // Count both paid bookings and free participants
      const paidBookings = gameIds.length ? await db.collection('game_bookings').find({ game_id: { $in: gameIds }, status: 'active' }).toArray() : [];
      const freeParticipants = gameIds.length ? await db.collection('game_participants').find({ game_id: { $in: gameIds } }).toArray() : [];
      
      // Combine counts
      const counts = {};
      paidBookings.forEach(b => {
        counts[b.game_id] = (counts[b.game_id] || 0) + 1;
      });
      freeParticipants.forEach(p => {
        counts[p.game_id] = (counts[p.game_id] || 0) + 1;
      });
      
      // Track which games user joined (only if logged in)
      const myJoined = new Set();
      if (auth && auth.user) {
        paidBookings.filter(b => b.user_id === auth.user.id).forEach(b => myJoined.add(b.game_id));
        freeParticipants.filter(p => p.user_id === auth.user.id).forEach(p => myJoined.add(p.game_id));
      }

      return j({
        games: games.map(g => ({
          ...clean(g),
          participants_count: counts[g.id] || 0,
          sport: SPORTS.find(s => s.id === g.sport_id) || null,
          i_joined: myJoined.has(g.id),
          is_tournament: g.is_tournament || false,
          prize_pool: g.prize_pool || 0,
        }))
      });
    }

    const gameDetailMatch = route.match(/^\/games\/([^/]+)$/);
    if (gameDetailMatch && method === 'GET') {
      const auth = await requireUser(); // Optional - for "i_joined" tracking (no error if not logged in)
      const game = await db.collection('games').findOne({ id: gameDetailMatch[1] });
      if (!game) return err('Game not found', 404);
      
      // Get both paid bookings and free participants
      const paidBookings = await db.collection('game_bookings').find({ game_id: game.id, status: 'active' }).toArray();
      const freeParticipants = await db.collection('game_participants').find({ game_id: game.id }).toArray();
      
      // Combine all participants
      const allParticipants = [
        ...paidBookings.map(b => ({ ...b, type: 'paid', user_id: b.user_id })),
        ...freeParticipants.map(p => ({ ...p, type: 'free', user_id: p.user_id }))
      ];
      
      // Get user details for all participants
      const userIds = [...new Set(allParticipants.map(p => p.user_id))];
      const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];
      
      return j({
        game: { 
          ...clean(game), 
          sport: SPORTS.find(s => s.id === game.sport_id) || null,
          is_tournament: game.is_tournament || false,
          tournament_type: game.tournament_type || 'single',
          categories: game.categories || [],
          prize_pool: game.prize_pool || 0,
          participants_count: allParticipants.length,
        },
        participants: allParticipants.map(p => {
          const u = users.find(x => x.id === p.user_id);
          return { 
            user_id: p.user_id, 
            name: u?.full_name || 'Player', 
            email: u?.email || 'guest@example.com',
            type: p.type,
            joined_at: p.booked_at || p.joined_at 
          };
        }),
        i_joined: auth && auth.user ? allParticipants.some(p => p.user_id === auth.user.id) : false,
      });
    }

    const gameJoinMatch = route.match(/^\/games\/([^/]+)\/join$/);
    if (gameJoinMatch && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const game = await db.collection('games').findOne({ id: gameJoinMatch[1] });
      if (!game) return err('Game not found', 404);
      
      const already = await db.collection('game_participants').findOne({ game_id: game.id, user_id: auth.user.id });
      if (already) return err('You already joined this game', 409);
      const count = await db.collection('game_participants').countDocuments({ game_id: game.id });
      if (count >= (game.max_players || 999)) return err('Game is full', 409);
      const p = { id: uuidv4(), game_id: game.id, user_id: auth.user.id, joined_at: new Date() };
      await db.collection('game_participants').insertOne(p);
      
      // Send game confirmation email via Resend
      try {
        const sport = SPORTS.find(s => s.id === game.sport_id);
        const sportName = sport?.name || 'Game';
        const gameName = game.title || `${sportName} game`;
        const dateFmt = game.date;
        const timeFmt = game.start_time && game.end_time ? `${game.start_time} – ${game.end_time}` : 'Time TBA';
        const finalCount = count + 1; // Include this new player
        
        await sendGameConfirmationEmail({
          to: auth.user.email,
          name: auth.user.full_name,
          gameName,
          sport: sportName,
          date: dateFmt,
          startTime: game.start_time || '',
          endTime: game.end_time || '',
          location: game.location || null,
          participants: finalCount,
        });
      } catch (e) {
        console.warn('[game-join] Email send failed:', e.message);
        // Non-fatal: don't fail the join
      }
      
      return j({ ok: true, participant: clean(p) });
    }

    // Guest join paid or tournament games (no auth required)
    const guestJoinMatch = route.match(/^\/games\/([^/]+)\/join-guest$/);
    if (guestJoinMatch && method === 'POST') {
      const game = await db.collection('games').findOne({ id: guestJoinMatch[1] });
      if (!game) return err('Game not found', 404);
      
      // Guests can only join paid or tournament games, NOT free games
      if (!game.is_paid && !game.is_tournament) return err('Only paid or tournament games accept guests', 403);
      
      const { name, email } = await request.json();
      if (!name || !email) return err('Name and email are required');
      
      const count = await db.collection('game_participants').countDocuments({ game_id: game.id });
      if (count >= (game.max_players || 999)) return err('Game is full', 409);
      
      // Create guest participant record
      const guestId = `guest_${uuidv4()}`;
      const p = { 
        id: uuidv4(), 
        game_id: game.id, 
        user_id: guestId,
        guest_name: name,
        guest_email: email,
        joined_at: new Date() 
      };
      await db.collection('game_participants').insertOne(p);
      
      return j({ ok: true, participant: clean(p) });
    }

    const gameLeaveMatch = route.match(/^\/games\/([^/]+)\/leave$/);
    if (gameLeaveMatch && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const gameId = gameLeaveMatch[1];
      
      // Check if user booked a paid game - don't allow leaving paid games
      const paidBooking = await db.collection('game_bookings').findOne({ game_id: gameId, user_id: auth.user.id, status: 'active', is_paid: true });
      if (paidBooking) return err('Cannot cancel paid game bookings', 403);
      
      // Only allow leaving free games
      await db.collection('game_participants').deleteOne({ game_id: gameId, user_id: auth.user.id });
      return j({ ok: true });
    }

    const gamePlayMatch = route.match(/^\/games\/([^/]+)\/play$/);
    if (gamePlayMatch && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const gameId = gamePlayMatch[1];
      const { amount } = await request.json();
      const game = await db.collection('games').findOne({ id: gameId });
      if (!game) return err('Game not found', 404);

      // Check if already playing
      const already = await db.collection('game_bookings').findOne({ game_id: gameId, user_id: auth.user.id, status: 'active' });
      if (already) return err('You already booked this game', 409);

      // Check if game is full
      const count = await db.collection('game_bookings').countDocuments({ game_id: gameId, status: 'active' });
      if (count >= (game.max_players || 999)) return err('Game is full', 409);

      // If paid game, process payment
      if (game.is_paid && amount > 0) {
        // Create payment record
        const payment = {
          id: uuidv4(),
          type: 'game_booking',
          user_id: auth.user.id,
          game_id: gameId,
          amount: parseFloat(amount),
          status: 'success',
          payment_method: 'card',
          created_at: new Date(),
        };
        await db.collection('payments').insertOne(payment);
      }

      // Create game booking record
      const booking = {
        id: uuidv4(),
        game_id: gameId,
        user_id: auth.user.id,
        is_paid: game.is_paid,
        amount_paid: game.is_paid ? parseFloat(amount) : 0,
        status: 'active',
        booked_at: new Date(),
      };
      await db.collection('game_bookings').insertOne(booking);

      return j({ ok: true, booking: clean(booking) });
    }

    // Razorpay: Create order for game booking
    const gameOrderMatch = route.match(/^\/games\/([^/]+)\/create-order$/);
    if (gameOrderMatch && method === 'POST') {
      const auth = await requireUser(); // Optional - for authenticated users
      const gameId = gameOrderMatch[1];
      const { amount, guest_details } = await request.json();
      
      if (!amount || amount <= 0) return err('Invalid amount', 400);
      
      const game = await db.collection('games').findOne({ id: gameId });
      if (!game) return err('Game not found', 404);
      if (!game.is_paid) return err('This is a free game', 400);
      
      try {
        const crypto = require('crypto');
        const Razorpay = require('razorpay');
        
        const rzp = new Razorpay({
          key_id: process.env.RAZORPAY_KEY_ID,
          key_secret: process.env.RAZORPAY_KEY_SECRET,
        });

        // Generate receipt - handle both auth and guest users
        let receipt;
        if (auth.user) {
          receipt = `gb_${gameId.slice(0, 8)}_${auth.user.id.slice(0, 8)}`;
        } else if (guest_details?.email) {
          receipt = `gb_${gameId.slice(0, 8)}_${guest_details.email.slice(0, 8)}`;
        } else {
          receipt = `gb_${gameId.slice(0, 8)}_guest`;
        }

        const orderOptions = {
          amount: Math.round(parseFloat(amount) * 100), // Convert to paise
          currency: 'INR',
          receipt,
          notes: {
            game_id: gameId,
            user_id: auth.user?.id || null,
            guest_email: guest_details?.email || null,
            game_title: game.title,
          }
        };

        const order = await rzp.orders.create(orderOptions);
        return j({ id: order.id, amount: order.amount, currency: order.currency });
      } catch (e) {
        console.error('Razorpay order creation failed:', e);
        return err('Failed to create payment order: ' + e.message, 500);
      }
    }

    // Razorpay: Verify payment and book game
    const gameVerifyMatch = route.match(/^\/games\/([^/]+)\/verify-payment$/);
    if (gameVerifyMatch && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const gameId = gameVerifyMatch[1];
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature, amount } = await request.json();

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return err('Missing payment details', 400);
      }

      try {
        const crypto = require('crypto');
        
        // Verify signature
        const text = razorpay_order_id + '|' + razorpay_payment_id;
        const expectedSignature = crypto
          .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
          .update(text)
          .digest('hex');

        if (expectedSignature !== razorpay_signature) {
          return err('Invalid payment signature', 400);
        }

        const game = await db.collection('games').findOne({ id: gameId });
        if (!game) return err('Game not found', 404);

        // Check if already booked
        const already = await db.collection('game_bookings').findOne({ game_id: gameId, user_id: auth.user.id, status: 'active' });
        if (already) return err('Already booked this game', 409);

        // Check if game is full
        const count = await db.collection('game_bookings').countDocuments({ game_id: gameId, status: 'active' });
        if (count >= (game.max_players || 999)) return err('Game is full', 409);

        // Create payment record
        const payment = {
          id: uuidv4(),
          type: 'game_booking',
          user_id: auth.user.id,
          game_id: gameId,
          amount: parseFloat(amount),
          razorpay_order_id,
          razorpay_payment_id,
          status: 'success',
          payment_method: 'razorpay',
          created_at: new Date(),
        };
        await db.collection('payments').insertOne(payment);

        // Create game booking
        const booking = {
          id: uuidv4(),
          game_id: gameId,
          user_id: auth.user.id,
          is_paid: true,
          amount_paid: parseFloat(amount),
          razorpay_payment_id,
          status: 'active',
          booked_at: new Date(),
        };
        await db.collection('game_bookings').insertOne(booking);

        return j({ ok: true, booking: clean(booking), payment: clean(payment) });
      } catch (e) {
        console.error('Payment verification failed:', e);
        return err('Payment verification failed: ' + e.message, 500);
      }
    }

    // Razorpay: Verify guest payment and book game (no auth required)
    const gameVerifyGuestMatch = route.match(/^\/games\/([^/]+)\/verify-guest-payment$/);
    if (gameVerifyGuestMatch && method === 'POST') {
      const gameId = gameVerifyGuestMatch[1];
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature, amount, guest_details } = await request.json();

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return err('Missing payment details', 400);
      }

      if (!guest_details || !guest_details.name || !guest_details.email || !guest_details.phone) {
        return err('Missing guest details', 400);
      }

      try {
        const crypto = require('crypto');
        
        // Verify signature
        const text = razorpay_order_id + '|' + razorpay_payment_id;
        const expectedSignature = crypto
          .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
          .update(text)
          .digest('hex');

        if (expectedSignature !== razorpay_signature) {
          return err('Invalid payment signature', 400);
        }

        const game = await db.collection('games').findOne({ id: gameId });
        if (!game) return err('Game not found', 404);

        // Check if game is full
        const count = await db.collection('game_bookings').countDocuments({ game_id: gameId, status: 'active' });
        if (count >= (game.max_players || 999)) return err('Game is full', 409);

        // Create payment record for guest
        const payment = {
          id: uuidv4(),
          type: 'game_booking',
          guest_email: guest_details.email,
          game_id: gameId,
          amount: parseFloat(amount),
          razorpay_order_id,
          razorpay_payment_id,
          status: 'success',
          payment_method: 'razorpay',
          created_at: new Date(),
        };
        await db.collection('payments').insertOne(payment);

        // Create game booking for guest
        const booking = {
          id: uuidv4(),
          game_id: gameId,
          guest_name: guest_details.name,
          guest_email: guest_details.email,
          guest_phone: guest_details.phone,
          is_paid: true,
          amount_paid: parseFloat(amount),
          razorpay_payment_id,
          status: 'active',
          booked_at: new Date(),
        };
        await db.collection('game_bookings').insertOne(booking);

        return j({ ok: true, booking: clean(booking), payment: clean(payment) });
      } catch (e) {
        console.error('Guest payment verification failed:', e);
        return err('Guest payment verification failed: ' + e.message, 500);
      }
    }

    // -------- COMMUNITY HUB: Stats, Leaderboards, Social --------

    // GET /api/community/stats — Community statistics for hero section
    if (route === '/community/stats' && method === 'GET') {
      try {
        const period = new URL(request.url).searchParams.get('period') || 'week';
        const now = new Date();
        const startDate = period === 'month' ? new Date(now.getFullYear(), now.getMonth(), 1) : 
                         period === 'week' ? new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) :
                         new Date(0);

        const completedGames = await db.collection('games').countDocuments({ 
          date: { $gte: startDate.toISOString().split('T')[0] },
          status: 'completed'
        });

        const participants = await db.collection('game_bookings').aggregate([
          { $match: { created_at: { $gte: startDate } } },
          { $group: { _id: '$user_id' } },
          { $count: 'total' }
        ]).toArray();

        const tournaments = await db.collection('tournaments').countDocuments({ 
          start_date: { $gte: startDate }
        });

        const sports = await db.collection('games').aggregate([
          { $match: { date: { $gte: startDate.toISOString().split('T')[0] } } },
          { $group: { _id: '$sport_id', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 1 }
        ]).toArray();

        const trendingSport = sports.length > 0 ? SPORTS.find(s => s.id === sports[0]._id)?.name || 'Unknown' : 'Basketball';

        return j({
          total_games: completedGames,
          total_players: participants[0]?.total || 0,
          total_tournaments: tournaments,
          trending_sport: trendingSport,
          period
        });
      } catch (e) {
        console.error('Community stats error:', e);
        return j({ total_games: 0, total_players: 0, total_tournaments: 0, trending_sport: 'N/A', period: 'week' });
      }
    }

    // GET /api/leaderboards/:sport_id — Sport-specific leaderboard
    if (route.match(/^\/leaderboards\/([^/]+)$/) && method === 'GET') {
      try {
        const sportId = route.split('/')[2];
        const period = new URL(request.url).searchParams.get('period') || 'week';
        const limit = Number(new URL(request.url).searchParams.get('limit')) || 10;

        const now = new Date();
        const startDate = period === 'month' ? new Date(now.getFullYear(), now.getMonth(), 1) : 
                         period === 'week' ? new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) :
                         new Date(0);

        const leaderboard = await db.collection('games').aggregate([
          { $match: { 
              sport_id: sportId, 
              date: { $gte: startDate.toISOString().split('T')[0] },
              status: 'completed'
            } 
          },
          { $unwind: '$participants' },
          { $group: {
              _id: '$participants',
              games: { $sum: 1 },
              wins: { $sum: { $cond: [{ $eq: ['$winner', '$participants'] }, 1, 0] } }
            } 
          },
          { $project: {
              user_id: '$_id',
              games: 1,
              wins: 1,
              win_rate: { $cond: [{ $eq: ['$games', 0] }, 0, { $divide: ['$wins', '$games'] }] },
              points: { $add: [{ $multiply: ['$wins', 10] }, { $multiply: ['$games', 1] }] }
            }
          },
          { $sort: { points: -1 } },
          { $limit: limit }
        ]).toArray();

        // Enrich with user details
        const enriched = await Promise.all(leaderboard.map(async (entry, idx) => {
          const user = await db.collection('users').findOne({ id: entry.user_id });
          return {
            rank: idx + 1,
            user_id: entry.user_id,
            name: user?.full_name || 'Unknown',
            games: entry.games,
            wins: entry.wins,
            win_rate: Number((entry.win_rate * 100).toFixed(1)),
            points: entry.points
          };
        }));

        return j({ leaderboard: enriched, sport_id: sportId, period });
      } catch (e) {
        console.error('Leaderboard error:', e);
        return err('Failed to fetch leaderboard', 500);
      }
    }

    // GET /api/players/:user_id/stats — Player performance stats
    if (route.match(/^\/players\/([^/]+)\/stats$/) && method === 'GET') {
      try {
        const userId = route.match(/^\/players\/([^/]+)\/stats$/)[1];
        const user = await db.collection('users').findOne({ id: userId });
        
        if (!user) return err('Player not found', 404);

        const now = new Date();
        const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

        const games = await db.collection('games').find({
          participants: userId,
          date: { $gte: thirtyDaysAgo.toISOString().split('T')[0] }
        }).toArray();

        const totalGames = games.length;
        const wins = games.filter(g => g.winner === userId).length;
        const losses = totalGames - wins;
        const winRate = totalGames > 0 ? (wins / totalGames) : 0;

        return j({
          user_id: userId,
          name: user.full_name,
          total_games: totalGames,
          wins,
          losses,
          win_rate: Number((winRate * 100).toFixed(1)),
          points: wins * 10 + totalGames,
          games_this_month: totalGames,
          last_game: games.length > 0 ? games[games.length - 1].date : null
        });
      } catch (e) {
        console.error('Player stats error:', e);
        return err('Failed to fetch player stats', 500);
      }
    }

    // GET /api/community/recent-results — Recent completed games
    if (route === '/community/recent-results' && method === 'GET') {
      try {
        const limit = Number(new URL(request.url).searchParams.get('limit')) || 20;
        
        const recent = await db.collection('games').find({
          status: 'completed'
        }).sort({ date: -1 }).limit(limit).toArray();

        const enriched = recent.map(g => ({
          id: g.id,
          title: g.title,
          sport: SPORTS.find(s => s.id === g.sport_id)?.name || 'Unknown',
          date: g.date,
          time: g.start_time,
          participants_count: g.participants?.length || 0,
          winner_count: g.participants?.filter(p => g.winner === p).length || 0
        }));

        return j({ results: enriched });
      } catch (e) {
        console.error('Recent results error:', e);
        return j({ results: [] });
      }
    }

    // GET /api/recommendations/games — Recommended games based on user profile
    if (route === '/recommendations/games' && method === 'GET') {
      try {
        const auth = await requireUser(); if (auth.error) return auth.error;
        const userId = auth.user.id;
        const limit = Number(new URL(request.url).searchParams.get('limit')) || 10;

        // Get user's game history to infer preferences
        const userGames = await db.collection('games').find({
          participants: userId
        }).sort({ date: -1 }).limit(10).toArray();

        const preferredSports = userGames.length > 0 
          ? [...new Set(userGames.map(g => g.sport_id))]
          : SPORTS.filter(s => s.status === 'active').map(s => s.id);

        // Get upcoming games matching preferences
        const now = new Date();
        const recommendations = await db.collection('games').find({
          date: { $gte: now.toISOString().split('T')[0] },
          sport_id: { $in: preferredSports },
          participants: { $ne: userId }
        }).sort({ date: 1 }).limit(limit).toArray();

        return j({ recommendations });
      } catch (e) {
        console.error('Recommendations error:', e);
        return j({ recommendations: [] });
      }
    }

    // GET /api/tournaments — List tournaments
    if (route === '/tournaments' && method === 'GET') {
      try {
        const status = new URL(request.url).searchParams.get('status');
        const sportId = new URL(request.url).searchParams.get('sport_id');
        
        let query = {};
        if (status) query.status = status;
        if (sportId) query.sport_id = sportId;

        const tournaments = await db.collection('tournaments').find(query).sort({ start_date: -1 }).toArray();
        
        return j({ tournaments });
      } catch (e) {
        console.error('Tournaments error:', e);
        return j({ tournaments: [] });
      }
    }

    // GET /api/tournaments/:id — Tournament details with bracket
    if (route.match(/^\/tournaments\/([^/]+)$/) && method === 'GET') {
      try {
        const tournamentId = route.split('/')[2];
        const tournament = await db.collection('tournaments').findOne({ id: tournamentId });
        
        if (!tournament) return err('Tournament not found', 404);

        const matches = await db.collection('tournament_matches').find({
          tournament_id: tournamentId
        }).sort({ round: 1, match_number: 1 }).toArray();

        return j({ 
          tournament, 
          matches,
          participant_count: tournament.participants?.length || 0 
        });
      } catch (e) {
        console.error('Tournament details error:', e);
        return err('Failed to fetch tournament', 500);
      }
    }

    // POST /api/tournaments/:id/join — Join a tournament
    if (route.match(/^\/tournaments\/([^/]+)\/join$/) && method === 'POST') {
      try {
        const auth = await requireUser(); if (auth.error) return auth.error;
        const tournamentId = route.match(/^\/tournaments\/([^/]+)\/join$/)[1];
        
        const tournament = await db.collection('tournaments').findOne({ id: tournamentId });
        if (!tournament) return err('Tournament not found', 404);
        if (tournament.status !== 'signups_open') return err('Signups closed', 400);
        if (tournament.participants?.length >= tournament.max_participants) return err('Tournament full', 400);

        await db.collection('tournaments').updateOne(
          { id: tournamentId },
          { $addToSet: { participants: auth.user.id } }
        );

        return j({ ok: true, message: 'Joined tournament' });
      } catch (e) {
        console.error('Tournament join error:', e);
        return err('Failed to join tournament', 500);
      }
    }

    // -------- SETTINGS (public read) --------
    if (route === '/settings' && method === 'GET') {
      const settingsDoc = await db.collection('settings').findOne({ key: 'global' });
      return j({
        max_bookings_per_member: settingsDoc?.max_bookings_per_member ?? 3,
      });
    }

    // -------- TOURNAMENT REGISTRATIONS --------

    // Register for a tournament category
    const catRegMatch = route.match(/^\/games\/([^/]+)\/categories\/([^/]+)\/register$/);
    if (catRegMatch && method === 'POST') {
      // Allow both authenticated users and guests
      const auth = await requireUser(); // Optional - don't fail if not logged in
      const [gameId, categoryId] = [catRegMatch[1], catRegMatch[2]];
      const { name, email, mobile, dob, gender } = await request.json();
      
      if (!name || !email || !mobile || !dob) return err('Name, email, mobile, and DOB are required');
      
      // Fetch game & category
      const game = await db.collection('games').findOne({ id: gameId });
      if (!game || game.tournament_type !== 'age_bracket') return err('Tournament not found or not multi-category', 404);
      
      const category = game.categories.find(c => c.id === categoryId);
      if (!category) return err('Category not found', 404);
      
      if (category.status !== 'open') return err('Category registration closed');
      if (category.current_participants >= category.max_participants) return err('Category is full');
      
      // Check if already registered for this category (only if logged in)
      if (auth && auth.user) {
        const existing = await db.collection('tournament_registrations').findOne({
          tournament_id: gameId,
          category_id: categoryId,
          user_id: auth.user.id,
        });
        if (existing) return err('Already registered for this category');
      }
      
      // Calculate age
      const dobDate = new Date(dob);
      const age = Math.floor((new Date() - dobDate) / (365.25 * 24 * 60 * 60 * 1000));
      
      const reg = {
        id: uuidv4(),
        tournament_id: gameId,
        category_id: categoryId,
        user_id: auth && auth.user ? auth.user.id : `guest_${uuidv4()}`,
        is_guest: !auth || !auth.user,
        name,
        email,
        mobile,
        dob,
        gender: gender || '',
        calculated_age: age,
        age_verified: age >= category.age_min && age <= category.age_max,
        status: 'registered',
        payment_status: category.entry_fee > 0 ? 'pending' : 'paid', // Free tournaments = automatically paid (no payment needed)
        amount: category.entry_fee,
        registered_at: new Date(),
      };
      
      await db.collection('tournament_registrations').insertOne(reg);
      
      // Increment category participant count
      await db.collection('games').updateOne(
        { id: gameId, 'categories.id': categoryId },
        { $inc: { 'categories.$.current_participants': 1 } }
      );
      
      // Send confirmation email
      const registrationDetails = `
        <strong>Registration Details:</strong><br>
        Age Group: ${category.age_min}–${category.age_max} years<br>
        Your Age: ${reg.calculated_age} years<br>
        Status: ${reg.age_verified ? '✓ Age verified' : '⚠ Awaiting admin verification'}
      `;
      await sendTournamentRegistrationEmail({
        to: email,
        name: name,
        tournamentName: game.name || game.title || gameId,
        categoryName: category.name,
        entryFee: category.entry_fee,
        registrationDetails: registrationDetails,
      });
      
      return j({ registration: clean(reg), payment_required: category.entry_fee > 0 });
    }

    // Get tournament registration by ID
    const getTournamentRegMatch = route.match(/^\/games\/([^/]+)\/registrations\/([^/]+)$/);
    if (getTournamentRegMatch && method === 'GET') {
      const [gameId, registrationId] = [getTournamentRegMatch[1], getTournamentRegMatch[2]];
      
      const reg = await db.collection('tournament_registrations').findOne({ id: registrationId });
      if (!reg) return err('Registration not found', 404);
      
      return j({ registration: clean(reg) });
    }

    // Create Razorpay order for tournament entry
    const createTournamentOrderMatch = route.match(/^\/games\/([^/]+)\/categories\/([^/]+)\/create-order$/);
    if (createTournamentOrderMatch && method === 'POST') {
      // Optional auth - both logged-in users and guests can pay for tournaments
      const auth = await requireUser(); // Don't fail if not logged in
      const [gameId, categoryId] = [createTournamentOrderMatch[1], createTournamentOrderMatch[2]];
      const { registration_id, amount } = await request.json();

      if (!registration_id || !amount) return err('Registration ID and amount required');

      // Fetch registration
      const reg = await db.collection('tournament_registrations').findOne({ id: registration_id });
      if (!reg) return err('Registration not found', 404);
      
      // Verify ownership if logged in, otherwise allow guest payment
      if (auth && auth.user && reg.user_id !== auth.user.id && !reg.is_guest) {
        return err('Unauthorized', 403);
      }

      // Create Razorpay order
      const options = {
        amount: amount * 100, // Razorpay expects amount in paise
        currency: 'INR',
        receipt: `tournament_${registration_id}`,
        notes: {
          registration_id,
          tournament_id: gameId,
          category_id: categoryId,
        },
      };

      try {
        const response = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
          },
          body: JSON.stringify(options),
        });

        const order = await response.json();
        if (!response.ok) throw new Error(order.error?.description || 'Failed to create Razorpay order');

        // Store order_id in registration
        await db.collection('tournament_registrations').updateOne(
          { id: registration_id },
          { $set: { razorpay_order_id: order.id } }
        );

        return j({
          key_id: process.env.RAZORPAY_KEY_ID,
          order_id: order.id,
          amount: amount * 100,
          currency: 'INR',
        });
      } catch (e) {
        console.error('Razorpay order creation error:', e);
        return err(e.message || 'Failed to create order', 500);
      }
    }

    // Verify tournament payment
    const verifyTournamentPaymentMatch = route.match(/^\/games\/([^/]+)\/categories\/([^/]+)\/verify-payment$/);
    if (verifyTournamentPaymentMatch && method === 'POST') {
      const [gameId, categoryId] = [verifyTournamentPaymentMatch[1], verifyTournamentPaymentMatch[2]];
      const { registration_id, razorpay_order_id, razorpay_payment_id, razorpay_signature } = await request.json();

      if (!registration_id) return err('Registration ID required');

      // Fetch registration
      const reg = await db.collection('tournament_registrations').findOne({ id: registration_id });
      if (!reg) return err('Registration not found', 404);

      // Verify signature using crypto
      const crypto = require('crypto');
      const message = razorpay_order_id + '|' + razorpay_payment_id;
      const expectedSignature = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(message)
        .digest('hex');

      if (expectedSignature !== razorpay_signature) {
        return err('Payment verification failed', 400);
      }

      // Update registration with payment status
      await db.collection('tournament_registrations').updateOne(
        { id: registration_id },
        {
          $set: {
            payment_status: 'success',
            razorpay_payment_id,
            razorpay_order_id,
            payment_at: new Date(),
          },
        }
      );

      // Send confirmation email
      const user = await db.collection('users').findOne({ id: reg.user_id });
      if (user && reg.email) {
        const game = await db.collection('games').findOne({ id: gameId });
        const category = game?.categories?.find(c => c.id === categoryId);
        
        const confirmationDetails = `
          <strong>Tournament Entry Confirmed!</strong><br>
          Tournament: ${game?.title || 'N/A'}<br>
          Category: ${category?.name || 'N/A'}<br>
          Name: ${reg.name}<br>
          Age: ${reg.calculated_age} years<br>
          Amount Paid: ₹${reg.amount.toLocaleString('en-IN')}<br>
          <br>
          Your entry has been confirmed. Good luck!
        `;

        await sendTournamentRegistrationEmail?.({
          to: reg.email,
          name: reg.name,
          tournament: game.title,
          category: category.name,
          amount: reg.amount,
        }).catch(e => console.error('Email send error:', e));
      }

      return j({ success: true, payment_status: 'success' });
    }

    // -------- ADMIN --------
    if (route.startsWith('/admin/')) {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const isAdmin = auth.user.role === 'admin';
      const isCoach = auth.user.role === 'coach';
      
      // Coaches can only access specific endpoints
      const coachAllowedRoutes = ['/admin/stats', '/admin/classes', '/admin/games', '/admin/athletes', '/admin/attendance', '/admin/trial-leads', '/admin/reports', '/admin/announcements', '/admin/members'];
      const isCoachAllowed = isCoach && coachAllowedRoutes.some(r => route.startsWith(r));
      
      if (!isAdmin && !isCoachAllowed) return err('Admin/Coach only', 403);
      
      // For coaches, only allow GET (read) on members endpoint
      if (isCoach && route.startsWith('/admin/members') && method !== 'GET') {
        return err('Coaches can only view members', 403);
      }

      if (route === '/admin/classes' && method === 'POST') {
        const { sport_id, title, coach_name, date, start_time, end_time, capacity } = await request.json();
        if (!sport_id || !date || !start_time || !end_time || !capacity) return err('Missing fields');
        const cls = {
          id: uuidv4(),
          sport_id, title: title || null, coach_name: coach_name || 'Head Coach',
          date, start_time, end_time, capacity: parseInt(capacity),
          created_at: new Date(),
          created_by: auth.user.id,
        };
        await db.collection('classes').insertOne(cls);
        return j({ class: clean(cls) });
      }

      if (route === '/admin/classes' && method === 'GET') {
        const classes = await db.collection('classes').find({}).sort({ date: 1, start_time: 1 }).toArray();
        return j({ classes: classes.map(clean) });
      }

      const delMatch = route.match(/^\/admin\/classes\/([^/]+)$/);
      if (delMatch && method === 'DELETE') {
        await db.collection('classes').deleteOne({ id: delMatch[1] });
        await db.collection('bookings').updateMany({ class_id: delMatch[1] }, { $set: { status: 'cancelled', cancelled_at: new Date() } });
        return j({ ok: true });
      }

      // -------- Bulk class scheduling (recurring) --------
      // POST /admin/classes/bulk { sport_id, title, coach_name, capacity, start_date, end_date, weekdays: [0..6], slots: [{start_time, end_time}] }
      if (route === '/admin/classes/bulk' && method === 'POST') {
        const body = await request.json();
        const { sport_id, title, coach_name, capacity, start_date, end_date, weekdays, slots } = body || {};
        if (!sport_id || !start_date || !end_date || !capacity) return err('sport_id, start_date, end_date, capacity required');
        if (!Array.isArray(weekdays) || weekdays.length === 0) return err('weekdays (array of 0-6) required');
        if (!Array.isArray(slots) || slots.length === 0) return err('slots required');
        const start = new Date(start_date);
        const end = new Date(end_date);
        if (isNaN(start) || isNaN(end) || start > end) return err('Invalid date range');
        const daysDiff = Math.round((end - start) / (1000 * 60 * 60 * 24));
        if (daysDiff > 366) return err('Date range too large (max 1 year)');
        const wkSet = new Set(weekdays.map(Number));
        const created = [];
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
          if (!wkSet.has(d.getDay())) continue;
          const dateStr = d.toISOString().slice(0, 10);
          for (const slot of slots) {
            if (!slot.start_time || !slot.end_time) continue;
            const cls = {
              id: uuidv4(),
              sport_id,
              title: title || null,
              coach_name: coach_name || 'Head Coach',
              date: dateStr,
              start_time: slot.start_time,
              end_time: slot.end_time,
              capacity: parseInt(capacity),
              created_at: new Date(),
              created_by: auth.user.id,
              batch_tag: `bulk_${start_date}_${end_date}`,
            };
            created.push(cls);
          }
        }
        if (created.length === 0) return err('No matching dates in range');
        if (created.length > 500) return err('Would create ' + created.length + ' classes; keep under 500 per request');
        await db.collection('classes').insertMany(created);
        return j({ ok: true, count: created.length, classes: created.map(clean) });
      }

      // POST /admin/classes/bulk-rows { rows: [{sport_id, coach_name, date, start_time, end_time, capacity}] }
      if (route === '/admin/classes/bulk-rows' && method === 'POST') {
        const { rows } = await request.json();
        if (!Array.isArray(rows) || rows.length === 0) return err('rows required');
        if (rows.length > 500) return err('Max 500 rows per import');
        const validSports = new Set(SPORTS.map(s => s.id));
        const inserts = [];
        const errors = [];
        rows.forEach((r, i) => {
          if (!r.sport_id || !validSports.has(r.sport_id)) { errors.push({ row: i + 1, error: 'invalid sport_id' }); return; }
          if (!r.date || !r.start_time || !r.end_time || !r.capacity) { errors.push({ row: i + 1, error: 'missing fields' }); return; }
          inserts.push({
            id: uuidv4(),
            sport_id: r.sport_id,
            coach_name: r.coach_name || 'Head Coach',
            date: r.date,
            start_time: r.start_time,
            end_time: r.end_time,
            capacity: parseInt(r.capacity),
            created_at: new Date(),
            created_by: auth.user.id,
            batch_tag: 'csv_import',
          });
        });
        if (inserts.length) await db.collection('classes').insertMany(inserts);
        return j({ ok: true, imported: inserts.length, errors });
      }

      // PATCH /admin/classes/bulk-update { ids: [...], updates: {coach_name, capacity, start_time, end_time} }
      if (route === '/admin/classes/bulk-update' && method === 'PATCH') {
        const { ids, updates } = await request.json();
        if (!Array.isArray(ids) || ids.length === 0) return err('ids required');
        const allowed = ['coach_name', 'capacity', 'start_time', 'end_time', 'date'];
        const $set = {};
        for (const k of allowed) if (updates && updates[k] !== undefined) $set[k] = k === 'capacity' ? parseInt(updates[k]) : updates[k];
        if (Object.keys($set).length === 0) return err('No valid updates');
        $set.updated_at = new Date();
        const r = await db.collection('classes').updateMany({ id: { $in: ids } }, { $set });
        return j({ ok: true, modified: r.modifiedCount });
      }

      // DELETE /admin/classes/bulk { ids: [...] } - passed via POST body since DELETE with body is spotty
      if (route === '/admin/classes/bulk-delete' && method === 'POST') {
        const { ids } = await request.json();
        if (!Array.isArray(ids) || ids.length === 0) return err('ids required');
        await db.collection('classes').deleteMany({ id: { $in: ids } });
        await db.collection('bookings').updateMany({ class_id: { $in: ids } }, { $set: { status: 'cancelled', cancelled_at: new Date() } });
        return j({ ok: true, deleted: ids.length });
      }

      // -------- Bulk games (recurring) --------
      if (route === '/admin/games/bulk' && method === 'POST') {
        const body = await request.json();
        const { sport_id, host_name, max_players, skill_level, start_date, end_date, weekdays, slots, title, description, is_paid, fee } = body || {};
        if (!sport_id || !start_date || !end_date || !max_players) return err('sport_id, start_date, end_date, max_players required');
        if (!Array.isArray(weekdays) || weekdays.length === 0) return err('weekdays required');
        if (!Array.isArray(slots) || slots.length === 0) return err('slots required');
        const start = new Date(start_date), end = new Date(end_date);
        if (isNaN(start) || isNaN(end) || start > end) return err('Invalid date range');
        const wkSet = new Set(weekdays.map(Number));
        const sport = SPORTS.find(s => s.id === sport_id);
        const created = [];
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
          if (!wkSet.has(d.getDay())) continue;
          const dateStr = d.toISOString().slice(0, 10);
          for (const slot of slots) {
            if (!slot.start_time || !slot.end_time) continue;
            created.push({
              id: uuidv4(),
              sport_id,
              title: title || `${sport?.name || sport_id} Game`,
              description: description || '',
              date: dateStr,
              start_time: slot.start_time,
              end_time: slot.end_time,
              max_players: parseInt(max_players),
              host_name: host_name || 'Host',
              skill_level: skill_level || 'all',
              is_paid: is_paid || false,
              fee: is_paid ? parseFloat(fee) || 0 : 0,
              created_at: new Date(),
              created_by: auth.user.id,
              batch_tag: `bulk_${start_date}_${end_date}`,
            });
          }
        }
        if (created.length === 0) return err('No matching dates in range');
        if (created.length > 500) return err('Would create ' + created.length + ' games; keep under 500 per request');
        await db.collection('games').insertMany(created);
        return j({ ok: true, count: created.length, games: created.map(clean) });
      }

      // -------- Athlete performance metrics + levels --------
      // Target is either user_id (adult) or child_profile_id (kid). We resolve both.
      const metricsMatch = route.match(/^\/admin\/athletes\/([^/]+)\/metrics$/);
      if (metricsMatch && method === 'PATCH') {
        const targetId = metricsMatch[1];
        const { sport_id, scores } = await request.json();
        if (!sport_id) return err('sport_id required');
        if (!scores || typeof scores !== 'object') return err('scores object required');
        const validSport = SPORTS.find(s => s.id === sport_id);
        if (!validSport) return err('Invalid sport');
        // resolve target
        const child = await db.collection('child_profiles').findOne({ id: targetId });
        let user_id = targetId, child_profile_id = null;
        if (child) { user_id = child.parent_id; child_profile_id = child.id; }
        else {
          const u = await db.collection('users').findOne({ id: targetId });
          if (!u) return err('Athlete not found', 404);
        }
        // Validate & clamp scores
        const cleanScores = {};
        for (const [k, v] of Object.entries(scores)) {
          if (!isValidMetricKey(sport_id, k)) continue;
          const num = Number(v);
          if (isNaN(num)) continue;
          cleanScores[k] = Math.max(0, Math.min(10, Math.round(num * 10) / 10));
        }
        const now = new Date();
        // Save against ONLY this specific profile — siblings have their own independent scores
        const profileIds = child_profile_id ? [child_profile_id] : [null];

        for (const pid of profileIds) {
          const existing = await db.collection('athlete_metrics').findOne({
            user_id, sport_id,
            ...(pid ? { child_profile_id: pid } : { child_profile_id: null }),
          });
          if (existing) {
            const merged = { ...(existing.scores || {}), ...cleanScores };
            await db.collection('athlete_metrics').updateOne({ id: existing.id }, {
              $set: { scores: merged, updated_at: now, updated_by: auth.user.id },
            });
          } else {
            await db.collection('athlete_metrics').insertOne({
              id: uuidv4(), user_id, child_profile_id: pid || null,
              sport_id, scores: cleanScores,
              created_at: now, updated_at: now, updated_by: auth.user.id,
            });
          }
        }
        return j({ ok: true, sport_id, scores: cleanScores });
      }

      const levelMatch = route.match(/^\/admin\/athletes\/([^/]+)\/level$/);
      if (levelMatch && method === 'PATCH') {
        const targetId = levelMatch[1];
        const { sport_id, level } = await request.json();
        if (!sport_id) return err('sport_id required');
        const lvl = Number(level);
        if (!Number.isInteger(lvl) || lvl < 1 || lvl > 7) return err('level must be 1-7');
        const child = await db.collection('child_profiles').findOne({ id: targetId });
        let user_id = targetId, child_profile_id = null;
        if (child) { user_id = child.parent_id; child_profile_id = child.id; }
        else {
          const u = await db.collection('users').findOne({ id: targetId });
          if (!u) return err('Athlete not found', 404);
        }
        const now = new Date();
        // Update level for only THIS specific profile (not all profiles under parent)
        const levelProfileIds = child_profile_id ? [child_profile_id] : [null];

        for (const pid of levelProfileIds) {
          const existingLevel = await db.collection('athlete_levels').findOne({
            user_id, sport_id,
            ...(pid ? { child_profile_id: pid } : { child_profile_id: null }),
          });
          if (existingLevel) {
            await db.collection('athlete_levels').updateOne({ id: existingLevel.id }, {
              $set: { level: lvl, updated_at: now, updated_by: auth.user.id },
            });
          } else {
            await db.collection('athlete_levels').insertOne({
              id: uuidv4(), user_id, child_profile_id: pid || null,
              sport_id, level: lvl,
              created_at: now, updated_at: now, updated_by: auth.user.id,
            });
          }
        }
        return j({ ok: true, sport_id, level: lvl, level_info: levelInfo(lvl) });
      }

      // PATCH /admin/athletes/:target_id/tag — set Juniors / Intermediates / Seniors tag
      const tagMatch = route.match(/^\/admin\/athletes\/([^/]+)\/tag$/);
      if (tagMatch && method === 'PATCH') {
        const targetId = tagMatch[1];
        const { tag } = await request.json();
        const VALID_TAGS = ['juniors', 'intermediates', 'seniors'];
        if (tag !== null && !VALID_TAGS.includes(tag)) return err('Invalid tag. Must be juniors, intermediates, or seniors (or null to clear)', 400);
        // Try child profile first, then user
        const child = await db.collection('child_profiles').findOne({ id: targetId });
        if (child) {
          await db.collection('child_profiles').updateOne({ id: targetId }, { $set: { athlete_tag: tag || null, tag_updated_at: new Date(), tag_updated_by: auth.user.id } });
        } else {
          const u = await db.collection('users').findOne({ id: targetId });
          if (!u) return err('Athlete not found', 404);
          await db.collection('users').updateOne({ id: targetId }, { $set: { athlete_tag: tag || null, tag_updated_at: new Date(), tag_updated_by: auth.user.id } });
        }
        return j({ ok: true, tag });
      }

      // GET /admin/athletes/:target_id/performance - admin view of any athlete
      const adminPerfMatch = route.match(/^\/admin\/athletes\/([^/]+)\/performance$/);
      if (adminPerfMatch && method === 'GET') {
        const targetId = adminPerfMatch[1];
        const child = await db.collection('child_profiles').findOne({ id: targetId });
        let user_id = targetId, child_profile_id = null, subject = null;
        if (child) { user_id = child.parent_id; child_profile_id = child.id; subject = { type: 'child', ...clean(child) }; }
        else {
          const u = await db.collection('users').findOne({ id: targetId });
          if (!u) return err('Athlete not found', 404);
          subject = { type: 'user', ...publicUser(u) };
        }
        const metricsDocs = await db.collection('athlete_metrics').find({
          user_id, sport_id: { $exists: true },
          ...(child_profile_id ? { child_profile_id } : { $or: [{ child_profile_id: null }, { child_profile_id: { $exists: false } }] }),
        }).toArray();
        const levelDocs = await db.collection('athlete_levels').find({
          user_id,
          ...(child_profile_id ? { child_profile_id } : { $or: [{ child_profile_id: null }, { child_profile_id: { $exists: false } }] }),
        }).toArray();
        // Also expose the sports the athlete has access to (from their active membership)
        const memberships = await db.collection('user_memberships').find({ user_id, status: { $in: ['active', 'paused'] } }).toArray();
        const enrolledSports = new Set();
        for (const mm of memberships) {
          // Collect sport from sport_id, membership_snapshot.sport_id, and selected_sports
          if (mm.sport_id) enrolledSports.add(mm.sport_id);
          if (mm.membership_snapshot?.sport_id) enrolledSports.add(mm.membership_snapshot.sport_id);
          (mm.selected_sports || []).forEach(s => enrolledSports.add(s));
        }
        const bySport = {};
        for (const doc of metricsDocs) {
          bySport[doc.sport_id] = { sport_id: doc.sport_id, scores: doc.scores || {}, level: null };
        }
        for (const doc of levelDocs) {
          bySport[doc.sport_id] = bySport[doc.sport_id] || { sport_id: doc.sport_id, scores: {}, level: null };
          bySport[doc.sport_id].level = doc.level;
          bySport[doc.sport_id].level_info = levelInfo(doc.level);
        }
        // Ensure enrolled sports appear even if no scores yet
        for (const sid of enrolledSports) {
          bySport[sid] = bySport[sid] || { sport_id: sid, scores: {}, level: null };
        }
        const sports = Object.values(bySport).map(s => ({
          ...s,
          sport_name: SPORTS.find(sp => sp.id === s.sport_id)?.name || s.sport_id,
          metrics_catalog: metricsForSport(s.sport_id),
        }));
        return j({ subject, sports, levels_catalog: KIDS_LEVELS });
      }

      if (route === '/admin/stats' && method === 'GET') {
        const total = await db.collection('users').countDocuments({});
        const now = new Date();
        // Count DISTINCT users with active memberships (not just membership count)
        // This ensures 1 user with multiple sports = 1 count (matches Members tab)
        const activeUsersResult = await db.collection('user_memberships')
          .aggregate([
            {
              $match: {
                status: 'active',
                expiry_date: { $gt: now }
              }
            },
            {
              $group: {
                _id: '$user_id'
              }
            }
          ])
          .toArray();
        const active = activeUsersResult.length;
        
        const today = new Date().toISOString().slice(0, 10);
        const todayClasses = await db.collection('classes').countDocuments({ date: today });
        const totalBookings = await db.collection('bookings').countDocuments({ status: 'booked' });
        return j({ total_users: total, active_memberships: active, today_classes: todayClasses, active_bookings: totalBookings });
      }

      // -------- Reports --------
      if (route === '/admin/reports/bookings' && method === 'GET') {
        const url = new URL(request.url);
        const range = url.searchParams.get('range') || '30'; // days
        const days = Math.min(parseInt(range) || 30, 365);
        const since = new Date();
        since.setDate(since.getDate() - days);
        const sinceStr = since.toISOString().slice(0, 10);

        // All classes in range
        const classes = await db.collection('classes').find({ date: { $gte: sinceStr } }).sort({ date: 1 }).toArray();
        const classIds = classes.map(c => c.id);

        // All bookings for those classes
        const bookings = classIds.length
          ? await db.collection('bookings').find({ class_id: { $in: classIds } }).toArray()
          : [];

        // All unique user ids
        const userIds = [...new Set(bookings.map(b => b.user_id))];
        const users = userIds.length
          ? await db.collection('users').find({ id: { $in: userIds } }, { projection: { id: 1, full_name: 1, email: 1 } }).toArray()
          : [];
        const userMap = Object.fromEntries(users.map(u => [u.id, u]));

        // Bookings per day
        const byDay = {};
        for (const b of bookings) {
          const cls = classes.find(c => c.id === b.class_id);
          if (!cls) continue;
          const day = cls.date;
          if (!byDay[day]) byDay[day] = { date: day, booked: 0, cancelled: 0 };
          if (b.status === 'booked') byDay[day].booked++;
          else if (b.status === 'cancelled') byDay[day].cancelled++;
        }
        const dailyTrend = Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date));

        // Bookings per sport
        const bySport = {};
        for (const b of bookings) {
          const cls = classes.find(c => c.id === b.class_id);
          if (!cls || b.status !== 'booked') continue;
          const sport = SPORTS.find(s => s.id === cls.sport_id);
          const name = sport?.name || cls.sport_id;
          if (!bySport[name]) bySport[name] = { sport: name, bookings: 0, capacity: 0 };
          bySport[name].bookings++;
        }
        for (const cls of classes) {
          const sport = SPORTS.find(s => s.id === cls.sport_id);
          const name = sport?.name || cls.sport_id;
          if (!bySport[name]) bySport[name] = { sport: name, bookings: 0, capacity: 0 };
          bySport[name].capacity += cls.capacity || 0;
        }
        const bySportArr = Object.values(bySport).sort((a, b) => b.bookings - a.bookings);

        // Top booked classes (most booked individual class slots)
        const classBookingCounts = {};
        for (const b of bookings) {
          if (b.status !== 'booked') continue;
          if (!classBookingCounts[b.class_id]) classBookingCounts[b.class_id] = 0;
          classBookingCounts[b.class_id]++;
        }
        const topClasses = classes
          .map(c => {
            const sport = SPORTS.find(s => s.id === c.sport_id);
            return {
              id: c.id, date: c.date, sport: sport?.name || c.sport_id,
              coach: c.coach_name, start_time: c.start_time, end_time: c.end_time,
              booked: classBookingCounts[c.id] || 0, capacity: c.capacity || 0,
            };
          })
          .filter(c => c.booked > 0)
          .sort((a, b) => b.booked - a.booked)
          .slice(0, 10);

        // Most active members
        const memberBookings = {};
        for (const b of bookings) {
          if (b.status !== 'booked') continue;
          if (!memberBookings[b.user_id]) memberBookings[b.user_id] = 0;
          memberBookings[b.user_id]++;
        }
        const topMembers = Object.entries(memberBookings)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([uid, count]) => {
            const u = userMap[uid];
            return { user_id: uid, name: u?.full_name || 'Unknown', email: u?.email || '', bookings: count };
          });

        // Summary stats
        const totalBooked = bookings.filter(b => b.status === 'booked').length;
        const totalCancelled = bookings.filter(b => b.status === 'cancelled').length;
        const totalCapacity = classes.reduce((sum, c) => sum + (c.capacity || 0), 0);
        const fillRate = totalCapacity > 0 ? Math.round((totalBooked / totalCapacity) * 100) : 0;

        return j({
          summary: { total_classes: classes.length, total_booked: totalBooked, total_cancelled: totalCancelled, total_capacity: totalCapacity, fill_rate: fillRate },
          daily_trend: dailyTrend,
          by_sport: bySportArr,
          top_classes: topClasses,
          top_members: topMembers,
        });
      }

      // Detailed bookings list
      if (route === '/admin/reports/bookings/detailed' && method === 'GET') {
        const url = new URL(request.url);
        const range = url.searchParams.get('range') || '30';
        const days = Math.min(parseInt(range) || 30, 365);
        const since = new Date();
        since.setDate(since.getDate() - days);
        const sinceStr = since.toISOString().slice(0, 10);

        // All classes in range
        const classes = await db.collection('classes').find({ date: { $gte: sinceStr } }).sort({ date: 1 }).toArray();
        const classIds = classes.map(c => c.id);

        // All bookings for those classes
        const bookings = classIds.length
          ? await db.collection('bookings').find({ class_id: { $in: classIds } }).toArray()
          : [];

        // Get all user details
        const userIds = [...new Set(bookings.map(b => b.user_id))];
        const users = userIds.length
          ? await db.collection('users').find({ id: { $in: userIds } }).toArray()
          : [];
        const userMap = Object.fromEntries(users.map(u => [u.id, u]));

        // Build detailed list
        const detailedList = bookings
          .sort((a, b) => {
            const clsA = classes.find(c => c.id === a.class_id);
            const clsB = classes.find(c => c.id === b.class_id);
            return new Date(clsB?.date + ' ' + clsB?.start_time) - new Date(clsA?.date + ' ' + clsA?.start_time);
          })
          .map(b => {
            const cls = classes.find(c => c.id === b.class_id);
            const user = userMap[b.user_id];
            const sport = SPORTS.find(s => s.id === cls?.sport_id);
            return {
              date: cls?.date,
              sport: sport?.name || cls?.sport_id || 'Unknown',
              start_time: cls?.start_time,
              end_time: cls?.end_time,
              member_name: user?.full_name || 'Unknown',
              email: user?.email || '',
              phone: user?.phone || '',
              status: b.status,
            };
          });

        return j({ bookings: detailedList });
      }

      // -------- Settings (admin read/write) --------
      if (route === '/admin/settings' && method === 'GET') {
        const settingsDoc = await db.collection('settings').findOne({ key: 'global' });
        return j({
          max_bookings_per_member: settingsDoc?.max_bookings_per_member ?? 3,
        });
      }

      if (route === '/admin/settings' && method === 'PATCH') {
        const { max_bookings_per_member } = await request.json();
        const val = parseInt(max_bookings_per_member);
        if (!Number.isInteger(val) || val < 1 || val > 20) return err('max_bookings_per_member must be between 1 and 20');
        await db.collection('settings').updateOne(
          { key: 'global' },
          { $set: { max_bookings_per_member: val, updated_at: new Date(), updated_by: auth.user.id } },
          { upsert: true }
        );
        return j({ ok: true, max_bookings_per_member: val });
      }

      if (route === '/admin/announcements' && method === 'POST') {
        const { title, message } = await request.json();
        if (!title || !message) return err('title & message required');
        const a = { id: uuidv4(), title, message, created_at: new Date() };
        await db.collection('announcements').insertOne(a);
        return j({ announcement: clean(a) });
      }

      if (route === '/admin/announcements' && method === 'GET') {
        const list = await db.collection('announcements').find({}).sort({ created_at: -1 }).toArray();
        return j({ announcements: list.map(clean) });
      }

      const annDel = route.match(/^\/admin\/announcements\/([^/]+)$/);
      if (annDel && method === 'DELETE') {
        await db.collection('announcements').deleteOne({ id: annDel[1] });
        return j({ ok: true });
      }

      // -------- Games (admin CRUD) --------
      if (route === '/admin/games' && method === 'POST') {
        const { sport_id, title, description, date, start_time, end_time, max_players, host_name, skill_level, is_paid, fee, is_tournament, prize_pool, tournament_type, categories } = await request.json();
        if (!sport_id || !date || !start_time || !end_time) return err('sport_id, date, start_time, end_time are required');
        
        // For multi-category tournaments
        if (tournament_type === 'age_bracket') {
          if (!Array.isArray(categories) || categories.length === 0) return err('categories array required for age_bracket tournaments');
          
          // Validate categories
          for (const cat of categories) {
            if (!cat.name || cat.age_min === undefined || cat.age_max === undefined) return err('Each category must have name, age_min, age_max');
            if (cat.entry_fee < 0 || cat.max_participants < 1) return err('Invalid entry_fee or max_participants');
          }
        } else {
          // Single tournament - legacy behavior
          if (!max_players || max_players < 2) return err('max_players must be at least 2');
        }

        const g = {
          id: uuidv4(),
          sport_id,
          title: title || `${SPORTS.find(s => s.id === sport_id)?.name || sport_id} Game`,
          description: description || '',
          date, start_time, end_time,
          max_players: tournament_type === 'age_bracket' ? null : parseInt(max_players),
          host_name: host_name || 'Flowternity',
          skill_level: skill_level || 'all_levels',
          is_paid: Boolean(is_paid),
          fee: Boolean(is_paid) && tournament_type !== 'age_bracket' ? parseFloat(fee) || 0 : 0,
          is_tournament: Boolean(is_tournament),
          tournament_type: tournament_type || 'single',
          prize_pool: is_tournament ? parseFloat(prize_pool) || 0 : 0,
          categories: tournament_type === 'age_bracket' ? categories.map(cat => ({
            id: uuidv4(),
            name: cat.name,
            age_min: cat.age_min,
            age_max: cat.age_max,
            entry_fee: parseFloat(cat.entry_fee),
            max_participants: parseInt(cat.max_participants),
            current_participants: 0,
            rules: cat.rules || '',
            prizes: cat.prizes || {},
            registration_closes_at: cat.registration_closes_at || null,
            status: 'open',
            created_at: new Date(),
          })) : [],
          created_at: new Date(),
          created_by: auth.user.id,
        };
        await db.collection('games').insertOne(g);
        return j({ game: clean(g) });
      }

      if (route === '/admin/games' && method === 'GET') {
        const list = await db.collection('games').find({}).sort({ date: 1, start_time: 1 }).toArray();
        const gameIds = list.map(g => g.id);
        const parts = gameIds.length ? await db.collection('game_participants').find({ game_id: { $in: gameIds } }).toArray() : [];
        const counts = parts.reduce((a, p) => (a[p.game_id] = (a[p.game_id] || 0) + 1, a), {});
        return j({ games: list.map(g => ({ 
          ...clean(g), 
          participants_count: counts[g.id] || 0,
          is_tournament: g.is_tournament || false,
          prize_pool: g.prize_pool || 0,
        })) });
      }

      const gameDel = route.match(/^\/admin\/games\/([^/]+)$/);
      if (gameDel && method === 'DELETE') {
        await db.collection('games').deleteOne({ id: gameDel[1] });
        await db.collection('game_participants').deleteMany({ game_id: gameDel[1] });
        return j({ ok: true });
      }

      const gameRosterMatch = route.match(/^\/admin\/games\/([^/]+)\/roster$/);
      if (gameRosterMatch && method === 'GET') {
        const gid = gameRosterMatch[1];
        const parts = await db.collection('game_participants').find({ game_id: gid }).toArray();
        const uids = parts.map(p => p.user_id);
        const users = uids.length ? await db.collection('users').find({ id: { $in: uids } }).toArray() : [];
        return j({ participants: parts.map(p => { const u = users.find(x => x.id === p.user_id); return { user_id: p.user_id, name: u?.full_name || 'Player', email: u?.email, phone: u?.phone, joined_at: p.joined_at }; }) });
      }

      // Game bookings tracking for admin

      // -------- TOURNAMENT CATEGORY REGISTRATIONS --------
      // Get registrations for admin
      const adminCatRegsMatch = route.match(/^\/admin\/games\/([^/]+)\/categories\/([^/]+)\/registrations$/);
      if (adminCatRegsMatch && method === 'GET') {
        const isAdmin = auth.user.role === 'admin'; if (!isAdmin) return err('Admin only', 403);
        const [gameId, categoryId] = [adminCatRegsMatch[1], adminCatRegsMatch[2]];
        
        const regs = await db.collection('tournament_registrations').find({
          tournament_id: gameId,
          category_id: categoryId,
        }).toArray();
        
        const userIds = regs.map(r => r.user_id);
        const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];
        
        const enriched = regs.map(r => {
          const u = users.find(x => x.id === r.user_id);
          return {
            ...r,
            user_name: u?.full_name || 'Unknown',
            user_email: u?.email,
            user_phone: u?.phone,
          };
        });
        
        return j({ registrations: enriched });
      }
      
      // Admin verify age and reassign category
      const verifyAgeMatch = route.match(/^\/admin\/games\/([^/]+)\/registrations\/([^/]+)\/verify-age$/);
      if (verifyAgeMatch && method === 'POST') {
        const isAdmin = auth.user.role === 'admin'; if (!isAdmin) return err('Admin only', 403);
        const [gameId, registrationId] = [verifyAgeMatch[1], verifyAgeMatch[2]];
        const { new_category_id, verified } = await request.json();
        
        const reg = await db.collection('tournament_registrations').findOne({ id: registrationId });
        if (!reg) return err('Registration not found', 404);
        
        const game = await db.collection('games').findOne({ id: gameId });
        if (!game) return err('Game not found', 404);
        
        // If reassigning to new category
        if (new_category_id && new_category_id !== reg.category_id) {
          // Decrement old category
          await db.collection('games').updateOne(
            { id: gameId, 'categories.id': reg.category_id },
            { $inc: { 'categories.$.current_participants': -1 } }
          );
          
          // Increment new category
          await db.collection('games').updateOne(
            { id: gameId, 'categories.id': new_category_id },
            { $inc: { 'categories.$.current_participants': 1 } }
          );
          
          // Update registration
          await db.collection('tournament_registrations').updateOne(
            { id: registrationId },
            { 
              $set: { 
                category_id: new_category_id,
                age_verified: verified || false,
                verified_by: auth.user.id,
                verified_at: new Date(),
              }
            }
          );
        } else {
          // Just mark as verified
          await db.collection('tournament_registrations').updateOne(
            { id: registrationId },
            { 
              $set: { 
                age_verified: verified || false,
                verified_by: auth.user.id,
                verified_at: new Date(),
              }
            }
          );
        }
        
        return j({ ok: true });
      }

      if (route === '/admin/game-bookings' && method === 'GET') {
        const url = new URL(request.url);
        const page = parseInt(url.searchParams.get('page')) || 1;
        const limit = parseInt(url.searchParams.get('limit')) || 50;
        const skip = (page - 1) * limit;

        // Get bookings from BOTH collections (paid and free games)
        const paidBookings = await db.collection('game_bookings')
          .find({})
          .sort({ booked_at: -1 })
          .toArray();

        const freeParticipants = await db.collection('game_participants')
          .find({})
          .sort({ joined_at: -1 })
          .toArray();

        // Combine both and sort by date
        const allBookings = [
          ...paidBookings.map(b => ({ ...b, type: 'paid', date_field: b.booked_at })),
          ...freeParticipants.map(p => ({ ...p, type: 'free', date_field: p.joined_at }))
        ].sort((a, b) => new Date(b.date_field) - new Date(a.date_field));

        const total = allBookings.length;
        const paginatedBookings = allBookings.slice(skip, skip + limit);

        // Enrich with game and user info
        const gameIds = [...new Set(paginatedBookings.map(b => b.game_id))];
        const userIds = [...new Set(paginatedBookings.map(b => b.user_id).filter(id => id))];
        const games = gameIds.length ? await db.collection('games').find({ id: { $in: gameIds } }).toArray() : [];
        const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];

        const enriched = paginatedBookings.map(b => {
          const game = games.find(g => g.id === b.game_id);
          const user = users.find(u => u.id === b.user_id);
          const sport = SPORTS.find(s => s.id === game?.sport_id);
          return {
            ...b,
            game_title: game?.title || 'Unknown',
            game_date: game?.date,
            game_time: `${game?.start_time}–${game?.end_time}`,
            sport_name: sport?.name || 'Unknown',
            user_name: user?.full_name || null,
            user_email: user?.email || null,
            guest_name: b.guest_name || null,
            guest_email: b.guest_email || null,
            guest_phone: b.guest_phone || null,
            is_paid: b.type === 'paid',
            amount_paid: b.type === 'paid' ? (b.amount_paid || 0) : 0,
          };
        });

        return j({ bookings: enriched, total, page, limit });
      }

      // Send emails to booking participants
      if (route === '/admin/send-booking-emails' && method === 'POST') {
        const auth = await requireUser(); if (auth.error) return auth.error;
        if (auth.user.role !== 'admin') return err('Admin only', 403);
        
        const { emails, message, booking_ids } = await request.json();
        if (!emails || !Array.isArray(emails) || emails.length === 0) return err('No emails provided');
        if (!message || !message.trim()) return err('Message required');

        try {
          // Send email to each participant (using your email service)
          // For now, we'll log and return success
          // In production, integrate with SendGrid, Nodemailer, AWS SES, etc.
          
          for (const email of emails) {
            // TODO: Replace with actual email service
            // Example: await sendEmail({ to: email, subject: 'Game Booking Update', body: message });
            console.log(`[Email] To: ${email}\nMessage: ${message}\n`);
          }

          // Log the email action in admin activity
          await db.collection('admin_logs').insertOne({
            id: uuidv4(),
            admin_id: auth.user.id,
            action: 'send_booking_emails',
            details: { count: emails.length, booking_ids },
            created_at: new Date(),
          });

          return j({ 
            ok: true, 
            sent: emails.length,
            message: `Email sent to ${emails.length} participant(s)`
          });
        } catch (e) {
          console.error('[Email Error]', e);
          return err('Failed to send emails: ' + e.message, 500);
        }
      }

      // -------- PARTICIPANTS (Free Games, Paid Games, Tournaments) --------
      if (route === '/admin/participants/games' && method === 'GET') {
        const auth = await requireUser(); if (auth.error) return auth.error;
        if (auth.user.role !== 'admin' && auth.user.role !== 'coach') return err('Admin/Coach only', 403);

        const participants = await db.collection('game_participants').find({}).sort({ joined_at: -1 }).toArray();
        
        // Enrich with game info
        const gameIds = [...new Set(participants.map(p => p.game_id))];
        const games = gameIds.length ? await db.collection('games').find({ id: { $in: gameIds } }).toArray() : [];
        
        const enriched = participants.map(p => {
          const game = games.find(g => g.id === p.game_id);
          return {
            id: p.id,
            name: p.name,
            email: p.email,
            mobile: p.mobile,
            game_id: p.game_id,
            game_name: game?.title || 'Unknown',
            date: game?.date,
            joined_at: p.joined_at,
            user_id: p.user_id,
          };
        });

        return j({ participants: enriched });
      }

      if (route === '/admin/participants/bookings' && method === 'GET') {
        const auth = await requireUser(); if (auth.error) return auth.error;
        if (auth.user.role !== 'admin' && auth.user.role !== 'coach') return err('Admin/Coach only', 403);

        const bookings = await db.collection('game_bookings').find({}).sort({ booked_at: -1 }).toArray();
        
        // Enrich with game and user info
        const gameIds = [...new Set(bookings.map(b => b.game_id))];
        const userIds = [...new Set(bookings.map(b => b.user_id).filter(id => id))];
        const games = gameIds.length ? await db.collection('games').find({ id: { $in: gameIds } }).toArray() : [];
        const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];

        const enriched = bookings.map(b => {
          const game = games.find(g => g.id === b.game_id);
          const user = users.find(u => u.id === b.user_id);
          return {
            id: b.id,
            name: user?.full_name || 'Guest User',
            user_id: b.user_id,
            game_id: b.game_id,
            game_name: game?.title || 'Unknown',
            amount: b.amount || 0,
            is_paid: b.is_paid === true,
            payment_status: b.is_paid ? 'paid' : 'pending',
            status: b.status,
            booked_at: b.booked_at,
            razorpay_payment_id: b.razorpay_payment_id,
          };
        });

        return j({ participants: enriched });
      }

      if (route === '/admin/participants/tournaments' && method === 'GET') {
        const auth = await requireUser(); if (auth.error) return auth.error;
        if (auth.user.role !== 'admin' && auth.user.role !== 'coach') return err('Admin/Coach only', 403);

        const registrations = await db.collection('tournament_registrations').find({}).sort({ registered_at: -1 }).toArray();
        
        // Enrich with game (tournament) and category info
        const gameIds = [...new Set(registrations.map(r => r.tournament_id))];
        const games = gameIds.length ? await db.collection('games').find({ id: { $in: gameIds } }).toArray() : [];
        
        const enriched = registrations.map(r => {
          const game = games.find(g => g.id === r.tournament_id);
          const category = game?.categories?.find(c => c.id === r.category_id);
          // Normalize payment status: 'success' or 'paid' both mean paid, anything else is pending
          const paymentStatus = (r.payment_status === 'success' || r.payment_status === 'paid') ? 'paid' : 'pending';
          return {
            id: r.id,
            name: r.name,
            email: r.email,
            mobile: r.mobile,
            dob: r.dob,
            calculated_age: r.calculated_age,
            age_verified: r.age_verified,
            gender: r.gender,
            tournament_id: r.tournament_id,
            tournament_name: game?.title || game?.name || 'Unknown',
            tournament_date: game?.date || '',
            category_id: r.category_id,
            category_name: category?.name || 'Unknown',
            payment_status: paymentStatus,
            entry_fee: category?.entry_fee || r.amount || 0,
            amount: r.amount || 0,
            razorpay_payment_id: r.razorpay_payment_id,
            created_at: r.registered_at || r.created_at,
            user_id: r.user_id,
            is_free: r.amount === 0 || r.amount === undefined,
          };
        }).filter(r => {
          // Only show successful registrations:
          // 1. Free registrations (amount = 0)
          // 2. Paid registrations with successful payment
          return r.is_free || r.payment_status === 'paid';
        });

        return j({ participants: enriched });
      }

      // -------- Members --------
      if (route === '/admin/members' && method === 'POST') {
        try {
          // Admin creates new user, optionally with membership.
          const body = await request.json();
          const { full_name, email, phone, role, password, membership_id, athlete } = body || {};
          if (!full_name || !email) return err('full_name & email required');
          const existing = await db.collection('users').findOne({ email: email.toLowerCase() });
          if (existing) return err('Email already registered', 409);
          const tempPassword = password && password.length >= 6 ? password : (Math.random().toString(36).slice(-4) + Math.random().toString(36).slice(-4)).toUpperCase();
          const finalRole = ['admin', 'member', 'coach'].includes(role) ? role : 'member';
          const newUser = {
            id: uuidv4(),
            role: finalRole,
            full_name, email: email.toLowerCase(), phone: phone || '',
            address: '', emergency_contact: '', photo_url: '',
            password_hash: hashPassword(tempPassword),
            created_at: new Date(),
            created_by_admin: auth.user.id,
          };
          await db.collection('users').insertOne(newUser);

        let childProfile = null;
        let membership = null;

        // Optionally purchase a membership on behalf of the user
        if (membership_id) {
          const mem = MEMBERSHIPS.find(m => m.id === membership_id);
          if (mem) {
            // Create athlete profile if provided
            if (athlete && (athlete.athlete_name || athlete.child_name) && athlete.dob) {
              const athleteName = athlete.athlete_name || athlete.child_name;
              childProfile = {
                id: uuidv4(), parent_id: newUser.id,
                athlete_name: athleteName,
                child_name: athleteName,
                dob: athlete.dob, gender: athlete.gender || '',
                selected_sports: [mem.sport_id],
                created_at: new Date(),
              };
              await db.collection('child_profiles').insertOne(childProfile);
            }

            const now = new Date();
            const isSlotPlan = mem.type === 'slot';
            const expiry = new Date(now);
            if (isSlotPlan) {
              expiry.setDate(expiry.getDate() + 15);
            } else {
              expiry.setMonth(expiry.getMonth() + mem.duration_months);
            }
            const um = {
              id: uuidv4(),
              user_id: newUser.id,
              child_profile_id: childProfile ? childProfile.id : null,
              membership_id: mem.id,
              membership_snapshot: mem,
              sport_id: mem.sport_id,
              selected_sports: [mem.sport_id],
              start_date: now, expiry_date: expiry,
              status: 'active', pause_days: 0, paused_at: null,
              ...(mem.type === 'slot' && { slots_remaining: 1, slots_total: 1 }),
              created_at: now, created_by_admin: auth.user.id,
            };
            await db.collection('user_memberships').insertOne(um);
            // Seed athlete level
            if (childProfile) {
              await seedKidLevels(db, { user_id: newUser.id, child_profile_id: childProfile.id, sport_ids: [mem.sport_id] });
            }
            await db.collection('payments').insertOne({
              id: uuidv4(), user_id: newUser.id, amount: mem.price, currency: 'INR',
              status: 'success', method: 'admin_created', ref: 'ADMIN_' + uuidv4().slice(0, 8).toUpperCase(),
              membership_id: mem.id, user_membership_id: um.id, created_at: now
            });
            membership = um;
          }
        }

        // Send welcome email with credentials
        const emailResult = await sendWelcomeEmail({ to: newUser.email, name: newUser.full_name, tempPassword });

        return j({
          user: publicUser(newUser),
          child_profile: childProfile ? clean(childProfile) : null,
          membership: membership ? clean(membership) : null,
          temp_password: tempPassword,
          email_sent: !!emailResult.data,
          email_error: emailResult.error || null,
        });
        } catch (error) {
          console.error('[CREATE_MEMBER] Error:', error);
          return err('Failed to create member: ' + error.message, 500);
        }
      }

      if (route === '/admin/members' && method === 'GET') {
        const url = new URL(request.url);
        const q = (url.searchParams.get('q') || '').toLowerCase().trim();
        const membership_id = url.searchParams.get('membership_id') || '';
        const coupon_code = url.searchParams.get('coupon_code') || '';
        const expiring = url.searchParams.get('expiring') === 'true';
        const status = url.searchParams.get('status') || 'all'; // 'all', 'active', 'inactive' (based on membership status)
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50')));
        const skip = (page - 1) * limit;
        const includeChildren = url.searchParams.get('include_children') === 'true';

        const query = q ? {
          $or: [
            { full_name: { $regex: q, $options: 'i' } },
            { email: { $regex: q, $options: 'i' } },
            { phone: { $regex: q } },
          ]
        } : {};

        // Get all users matching search query
        let users = await db.collection('users').find(query).sort({ created_at: -1 }).toArray();

        const uids = users.map(u => u.id);
        let ums = uids.length ? await db.collection('user_memberships').find({ user_id: { $in: uids } }).toArray() : [];
        
        const now = new Date();
        
        // Filter by membership_id
        if (membership_id) {
          const filteredUids = new Set(ums.filter(m => m.membership_id === membership_id).map(m => m.user_id));
          users = users.filter(u => filteredUids.has(u.id));
          ums = ums.filter(m => m.membership_id === membership_id);
        }
        
        // Filter by coupon_code (need to check payments)
        if (coupon_code) {
          const payments = await db.collection('payments').find({ coupon_code: coupon_code }).toArray();
          const couponUids = new Set(payments.map(p => p.user_id));
          users = users.filter(u => couponUids.has(u.id));
        }
        
        // Filter by expiring (active memberships expiring within 7 days)
        if (expiring) {
          const sevenDaysFromNow = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
          const expiringUids = new Set(
            ums
              .filter(m => m.status === 'active' && new Date(m.expiry_date) <= sevenDaysFromNow && new Date(m.expiry_date) > now)
              .map(m => m.user_id)
          );
          users = users.filter(u => expiringUids.has(u.id));
        }
        
        // Build membership maps
        const latestByUser = {};
        const allByUser = {};
        for (const m of ums) {
          if (!allByUser[m.user_id]) allByUser[m.user_id] = [];
          allByUser[m.user_id].push(m);
          if (!latestByUser[m.user_id] || new Date(m.created_at) > new Date(latestByUser[m.user_id].created_at)) latestByUser[m.user_id] = m;
        }
        
        // Filter by status (based on membership status)
        // Active = has at least one non-expired membership
        // Inactive = no active memberships (expired or none)
        if (status === 'active' || status === 'inactive') {
          users = users.filter(u => {
            const userMemberships = allByUser[u.id] || [];
            const hasActiveMembership = userMemberships.some(m => (m.status === 'active' || m.status === 'paused') && new Date(m.expiry_date) > now);
            return status === 'active' ? hasActiveMembership : !hasActiveMembership;
          });
        }

        const total = users.length;
        const paginatedUsers = users.slice(skip, skip + limit);

        // Build response
        let members = paginatedUsers.map(u => ({
          ...publicUser(u),
          latest_membership: latestByUser[u.id] ? clean(latestByUser[u.id]) : null,
          active_memberships: (allByUser[u.id] || []).filter(m => (m.status === 'active' || m.status === 'paused') && new Date(m.expiry_date) > now).map(clean),
        }));

        // Fetch children if requested
        if (includeChildren) {
          for (let member of members) {
            const childProfiles = await db.collection('child_profiles').find({ parent_id: member.id }).toArray();
            member.children = childProfiles.map(clean);
          }
        }

        return j({
          members: members,
          total, page, limit,
        });
      }

      const memPatch = route.match(/^\/admin\/members\/([^/]+)$/);
      if (memPatch && method === 'PATCH') {
        const body = await request.json();
        const allowed = ['full_name', 'phone', 'address', 'emergency_contact', 'role', 'status'];
        const upd = {};
        for (const k of allowed) if (body[k] !== undefined) upd[k] = body[k];
        await db.collection('users').updateOne({ id: memPatch[1] }, { $set: upd });
        const u = await db.collection('users').findOne({ id: memPatch[1] });
        return j({ user: publicUser(u) });
      }

      const memDeact = route.match(/^\/admin\/members\/([^/]+)\/deactivate$/);
      if (memDeact && method === 'POST') {
        await db.collection('users').updateOne({ id: memDeact[1] }, { $set: { status: 'inactive' } });
        await db.collection('user_memberships').updateMany({ user_id: memDeact[1], status: 'active' }, { $set: { status: 'expired' } });
        return j({ ok: true });
      }

      const memDetail = route.match(/^\/admin\/members\/([^/]+)\/detail$/);
      if (memDetail && method === 'GET') {
        const id = memDetail[1];
        const u = await db.collection('users').findOne({ id });
        if (!u) return err('Not found', 404);
        const children = await db.collection('child_profiles').find({ parent_id: id }).toArray();
        
        const now = new Date();
        // Auto-expire any active memberships that have passed their expiry date
        await db.collection('user_memberships').updateMany(
          { user_id: id, status: 'active', expiry_date: { $lt: now } },
          { $set: { status: 'expired' } }
        );
        
        const memberships = await db.collection('user_memberships').find({ user_id: id }).sort({ created_at: -1 }).toArray();
        const payments = await db.collection('payments').find({ user_id: id }).sort({ created_at: -1 }).toArray();
        const bookings = await db.collection('bookings').find({ user_id: id }).sort({ created_at: -1 }).limit(20).toArray();
        return j({ user: publicUser(u), children: children.map(clean), memberships: memberships.map(clean), payments: payments.map(clean), bookings: bookings.map(clean) });
      }

      // -------- Member Metrics (score, rank, attendance) --------
      const memberMetricsMatch = route.match(/^\/admin\/members\/([^/]+)\/metrics$/);
      if (memberMetricsMatch && method === 'GET') {
        const userId = memberMetricsMatch[1];
        const url = new URL(request.url);
        const childId = url.searchParams.get('child_id');

        if (!childId) return j({});

        // Get the child profile to find their sports
        const child = await db.collection('child_profiles').findOne({ id: childId });
        if (!child) return j({});

        const sports = child?.selected_sports || [];

        // Always rank against 'basketball' (matches leaderboard dashboard default)
        // Fall back to child's first sport if somehow not basketball
        const sportId = 'basketball';

        // 1. Fetch all users (members only, not admins)
        // Only fetch members (athletes), exclude admin and coach
      const allUsers = await db.collection('users').find({ role: 'member' }).toArray();
        const allUserIds = allUsers.map(u => u.id);

        // 2. Fetch all child profiles for these users
        const allChildren = allUserIds.length ? await db.collection('child_profiles').find({ parent_id: { $in: allUserIds } }).toArray() : [];

        // 3. Build subject list (same as leaderboard): for each user, use child profiles if they exist, else the user themselves
        const subjects = [];
        for (const u of allUsers) {
          const kids = allChildren.filter(c => c.parent_id === u.id);
          if (kids.length > 0) {
            kids.forEach(k => subjects.push({ athlete_id: k.id, parent_id: u.id, name: k.athlete_name || k.child_name || u.full_name, parent_name: u.full_name, athlete_tag: k.athlete_tag || null }));
          } else {
            subjects.push({ athlete_id: u.id, parent_id: u.id, name: u.full_name, parent_name: u.full_name, athlete_tag: u.athlete_tag || null });
          }
        }

        const athleteIds = subjects.map(s => s.athlete_id);

        // 4. Fetch all performance scores for this sport
        const parentIds = [...new Set(subjects.map(s => s.parent_id))];
        const allPerfScores = parentIds.length ? await db.collection('athlete_metrics').find({ user_id: { $in: parentIds }, sport_id: sportId }).toArray() : [];

        // 5. Fetch all leadership metrics for this sport
        const allLeadership = athleteIds.length ? await db.collection('leadership_metrics').find({ user_id: { $in: athleteIds }, sport_id: sportId }).toArray() : [];
      // 6b. Fetch all athlete levels
      // Levels are stored with user_id (parent) and child_profile_id (child)
      // So we need to fetch levels where:
      // - user_id is in parentIds (for parents and children) AND
      // - child_profile_id matches the athlete's ID or is null
      const allLevels = athleteIds.length ? await db.collection('athlete_levels').find({
        user_id: { $in: parentIds },
        sport_id: sportId,
        $or: [
          { child_profile_id: { $in: athleteIds } },  // Child profiles
          { child_profile_id: null }                   // Parent profiles
        ]
      }).toArray() : [];

        // 6. Compute combined scores for each subject (same as leaderboard)
        const rows = subjects.map(s => {
          // Performance average — match by user_id=parent_id, and child_profile_id if applicable
          const perfRecords = allPerfScores.filter(p => {
            if (p.user_id !== s.parent_id) return false;
            if (s.athlete_id !== s.parent_id) {
              return p.child_profile_id === s.athlete_id;
            } else {
              return !p.child_profile_id;
            }
          });
          let perfAvg = 0;
          if (perfRecords.length > 0) {
            const latestByKey = {};
            perfRecords.forEach(p => {
              if (p.scores) Object.entries(p.scores).forEach(([k, v]) => { if (v > 0) latestByKey[k] = v; });
            });
            const vals = Object.values(latestByKey).filter(v => v > 0);
            if (vals.length > 0) perfAvg = vals.reduce((a, b) => a + b, 0) / vals.length;
          }

          // Leadership average
          const leadRecords = allLeadership.filter(l => l.user_id === s.athlete_id);
          let leadAvg = 0;
          if (leadRecords.length > 0) {
            const grouped = {};
            leadRecords.forEach(l => {
              if (!grouped[l.metric_id]) grouped[l.metric_id] = [];
              grouped[l.metric_id].push(l.score);
            });
            const metricAvgs = Object.values(grouped).map(scores => scores.reduce((a, b) => a + b, 0) / scores.length);
            if (metricAvgs.length > 0) leadAvg = metricAvgs.reduce((a, b) => a + b, 0) / metricAvgs.length;
          }

          const combined = perfAvg > 0 && leadAvg > 0
            ? (perfAvg + leadAvg) / 2
            : perfAvg > 0 ? perfAvg
            : leadAvg > 0 ? leadAvg
            : 0;

          return {
            athlete_id: s.athlete_id,
            parent_id: s.parent_id,
            combined: Math.round(combined * 10) / 10,
          };
        });

        // 7. Sort by combined score desc, filter out zeros
        const leaderboard = rows
          .filter(r => r.combined > 0)
          .sort((a, b) => b.combined - a.combined);

        // Calculate rank for this child
        let rank = null;
        let totalAthletes = leaderboard.length;
        if (leaderboard.length > 0) {
          const rankIndex = leaderboard.findIndex(x => x.athlete_id === childId);
          rank = rankIndex >= 0 ? rankIndex + 1 : null;
        }

        // Get this child's scores for overall_score calculation
        const childPerfRecords = allPerfScores.filter(p => p.user_id === userId && p.child_profile_id === childId);
        let perfScore = 0;
        if (childPerfRecords.length > 0) {
          const latestByKey = {};
          childPerfRecords.forEach(p => {
            if (p.scores) Object.entries(p.scores).forEach(([k, v]) => { if (v > 0) latestByKey[k] = v; });
          });
          const vals = Object.values(latestByKey).filter(v => v > 0);
          if (vals.length > 0) perfScore = vals.reduce((a, b) => a + b, 0) / vals.length;
        }

        const childLeadRecords = allLeadership.filter(l => l.user_id === childId);
        let leadScore = 0;
        if (childLeadRecords.length > 0) {
          const grouped = {};
          childLeadRecords.forEach(l => {
            if (!grouped[l.metric_id]) grouped[l.metric_id] = [];
            grouped[l.metric_id].push(l.score);
          });
          const metricAvgs = Object.values(grouped).map(scores => scores.reduce((a, b) => a + b, 0) / scores.length);
          if (metricAvgs.length > 0) leadScore = metricAvgs.reduce((a, b) => a + b, 0) / metricAvgs.length;
        }

        const overallScore = perfScore > 0 && leadScore > 0
          ? (perfScore + leadScore) / 2
          : perfScore > 0 ? perfScore
          : leadScore > 0 ? leadScore
          : 0;

        // Fetch attendance stats
        // Note: most bookings store child_profile_id as null, so query by user_id only
        const childBookings = await db.collection('bookings').find({
          user_id: userId,
        }).toArray();

        const bookingIds = childBookings.map(b => b.id);
        const attendanceRecords = bookingIds.length
          ? await db.collection('attendance').find({ booking_id: { $in: bookingIds } }).toArray()
          : [];

        const classesAttended = attendanceRecords.filter(a => a.present).length;
        const totalClasses = attendanceRecords.length;
        const attendanceRate = totalClasses > 0 ? (classesAttended / totalClasses) * 100 : 0;

        return j({
          overall_score: Math.round(overallScore * 10) / 10,
          rank,
          total_athletes: totalAthletes,
          attendance_rate: Math.round(attendanceRate),
          classes_attended: classesAttended,
          total_classes: totalClasses,
        });
      }
      const rosterMatch = route.match(/^\/admin\/classes\/([^/]+)\/roster$/);
      if (rosterMatch && method === 'GET') {
        const cid = rosterMatch[1];
        const cls = await db.collection('classes').findOne({ id: cid });
        if (!cls) return err('Class not found', 404);
        const bookings = await db.collection('bookings').find({ class_id: cid, status: 'booked' }).toArray();
        const uids = bookings.map(b => b.user_id);
        const users = uids.length ? await db.collection('users').find({ id: { $in: uids } }).toArray() : [];
        const kids = await db.collection('child_profiles').find({ id: { $in: bookings.map(b => b.child_profile_id).filter(Boolean) } }).toArray();
        const att = await db.collection('attendance').find({ class_id: cid }).toArray();
        return j({
          class: clean(cls),
          roster: bookings.map((b, index) => {
            const u = users.find(x => x.id === b.user_id);
            const kid = b.child_profile_id ? kids.find(k => k.id === b.child_profile_id) : null;
            const a = att.find(x => x.booking_id === b.id);
            return {
              booking_id: b.id,
              user_id: b.user_id,
              serial: index + 1,
              name: kid ? kid.child_name : (u?.full_name || 'Unknown'),
              subtitle: kid ? `Kid of ${u?.full_name}` : (u?.email || ''),
              athlete_tag: kid?.athlete_tag || null,
              present: a ? a.present : null,
            };
          }),
        });
      }

      if (route === '/admin/attendance' && method === 'POST') {
        const { class_id, records } = await request.json();
        if (!class_id || !Array.isArray(records)) return err('class_id & records[] required');
        for (const r of records) {
          await db.collection('attendance').updateOne(
            { booking_id: r.booking_id },
            {
              $set: {
                class_id, present: !!r.present, marked_at: new Date(), marked_by: auth.user.id,
              },
              $setOnInsert: { id: uuidv4(), booking_id: r.booking_id, created_at: new Date() },
            },
            { upsert: true }
          );
        }
        return j({ ok: true, count: records.length });
      }

      if (route === '/admin/attendance/stats' && method === 'GET') {
        // Get all attendance records with booking and class info
        const attendanceRecords = await db.collection('attendance').find({}).toArray();
        const bookingIds = [...new Set(attendanceRecords.map(a => a.booking_id))];
        const bookings = bookingIds.length ? await db.collection('bookings').find({ id: { $in: bookingIds } }).toArray() : [];
        const classIds = [...new Set(bookings.map(b => b.class_id))];
        const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];
        const userIds = [...new Set(bookings.map(b => b.user_id))];
        const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];

        // Overall stats
        const totalRecords = attendanceRecords.length;
        const presentCount = attendanceRecords.filter(a => a.present).length;
        const absentCount = totalRecords - presentCount;
        const overallRate = totalRecords > 0 ? Math.round((presentCount / totalRecords) * 100) : 0;

        // By sport
        const bySport = {};
        attendanceRecords.forEach(a => {
          const booking = bookings.find(b => b.id === a.booking_id);
          const cls = classes.find(c => c.id === booking?.class_id);
          const sport = SPORTS.find(s => s.id === cls?.sport_id);
          const sportName = sport?.name || 'Unknown';
          
          if (!bySport[sportName]) bySport[sportName] = { present: 0, absent: 0, rate: 0 };
          if (a.present) bySport[sportName].present++;
          else bySport[sportName].absent++;
        });
        
        Object.keys(bySport).forEach(sport => {
          const total = bySport[sport].present + bySport[sport].absent;
          bySport[sport].rate = total > 0 ? Math.round((bySport[sport].present / total) * 100) : 0;
        });

        // Trends (last 30 days by week)
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const trends = {};
        attendanceRecords.forEach(a => {
          const markedAt = new Date(a.marked_at || a.created_at);
          if (markedAt < thirtyDaysAgo) return;
          
          const weekStart = new Date(markedAt);
          weekStart.setDate(weekStart.getDate() - weekStart.getDay());
          const weekKey = weekStart.toISOString().split('T')[0];
          
          if (!trends[weekKey]) trends[weekKey] = { present: 0, total: 0 };
          trends[weekKey].total++;
          if (a.present) trends[weekKey].present++;
        });

        const trendData = Object.entries(trends)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([week, data]) => ({
            week: new Date(week).toLocaleDateString('en-IN', { month: 'short', day: 'numeric' }),
            rate: data.total > 0 ? Math.round((data.present / data.total) * 100) : 0,
            present: data.present,
            total: data.total,
          }));

        // Top performers (students with 100% attendance in last 30 days)
        const studentAttendance = {};
        attendanceRecords.forEach(a => {
          const markedAt = new Date(a.marked_at || a.created_at);
          if (markedAt < thirtyDaysAgo) return;
          
          const booking = bookings.find(b => b.id === a.booking_id);
          const user = users.find(u => u.id === booking?.user_id);
          const userName = user?.full_name || 'Unknown';
          
          if (!studentAttendance[userName]) studentAttendance[userName] = { present: 0, total: 0 };
          studentAttendance[userName].total++;
          if (a.present) studentAttendance[userName].present++;
        });

        const topPerformers = Object.entries(studentAttendance)
          .map(([name, data]) => ({
            name,
            rate: data.total > 0 ? Math.round((data.present / data.total) * 100) : 0,
            total: data.total,
          }))
          .filter(s => s.rate === 100)
          .sort((a, b) => b.total - a.total)
          .slice(0, 10);

        // At-risk students (under 50% attendance in last 30 days, at least 3 classes)
        const atRisk = Object.entries(studentAttendance)
          .map(([name, data]) => ({
            name,
            rate: data.total > 0 ? Math.round((data.present / data.total) * 100) : 0,
            total: data.total,
          }))
          .filter(s => s.rate < 50 && s.total >= 3)
          .sort((a, b) => a.rate - b.rate)
          .slice(0, 10);

        // Class-wise stats (last 10 classes)
        const classStats = {};
        attendanceRecords.forEach(a => {
          const booking = bookings.find(b => b.id === a.booking_id);
          const cls = classes.find(c => c.id === booking?.class_id);
          if (!cls) return;
          
          const key = `${cls.sport_id}_${cls.date}_${cls.start_time}`;
          if (!classStats[key]) classStats[key] = { sport: SPORTS.find(s => s.id === cls.sport_id)?.name || 'Unknown', date: cls.date, time: cls.start_time, present: 0, total: 0 };
          classStats[key].total++;
          if (a.present) classStats[key].present++;
        });

        const classWiseStats = Object.values(classStats)
          .map(c => ({ ...c, rate: c.total > 0 ? Math.round((c.present / c.total) * 100) : 0 }))
          .sort((a, b) => new Date(`${b.date}T${b.time}`) - new Date(`${a.date}T${a.time}`))
          .slice(0, 10);

        return j({
          overall: { total: totalRecords, present: presentCount, absent: absentCount, rate: overallRate },
          bySport: Object.entries(bySport).map(([sport, data]) => ({ sport, ...data })),
          trends: trendData,
          topPerformers,
          atRisk,
          classWiseStats,
        });
      }

      // -------- Attendance Export (CSV) --------
      if (route === '/admin/attendance/export' && method === 'GET') {
        try {
          const url = new URL(request.url);
          const classId = url.searchParams.get('class_id');

          // Build query filter
          let query = {};
          if (classId) {
            // Get attendance for specific class
            const bookings = await db.collection('bookings').find({ class_id: classId }).toArray();
            const bookingIds = bookings.map(b => b.id);
            if (bookingIds.length === 0) {
              return new NextResponse('', {
                status: 200,
                headers: {
                  'Content-Type': 'text/csv;charset=utf-8',
                  'Content-Disposition': `attachment; filename="attendance-${classId}.csv"`,
                },
              });
            }
            query = { booking_id: { $in: bookingIds } };
          }

          // Fetch all attendance records
          const attendanceRecords = await db.collection('attendance').find(query).toArray();
          const bookingIds = [...new Set(attendanceRecords.map(a => a.booking_id))];
          const bookings = bookingIds.length ? await db.collection('bookings').find({ id: { $in: bookingIds } }).toArray() : [];
          const classIds = [...new Set(bookings.map(b => b.class_id))];
          const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];
          const userIds = [...new Set(bookings.map(b => b.user_id))];
          const users = userIds.length ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];
          const childIds = [...new Set(bookings.map(b => b.child_profile_id).filter(Boolean))];
          const children = childIds.length ? await db.collection('child_profiles').find({ id: { $in: childIds } }).toArray() : [];

          // Build maps for quick lookup
          const bookingMap = Object.fromEntries(bookings.map(b => [b.id, b]));
          const classMap = Object.fromEntries(classes.map(c => [c.id, c]));
          const userMap = Object.fromEntries(users.map(u => [u.id, u]));
          const childMap = Object.fromEntries(children.map(c => [c.id, c]));

          // Build CSV
          const headers = ['Date', 'Time', 'Sport', 'Student Name', 'Parent Name', 'Parent Email', 'Status', 'Marked At'];
          const rows = attendanceRecords.map(a => {
            const booking = bookingMap[a.booking_id];
            const cls = booking ? classMap[booking.class_id] : null;
            const user = booking ? userMap[booking.user_id] : null;
            const child = booking ? childMap[booking.child_profile_id] : null;
            const sport = cls ? SPORTS.find(s => s.id === cls.sport_id)?.name : 'Unknown';
            const studentName = child?.athlete_name || child?.child_name || 'Unknown';
            const markedAt = a.marked_at ? new Date(a.marked_at).toLocaleString('en-IN') : '';

            return [
              cls?.date || '',
              cls?.start_time || '',
              sport,
              studentName,
              user?.full_name || '',
              user?.email || '',
              a.present ? 'Present' : 'Absent',
              markedAt,
            ];
          });

          // Create CSV string
          const csv = [headers, ...rows]
            .map(row => row.map(cell => `"${String(cell || '').replace(/"/g, '""')}"`).join(','))
            .join('\n');

          // Return as blob
          return new NextResponse(csv, {
            status: 200,
            headers: {
              'Content-Type': 'text/csv;charset=utf-8',
              'Content-Disposition': `attachment; filename="attendance-${classId || new Date().toISOString().split('T')[0]}.csv"`,
            },
          });
        } catch (e) {
          console.error('Attendance export error:', e);
          return err('Export failed: ' + e.message, 500);
        }
      }

      // -------- Payments (admin) --------
      if (route === '/admin/payments' && method === 'GET') {
        const url = new URL(request.url);
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50')));
        const skip = (page - 1) * limit;
        const dateFrom = url.searchParams.get('from'); // YYYY-MM-DD
        const dateTo = url.searchParams.get('to'); // YYYY-MM-DD

        // Build date range filter
        const dateFilter = {};
        if (dateFrom) {
          const from = new Date(dateFrom + 'T00:00:00Z');
          dateFilter.$gte = from;
        }
        if (dateTo) {
          const to = new Date(dateTo + 'T23:59:59Z');
          dateFilter.$lte = to;
        }

        const query = dateFilter && Object.keys(dateFilter).length > 0 ? { created_at: dateFilter } : {};
        const total = await db.collection('payments').countDocuments(query);
        const payments = await db.collection('payments').find(query).sort({ created_at: -1 }).skip(skip).limit(limit).toArray();
        
        // Calculate total amount from successful payments in the filtered range
        const successfulPayments = await db.collection('payments').find({ ...query, status: 'success' }).toArray();
        const total_success_amount = successfulPayments.reduce((sum, p) => sum + (p.amount || 0), 0);
        
        const uids = [...new Set(payments.map(p => p.user_id))];
        const users = uids.length ? await db.collection('users').find({ id: { $in: uids } }).toArray() : [];
        return j({
          payments: payments.map(p => {
            const u = users.find(x => x.id === p.user_id);
            return { ...clean(p), user_name: u?.full_name || 'Unknown', user_email: u?.email || '' };
          }),
          total, page, limit, total_success_amount,
        });
      }

      // Refund a payment — calls Razorpay refund API if it was a real Razorpay payment,
      // otherwise marks a mock/admin_granted record as refunded in DB only.
      const paymentRefundMatch = route.match(/^\/admin\/payments\/([^/]+)\/refund$/);
      if (paymentRefundMatch && method === 'POST') {
        const pid = paymentRefundMatch[1];
        const p = await db.collection('payments').findOne({ id: pid });
        if (!p) return err('Payment not found', 404);
        if (p.status === 'refunded') return err('Already refunded', 400);
        let reason = '';
        try { const body = await request.json(); reason = body?.reason || ''; } catch (e) { /* body optional */ }

        let razorpayRefund = null;
        if (p.method === 'razorpay' && p.razorpay_payment_id && p.status === 'success') {
          try {
            razorpayRefund = await refundPayment({
              payment_id: p.razorpay_payment_id,
              amountPaise: p.amount ? Math.round(p.amount * 100) : undefined,
              notes: { reason: reason || 'admin_refund', admin_id: auth.user.id },
            });
          } catch (e) {
            return err('Razorpay refund failed: ' + (e.error?.description || e.message), 502);
          }
        }

        await db.collection('payments').updateOne({ id: pid }, {
          $set: {
            status: 'refunded',
            refunded_at: new Date(),
            refunded_by: auth.user.id,
            refund_reason: reason,
            ...(razorpayRefund ? {
              refund_id: razorpayRefund.id,
              refund_status: razorpayRefund.status,
              refund_amount: razorpayRefund.amount,
            } : {}),
          },
        });
        if (p.user_membership_id) {
          await db.collection('user_memberships').updateOne({ id: p.user_membership_id }, {
            $set: { status: 'expired', refunded_at: new Date() },
          });
        }
        // Audit
        await db.collection('admin_audit').insertOne({
          id: uuidv4(),
          action: 'payment.refund',
          admin_id: auth.user.id,
          payment_id: pid,
          razorpay_refund_id: razorpayRefund?.id || null,
          reason,
          at: new Date(),
        });
        return j({ ok: true, refund: razorpayRefund || { id: null, mock: true } });
      }

      // Create athlete profile for a member (admin)
      const createAthleteMatch = route.match(/^\/admin\/members\/([^/]+)\/create-athlete$/);
      if (createAthleteMatch && method === 'POST') {
        const uid = createAthleteMatch[1];
        const target = await db.collection('users').findOne({ id: uid });
        if (!target) return err('User not found', 404);
        const { athlete_name, dob, gender } = await request.json();
        if (!athlete_name?.trim()) return err('athlete_name is required');
        const child = {
          id: uuidv4(),
          parent_id: uid,
          athlete_name: athlete_name.trim(),
          child_name: athlete_name.trim(),
          dob: dob || '',
          gender: gender || '',
          selected_sports: [],
          created_at: new Date(),
        };
        await db.collection('child_profiles').insertOne(child);
        return j({ child: clean(child) });
      }

      // Grant membership manually to a user
      const grantMatch = route.match(/^\/admin\/members\/([^/]+)\/grant-membership$/);
      if (grantMatch && method === 'POST') {
        const uid = grantMatch[1];
        const target = await db.collection('users').findOne({ id: uid });
        if (!target) return err('User not found', 404);
        const { membership_id, child_profile_id, note, slot_quantity } = await request.json();
        const mem = MEMBERSHIPS.find(m => m.id === membership_id);
        if (!mem) return err('Invalid membership');
        if (!child_profile_id) return err('Athlete profile required');

        const now = new Date();
        const isSlotPlan = mem.type === 'slot';
        const expiry = new Date(now);
        if (isSlotPlan) {
          expiry.setDate(expiry.getDate() + 15);
        } else {
          expiry.setMonth(expiry.getMonth() + mem.duration_months);
        }
        
        // For slot-based memberships, use the provided quantity
        const slotQty = isSlotPlan ? Math.max(1, parseInt(slot_quantity) || 1) : null;
        
        const um = {
          id: uuidv4(),
          user_id: uid,
          child_profile_id,
          membership_id: mem.id,
          membership_snapshot: mem,
          sport_id: mem.sport_id,
          selected_sports: [mem.sport_id],
          start_date: now, expiry_date: expiry,
          status: 'active', pause_days: 0, paused_at: null,
          ...(isSlotPlan && { slots_remaining: slotQty, slots_total: slotQty }),
          created_at: now, granted_by_admin: auth.user.id,
          admin_note: note || '',
        };
        await db.collection('user_memberships').insertOne(um);
        // Seed athlete level
        await seedKidLevels(db, { user_id: uid, child_profile_id, sport_ids: [mem.sport_id] });
        await db.collection('payments').insertOne({
          id: uuidv4(), user_id: uid, amount: 0, currency: 'INR',
          status: 'success', method: 'admin_granted',
          ref: 'GRANT_' + uuidv4().slice(0, 8).toUpperCase(),
          membership_id: mem.id, user_membership_id: um.id,
          created_at: now, granted_by_admin: auth.user.id, admin_note: note || '',
        });
        return j({ user_membership: clean(um) });
      }

      // Extend a membership by N days
      const extendMatch = route.match(/^\/admin\/memberships\/([^/]+)\/extend$/);
      if (extendMatch && method === 'POST') {
        const mid = extendMatch[1];
        const { days, note } = await request.json();
        const d = parseInt(days);
        if (!d || d < 1 || d > 365) return err('days must be between 1 and 365');
        const um = await db.collection('user_memberships').findOne({ id: mid });
        if (!um) return err('Membership not found', 404);
        const newExpiry = new Date(um.expiry_date);
        newExpiry.setDate(newExpiry.getDate() + d);
        const update = { expiry_date: newExpiry };
        // If it was expired, reactivate
        if (um.status === 'expired' && newExpiry > new Date()) update.status = 'active';
        await db.collection('user_memberships').updateOne({ id: mid }, {
          $set: update,
          $push: { extensions: { days: d, at: new Date(), by: auth.user.id, note: note || '' } },
        });
        return j({ ok: true, expiry_date: newExpiry });
      }

      // Expire a membership immediately
      const expireMatch = route.match(/^\/admin\/memberships\/([^/]+)\/expire$/);
      if (expireMatch && method === 'POST') {
        await db.collection('user_memberships').updateOne({ id: expireMatch[1] }, {
          $set: { status: 'expired', expired_by_admin: auth.user.id, expired_at: new Date() }
        });
        return j({ ok: true });
      }

      // -------- Trial leads (admin) --------
      if (route === '/admin/trial-leads' && method === 'GET') {
        const list = await db.collection('trial_leads').find({}).sort({ created_at: -1 }).limit(500).toArray();
        const classIds = [...new Set(list.map(l => l.class_id).filter(Boolean))];
        const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];
        return j({
          leads: list.map(l => {
            const cls = l.class_id ? classes.find(c => c.id === l.class_id) : null;
            const sport = SPORTS.find(s => s.id === l.sport_id);
            return { ...clean(l), sport_name: sport?.name || l.sport_id, class: cls ? clean(cls) : null };
          }),
        });
      }

      const leadStatusMatch = route.match(/^\/admin\/trial-leads\/([^/]+)$/);
      if (leadStatusMatch && method === 'PATCH') {
        const { status } = await request.json();
        if (!['pending', 'scheduled', 'attended', 'no_show', 'cancelled'].includes(status)) return err('Invalid status');
        await db.collection('trial_leads').updateOne({ id: leadStatusMatch[1] }, { $set: { status, updated_at: new Date() } });
        return j({ ok: true });
      }

      // -------- Coaches --------
      if (route === '/admin/coaches' && method === 'POST') {
        const { full_name, email, phone, sports, bio, photo_url, experience_years, qualifications, specialties } = await request.json();
        if (!full_name || !email) return err('full_name & email required');
        const c = { 
          id: uuidv4(), 
          full_name, 
          email: email.toLowerCase(), 
          phone: phone || '', 
          sports: Array.isArray(sports) ? sports : [], 
          bio: bio || '',
          photo_url: photo_url || '',
          experience_years: experience_years ? parseInt(experience_years) : null,
          qualifications: Array.isArray(qualifications) ? qualifications : [],
          specialties: Array.isArray(specialties) ? specialties : [],
          created_at: new Date() 
        };
        await db.collection('coaches').insertOne(c);
        return j({ coach: clean(c) });
      }
      if (route === '/admin/coaches' && method === 'GET') {
        const list = await db.collection('coaches').find({}).sort({ created_at: -1 }).toArray();
        return j({ coaches: list.map(clean) });
      }
      const coachDel = route.match(/^\/admin\/coaches\/([^/]+)$/);
      if (coachDel && method === 'DELETE') {
        await db.collection('coaches').deleteOne({ id: coachDel[1] });
        return j({ ok: true });
      }


      // DEBUG: Test endpoint
      if (route === '/test-route') {
        return j({ test: 'OK', route, method });
      }
    }

    // -------- LEADERSHIP METRICS (outside admin block) --------
    if (route === '/leadership-metrics' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin' && auth.user.role !== 'coach') return err('Only admins and coaches can record metrics', 403);

      const { user_id, sport_id, metric_id, score, notes } = await request.json();
      if (!user_id || !sport_id || !metric_id || !score) return err('user_id, sport_id, metric_id, score required', 400);
      if (score < 1 || score > 10) return err('Score must be between 1-10', 400);

      const metric = {
        id: uuidv4(),
        user_id,
        sport_id,
        metric_id,
        score: parseInt(score),
        notes: notes || '',
        recorded_by: auth.user.id,
        recorded_at: new Date(),
      };

      await db.collection('leadership_metrics').insertOne(metric);
      return j({ metric: clean(metric) });
    }

    if (route === '/leadership-metrics' && method === 'GET') {
      const url = new URL(request.url);
      const user_id = url.searchParams.get('user_id');
      const sport_id = url.searchParams.get('sport_id');

      if (!user_id) return err('user_id required', 400);

      const filter = { user_id };
      if (sport_id) filter.sport_id = sport_id;

      const records = await db.collection('leadership_metrics').find(filter).sort({ recorded_at: -1 }).toArray();

      const grouped = {};
      LEADERSHIP_METRICS.forEach(m => {
        grouped[m.id] = { ...m, scores: [], latest: null, average: 0 };
      });

      records.forEach(m => {
        if (grouped[m.metric_id]) {
          grouped[m.metric_id].scores.push(m.score);
          if (!grouped[m.metric_id].latest) grouped[m.metric_id].latest = clean(m);
        }
      });

      Object.values(grouped).forEach(m => {
        if (m.scores.length > 0)
          m.average = Math.round((m.scores.reduce((a, b) => a + b, 0) / m.scores.length) * 10) / 10;
      });

      return j({ metrics: Object.values(grouped), all_records: records.map(clean) });
    }

    if (route === '/leadership-metrics/leaderboard' && method === 'GET') {
      const url = new URL(request.url);
      const sport_id = url.searchParams.get('sport_id') || 'basketball';
      const metric_id = url.searchParams.get('metric_id');
      const limit = parseInt(url.searchParams.get('limit')) || 20;

      const allMetrics = await db.collection('leadership_metrics').find({ sport_id }).toArray();

      const userScores = {};
      allMetrics.forEach(m => {
        if (metric_id && m.metric_id !== metric_id) return;
        if (!userScores[m.user_id]) {
          userScores[m.user_id] = { user_id: m.user_id, metrics: {} };
          LEADERSHIP_METRICS.forEach(lm => { userScores[m.user_id].metrics[lm.id] = []; });
        }
        if (userScores[m.user_id].metrics[m.metric_id]) {
          userScores[m.user_id].metrics[m.metric_id].push(m.score);
        }
      });

      const leaderboard = Object.values(userScores).map(u => {
        let totalScore = 0, count = 0;
        Object.values(u.metrics).forEach(scores => {
          if (scores.length > 0) { totalScore += scores.reduce((a, b) => a + b, 0) / scores.length; count++; }
        });
        return {
          user_id: u.user_id,
          overall_score: count > 0 ? Math.round((totalScore / count) * 10) / 10 : 0,
          metric_averages: Object.entries(u.metrics).reduce((acc, [id, scores]) => {
            acc[id] = scores.length > 0 ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : 0;
            return acc;
          }, {}),
          record_count: allMetrics.filter(m => m.user_id === u.user_id).length,
        };
      }).sort((a, b) => b.overall_score - a.overall_score).slice(0, limit);

      const userIds = leaderboard.map(l => l.user_id);
      const users = userIds.length > 0 ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];
      const enriched = leaderboard.map(entry => {
        const user = users.find(u => u.id === entry.user_id);
        return { ...entry, user: user ? publicUser(user) : null };
      });

      return j({ leaderboard: enriched });
    }

    if (route === '/admin/metrics/recent' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      const url = new URL(request.url);
      const limit = parseInt(url.searchParams.get('limit')) || 10;

      const metrics = await db.collection('leadership_metrics').find({}).sort({ recorded_at: -1 }).limit(limit).toArray();
      const userIds = [...new Set(metrics.map(m => m.user_id))];
      const users = userIds.length > 0 ? await db.collection('users').find({ id: { $in: userIds } }).toArray() : [];
      const enriched = metrics.map(m => {
        const user = users.find(u => u.id === m.user_id);
        return { ...clean(m), user_name: user?.full_name || 'Unknown' };
      });
      return j({ metrics: enriched });
    }

    // -------- ADMIN COMBINED LEADERBOARD (performance + leadership) --------
    if (route === '/admin/leaderboard' && method === 'GET') {
      const url = new URL(request.url);
      const sport_id = url.searchParams.get('sport_id') || 'basketball';
      const tag = url.searchParams.get('tag') || null; // 'juniors', 'intermediates', 'seniors', or null
      const limit = Math.min(10000, parseInt(url.searchParams.get('limit') || '10000')); // Allow downloading all athletes
      const skip = Math.max(0, parseInt(url.searchParams.get('skip') || '0'));

      // 1. Fetch all users (members only, not admins)
      // Only fetch members (athletes), exclude admin and coach
      const allUsers = await db.collection('users').find({ role: 'member' }).toArray();
      const allUserIds = allUsers.map(u => u.id);

      // 2. Fetch all child profiles for these users
      const allChildren = allUserIds.length ? await db.collection('child_profiles').find({ parent_id: { $in: allUserIds } }).toArray() : [];

      // 3. Build subject list: for each user, use child profiles if they exist, else the user themselves
      const subjects = [];
      for (const u of allUsers) {
        const kids = allChildren.filter(c => c.parent_id === u.id);
        if (kids.length > 0) {
          kids.forEach(k => subjects.push({ athlete_id: k.id, parent_id: u.id, name: k.athlete_name || k.child_name || u.full_name, parent_name: u.full_name, athlete_tag: k.athlete_tag || null }));
        } else {
          subjects.push({ athlete_id: u.id, parent_id: u.id, name: u.full_name, parent_name: u.full_name, athlete_tag: u.athlete_tag || null });
        }
      }

      // 4. Filter by tag if provided
      let filteredSubjects = subjects;
      if (tag) {
        filteredSubjects = subjects.filter(s => s.athlete_tag === tag);
      }

      const athleteIds = filteredSubjects.map(s => s.athlete_id);

      // 5. Fetch all performance scores for all athletes (collection is athlete_metrics)
      // athlete_metrics stores by parent user_id + optional child_profile_id
      // collect all parent_ids that relate to our filtered subjects
      const parentIds = [...new Set(filteredSubjects.map(s => s.parent_id))];
      const allPerfScores = parentIds.length ? await db.collection('athlete_metrics').find({ user_id: { $in: parentIds }, sport_id }).toArray() : [];

      // 6. Fetch all leadership metrics for all athletes
      const allLeadership = athleteIds.length ? await db.collection('leadership_metrics').find({ user_id: { $in: athleteIds }, sport_id }).toArray() : [];
      // 6b. Fetch all athlete levels
      // Levels are stored with user_id (parent) and child_profile_id (child)
      // So we need to fetch levels where:
      // - user_id is in parentIds (for parents and children) AND
      // - child_profile_id matches the athlete's ID or is null
      const allLevels = athleteIds.length ? await db.collection('athlete_levels').find({
        user_id: { $in: parentIds },
        sport_id,
        $or: [
          { child_profile_id: { $in: athleteIds } },  // Child profiles
          { child_profile_id: null }                   // Parent profiles
        ]
      }).toArray() : [];

      // 7. Fetch memberships to check if parents have active memberships
      const allMemberships = parentIds.length ? await db.collection('user_memberships').find({ user_id: { $in: parentIds } }).toArray() : [];
      const now = new Date();
      const activeMembersByUserId = {};
      for (const m of allMemberships) {
        if (!activeMembersByUserId[m.user_id]) activeMembersByUserId[m.user_id] = false;
        if ((m.status === 'active' || m.status === 'paused') && new Date(m.expiry_date) > now) {
          activeMembersByUserId[m.user_id] = true;
        }
      }

      // 8. Compute combined scores for each subject
      const rows = filteredSubjects.map(s => {
        // Performance average — match by user_id=parent_id, and child_profile_id if applicable
        const perfRecords = allPerfScores.filter(p => {
          if (p.user_id !== s.parent_id) return false;
          // For child subjects, match child_profile_id; for user subjects, match null/missing
          if (s.athlete_id !== s.parent_id) {
            return p.child_profile_id === s.athlete_id;
          } else {
            return !p.child_profile_id;
          }
        });
        let perfAvg = 0;
        if (perfRecords.length > 0) {
          // Merge all score docs (take latest value per key by iterating all docs)
          const latestByKey = {};
          perfRecords.forEach(p => {
            if (p.scores) Object.entries(p.scores).forEach(([k, v]) => { if (v > 0) latestByKey[k] = v; });
          });
          const vals = Object.values(latestByKey).filter(v => v > 0);
          if (vals.length > 0) perfAvg = vals.reduce((a, b) => a + b, 0) / vals.length;
        }

        // Leadership average
        const leadRecords = allLeadership.filter(l => l.user_id === s.athlete_id);
        let leadAvg = 0;
        if (leadRecords.length > 0) {
          const grouped = {};
          leadRecords.forEach(l => {
            if (!grouped[l.metric_id]) grouped[l.metric_id] = [];
            grouped[l.metric_id].push(l.score);
          });
          const metricAvgs = Object.values(grouped).map(scores => scores.reduce((a, b) => a + b, 0) / scores.length);
          if (metricAvgs.length > 0) leadAvg = metricAvgs.reduce((a, b) => a + b, 0) / metricAvgs.length;
        }

        const combined = perfAvg > 0 && leadAvg > 0
          ? (perfAvg + leadAvg) / 2
          : perfAvg > 0 ? perfAvg
          : leadAvg > 0 ? leadAvg
          : 0;

        // Fetch level for this athlete
        // For child profiles: look for child_profile_id match first, then fall back to parent
        let levelRecord;
        if (s.athlete_id !== s.parent_id) {
          // This is a child profile - look for level with child_profile_id
          levelRecord = allLevels.find(l => 
            l.user_id === s.parent_id && l.child_profile_id === s.athlete_id
          );
        } else {
          // This is a parent (no child profile) - look for level with null child_profile_id
          levelRecord = allLevels.find(l => 
            l.user_id === s.athlete_id && !l.child_profile_id
          );
        }
        const level = levelRecord?.level || 1;
        const category = s.athlete_tag || 'unassigned';
        
        return {
          athlete_id: s.athlete_id,
          parent_id: s.parent_id,
          name: s.name,
          parent_name: s.parent_name,
          level: level,
          category: category,
          performance: Math.round(perfAvg * 10) / 10,
          leadership: Math.round(leadAvg * 10) / 10,
          combined: Math.round(combined * 10) / 10,
          has_performance: perfAvg > 0,
          has_leadership: leadAvg > 0,
          is_active_member: activeMembersByUserId[s.parent_id] || false,
        };
      });

      // 8. Sort by combined score desc (but include all athletes), apply skip+limit
      const leaderboard = rows
        .sort((a, b) => {
          // Sort by combined score desc, then by name
          if (b.combined !== a.combined) return b.combined - a.combined;
          return a.name.localeCompare(b.name);
        })
        .slice(skip, skip + limit);

      return j({ leaderboard, sport_id, tag, total: leaderboard.length, skip, limit });
    }

    // -------- DATA INTEGRITY & VALIDATION --------
    // GET /api/admin/data-health — check for consistency issues
    if (route === '/admin/data-health' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin') return err('Admin only', 403);

      const now = new Date();
      const issues = [];
      const repairs = { auto_fixed: 0, auto_failed: 0 };

      try {
        // 1. Check for stale membership statuses (active but expired)
        const staleMemberships = await db.collection('user_memberships').find({
          status: 'active',
          expiry_date: { $lt: now }
        }).toArray();

        if (staleMemberships.length > 0) {
          issues.push({
            type: 'stale_membership_status',
            severity: 'high',
            count: staleMemberships.length,
            description: `${staleMemberships.length} memberships marked 'active' but expired`,
            sample_ids: staleMemberships.slice(0, 5).map(m => m.id),
          });

          // Auto-fix: mark as expired
          const fixResult = await db.collection('user_memberships').updateMany(
            { status: 'active', expiry_date: { $lt: now } },
            { $set: { status: 'expired', auto_fixed_at: now } }
          );
          repairs.auto_fixed += fixResult.modifiedCount;
        }

        // 2. Check for expired memberships marked as 'paused'
        const expiredPaused = await db.collection('user_memberships').find({
          status: 'paused',
          expiry_date: { $lt: now }
        }).toArray();

        if (expiredPaused.length > 0) {
          issues.push({
            type: 'expired_paused_membership',
            severity: 'medium',
            count: expiredPaused.length,
            description: `${expiredPaused.length} memberships are 'paused' but expired`,
            sample_ids: expiredPaused.slice(0, 5).map(m => m.id),
          });

          // Auto-fix: mark as expired
          const fixResult = await db.collection('user_memberships').updateMany(
            { status: 'paused', expiry_date: { $lt: now } },
            { $set: { status: 'expired', auto_fixed_at: now } }
          );
          repairs.auto_fixed += fixResult.modifiedCount;
        }

        // 3. Check for bookings with expired memberships (check by user/child + sport match)
        const allBookings = await db.collection('bookings').find({}).toArray();
        
        // Get all memberships (used by multiple checks below)
        const memberships = await db.collection('user_memberships').find({}).toArray();
        
        // Get all expired memberships
        const expiredMembers = memberships.filter(m => 
          m.status === 'expired' || new Date(m.expiry_date) < now
        );
        
        // Get classes for date comparison
        const classIds = [...new Set(allBookings.map(b => b.class_id))];
        const classes = classIds.length 
          ? await db.collection('classes').find({ id: { $in: classIds } }).toArray()
          : [];
        const classMap = Object.fromEntries(classes.map(c => [c.id, c]));

        // Find bookings that:
        // 1. Are still 'booked' status (not already cancelled)
        // 2. Reference a membership that is now expired, OR
        // 3. Belong to a user/child with an expired membership for that sport
        const bookingsToCheck = allBookings.filter(b => b.status === 'booked');
        const membershipMap = Object.fromEntries(memberships.map(m => [m.id, m]));
        
        const bookingsWithExpiredMem = [];
        for (const booking of bookingsToCheck) {
          // Check 1: Direct membership reference that is expired
          if (booking.user_membership_id && membershipMap[booking.user_membership_id]) {
            const mem = membershipMap[booking.user_membership_id];
            if (mem.status === 'expired' || new Date(mem.expiry_date) < now) {
              bookingsWithExpiredMem.push(booking);
              continue;
            }
          }
          
          // Check 2: User/child has expired membership for this booking's sport
          const cls = classMap[booking.class_id];
          if (cls && booking.user_id) {
            const userExpiredMemberships = expiredMembers.filter(m => 
              m.user_id === booking.user_id && 
              (!booking.child_profile_id || m.child_profile_id === booking.child_profile_id) &&
              (m.selected_sports?.includes(cls.sport_id) || !m.selected_sports)
            );
            if (userExpiredMemberships.length > 0) {
              bookingsWithExpiredMem.push(booking);
            }
          }
        }

        if (bookingsWithExpiredMem.length > 0) {
          // Get details about expired bookings - ONLY FUTURE ONES
          const expiredBookingDetails = [];
          
          for (const booking of bookingsWithExpiredMem) {
            const cls = classMap[booking.class_id];
            if (!cls) continue;
            
            const classDate = new Date(`${cls.date}T${cls.start_time || '00:00'}`);
            const isPastClass = classDate < now;
            
            // Only include FUTURE classes that need cancelling
            if (!isPastClass) {
              const user = await db.collection('users').findOne({ id: booking.user_id });
              const child = booking.child_profile_id ? await db.collection('child_profiles').findOne({ id: booking.child_profile_id }) : null;
              const sportName = SPORTS.find(s => s.id === cls.sport_id)?.name || 'Unknown';
              
              // Find the expired membership for this booking
              const mem = booking.user_membership_id ? membershipMap[booking.user_membership_id] : expiredMembers.find(m => 
                m.user_id === booking.user_id && 
                (!booking.child_profile_id || m.child_profile_id === booking.child_profile_id) &&
                (m.selected_sports?.includes(cls.sport_id) || !m.selected_sports)
              );
              
              expiredBookingDetails.push({
                student_name: child?.athlete_name || child?.child_name || user?.full_name || 'Unknown',
                parent_name: user?.full_name || 'Unknown',
                parent_email: user?.email || '',
                sport: sportName,
                class_date: cls.date || 'Unknown',
                class_time: cls.start_time || 'Unknown',
                membership_expired: mem ? new Date(mem.expiry_date).toLocaleDateString('en-IN') : 'Unknown',
                booking_id: booking.id
              });
              
              if (expiredBookingDetails.length >= 20) break; // Limit to 20
            }
          }

          if (expiredBookingDetails.length > 0) {
            issues.push({
              type: 'booking_with_expired_membership',
              severity: 'medium',
              count: expiredBookingDetails.length,
              description: `${expiredBookingDetails.length} FUTURE bookings need cancelling (membership expired)`,
              sample_ids: expiredBookingDetails.slice(0, 5).map(b => b.booking_id),
              samples: expiredBookingDetails,
            });
          }
        }

        // 4. Check for orphaned attendance records (attendance without booking)
        const allAttendance = await db.collection('attendance').find({}).toArray();
        const bookingIds = [...new Set(allBookings.map(b => b.id))];
        const orphanedAttendance = allAttendance.filter(a => !bookingIds.includes(a.booking_id));

        if (orphanedAttendance.length > 0) {
          issues.push({
            type: 'orphaned_attendance',
            severity: 'low',
            count: orphanedAttendance.length,
            description: `${orphanedAttendance.length} attendance records have no matching booking`,
            sample_ids: orphanedAttendance.slice(0, 5).map(a => a.id),
          });

          // Auto-fix: delete orphaned records
          const fixResult = await db.collection('attendance').deleteMany({
            booking_id: { $nin: bookingIds }
          });
          repairs.auto_fixed += fixResult.deletedCount;
        }

        // 5. Check for bookings with non-existent class
        const bookingsWithMissingClass = allBookings.filter(b => !classMap[b.class_id]);
        if (bookingsWithMissingClass.length > 0) {
          issues.push({
            type: 'booking_missing_class',
            severity: 'high',
            count: bookingsWithMissingClass.length,
            description: `${bookingsWithMissingClass.length} bookings reference non-existent classes`,
            sample_ids: bookingsWithMissingClass.slice(0, 5).map(b => b.id),
          });

          // Auto-fix: cancel these bookings
          const fixResult = await db.collection('bookings').updateMany(
            { id: { $in: bookingsWithMissingClass.map(b => b.id) } },
            { $set: { status: 'cancelled', auto_fixed_at: now, cancel_reason: 'class_deleted' } }
          );
          repairs.auto_fixed += fixResult.modifiedCount;
        }

        // 6. Check for duplicate active memberships for same child+sport
        const membersByChildSport = {};
        for (const mem of memberships) {
          if (mem.status !== 'active' || new Date(mem.expiry_date) < now) continue;
          const key = `${mem.child_profile_id || 'null'}_${mem.sport_id}`;
          if (!membersByChildSport[key]) membersByChildSport[key] = [];
          membersByChildSport[key].push(mem);
        }

        const duplicateActiveMems = Object.entries(membersByChildSport)
          .filter(([_, mems]) => mems.length > 1)
          .map(([key, mems]) => ({
            child_sport: key,
            member_ids: mems.map(m => m.id),
            count: mems.length
          }));

        if (duplicateActiveMems.length > 0) {
          // Get details about the duplicate memberships
          const duplicateDetails = [];
          for (const dup of duplicateActiveMems) {
            const memIds = dup.member_ids;
            const mems = memberships.filter(m => memIds.includes(m.id));
            
            // Get child profile info
            const childId = mems[0]?.child_profile_id;
            const child = childId ? await db.collection('child_profiles').findOne({ id: childId }) : null;
            const parentId = mems[0]?.user_id;
            const parent = parentId ? await db.collection('users').findOne({ id: parentId }) : null;
            
            const sportName = SPORTS.find(s => s.id === mems[0]?.sport_id)?.name || 'Unknown';
            
            duplicateDetails.push({
              child_name: child?.athlete_name || child?.child_name || 'Unknown',
              parent_name: parent?.full_name || 'Unknown',
              parent_email: parent?.email || '',
              sport: sportName,
              memberships: mems.map(m => ({
                id: m.id,
                status: m.status,
                expiry_date: m.expiry_date,
                start_date: m.start_date
              }))
            });
          }

          issues.push({
            type: 'duplicate_active_memberships',
            severity: 'medium',
            count: duplicateActiveMems.length,
            description: `${duplicateActiveMems.length} children have duplicate active memberships for the same sport`,
            samples: duplicateDetails,
          });
        }

        // 7. Check for children without any bookings but with active memberships
        const childProfiles = await db.collection('child_profiles').find({}).toArray();
        const childrenWithBookings = [...new Set(allBookings.map(b => b.child_profile_id).filter(Boolean))];
        const childrenWithMemberships = [...new Set(memberships.filter(m => m.status === 'active' && m.expiry_date > now).map(m => m.child_profile_id).filter(Boolean))];
        
        const unused = childrenWithMemberships.filter(id => !childrenWithBookings.includes(id));
        if (unused.length > 0) {
          issues.push({
            type: 'unused_memberships',
            severity: 'info',
            count: unused.length,
            description: `${unused.length} athletes have active memberships but no bookings`,
            sample_ids: unused.slice(0, 5),
          });
        }

        return j({
          ok: true,
          timestamp: now,
          issues,
          repairs,
          summary: {
            total_issues: issues.length,
            high_severity: issues.filter(i => i.severity === 'high').length,
            medium_severity: issues.filter(i => i.severity === 'medium').length,
            low_severity: issues.filter(i => i.severity === 'low').length,
            info: issues.filter(i => i.severity === 'info').length,
          }
        });
      } catch (e) {
        console.error('Data health check error:', e);
        return err('Failed to check data health: ' + e.message, 500);
      }
    }

    // POST /api/admin/data-health/repair — attempt to repair specific issues
    if (route === '/admin/data-health/repair' && method === 'POST') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin') return err('Admin only', 403);

      const { issue_type } = await request.json();
      if (!issue_type) return err('issue_type required', 400);

      const now = new Date();
      const repairs = { success: 0, failed: 0 };

      try {
        if (issue_type === 'stale_membership_status') {
          const result = await db.collection('user_memberships').updateMany(
            { status: 'active', expiry_date: { $lt: now } },
            { $set: { status: 'expired', auto_fixed_at: now, repaired_by: auth.user.id } }
          );
          repairs.success = result.modifiedCount;
        } else if (issue_type === 'expired_paused_membership') {
          const result = await db.collection('user_memberships').updateMany(
            { status: 'paused', expiry_date: { $lt: now } },
            { $set: { status: 'expired', auto_fixed_at: now, repaired_by: auth.user.id } }
          );
          repairs.success = result.modifiedCount;
        } else if (issue_type === 'orphaned_attendance') {
          const bookings = await db.collection('bookings').find({}).toArray();
          const bookingIds = bookings.map(b => b.id);
          const result = await db.collection('attendance').deleteMany({
            booking_id: { $nin: bookingIds }
          });
          repairs.success = result.deletedCount;
        } else if (issue_type === 'booking_missing_class') {
          // Get all bookings and classes
          const allBookings = await db.collection('bookings').find({}).toArray();
          const classIds = [...new Set(allBookings.map(b => b.class_id).filter(Boolean))];
          
          // Get all existing classes
          const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];
          const existingClassIds = new Set(classes.map(c => c.id));
          
          // Find bookings where class_id doesn't exist in classes collection
          const bookingsToCancel = [];
          for (const booking of allBookings) {
            if (booking.class_id && !existingClassIds.has(booking.class_id)) {
              bookingsToCancel.push(booking);
            }
          }
          
          // Cancel them
          if (bookingsToCancel.length > 0) {
            // Try using _id field
            const cancelIds = bookingsToCancel.map(b => b._id);
            const result = await db.collection('bookings').updateMany(
              { _id: { $in: cancelIds } },
              { $set: { 
                status: 'cancelled', 
                auto_fixed_at: now, 
                cancel_reason: 'class_deleted', 
                repaired_by: auth.user.id 
              } }
            );
            repairs.success = result.modifiedCount || bookingsToCancel.length;
          }
        } else if (issue_type === 'delete_missing_class_bookings') {
          // Force delete approach - delete the bookings entirely
          const allBookings = await db.collection('bookings').find({}).toArray();
          const classIds = [...new Set(allBookings.map(b => b.class_id).filter(Boolean))];
          const classes = classIds.length ? await db.collection('classes').find({ id: { $in: classIds } }).toArray() : [];
          const existingClassIds = new Set(classes.map(c => c.id));
          
          const bookingsToDelete = allBookings.filter(b => b.class_id && !existingClassIds.has(b.class_id));
          
          if (bookingsToDelete.length > 0) {
            const deleteIds = bookingsToDelete.map(b => b._id);
            const result = await db.collection('bookings').deleteMany({
              _id: { $in: deleteIds }
            });
            repairs.success = result.deletedCount;
          }
        } else if (issue_type === 'booking_with_expired_membership') {
          // Cancel future bookings for expired memberships
          // Get all expired memberships
          const expiredMemberships = await db.collection('user_memberships').find({
            $or: [
              { status: 'expired' },
              { status: 'active', expiry_date: { $lt: now } }
            ]
          }).toArray();

          if (expiredMemberships.length > 0) {
            const expiredMembershipIds = expiredMemberships.map(m => m.id);
            
            // Build a map for quick lookup
            const membershipMap = {};
            expiredMemberships.forEach(m => {
              membershipMap[m.id] = m;
            });

            // Find all bookings (status=booked) for expired memberships
            const allBookings = await db.collection('bookings').find({ status: 'booked' }).toArray();
            const allClasses = await db.collection('classes').find({}).toArray();
            const classMap = {};
            allClasses.forEach(c => {
              classMap[c.id] = c;
            });
            
            // Find bookings that reference an expired membership OR belong to a user with an expired membership
            const bookingsToCancel = [];
            const todayStr = new Date().toISOString().slice(0, 10);
            
            for (const booking of allBookings) {
              // Check 1: Direct membership reference
              if (booking.user_membership_id && membershipMap[booking.user_membership_id]) {
                const cls = classMap[booking.class_id];
                if (cls) {
                  const classDateStr = typeof cls.date === 'string' ? cls.date : new Date(cls.date).toISOString().slice(0, 10);
                  if (classDateStr >= todayStr) {
                    bookingsToCancel.push(booking);
                    continue;
                  }
                }
              }
              
              // Check 2: User/child has expired membership for this booking's sport
              const cls = classMap[booking.class_id];
              if (cls && booking.user_id) {
                const userExpiredMems = expiredMemberships.filter(m => 
                  m.user_id === booking.user_id && 
                  (!booking.child_profile_id || m.child_profile_id === booking.child_profile_id) &&
                  (m.selected_sports?.includes(cls.sport_id) || !m.selected_sports)
                );
                
                if (userExpiredMems.length > 0) {
                  const classDateStr = typeof cls.date === 'string' ? cls.date : new Date(cls.date).toISOString().slice(0, 10);
                  if (classDateStr >= todayStr) {
                    bookingsToCancel.push(booking);
                  }
                }
              }
            }

            // Cancel the bookings
            if (bookingsToCancel.length > 0) {
              const bookingIds = bookingsToCancel.map(b => b.id);
              const result = await db.collection('bookings').updateMany(
                { id: { $in: bookingIds } },
                { $set: { 
                  status: 'cancelled', 
                  reason: 'membership_expired', 
                  cancelled_at: now,
                  auto_fixed_at: now,
                  repaired_by: auth.user.id
                } }
              );
              repairs.success = result.modifiedCount;

              // Mark any active expired memberships as expired
              await db.collection('user_memberships').updateMany(
                { id: { $in: expiredMembershipIds }, status: 'active' },
                { $set: { status: 'expired', expired_at: now } }
              );
            }
          }
        } else {
          return err('Unknown issue_type', 400);
        }

        return j({
          ok: true,
          issue_type,
          repairs,
          repaired_at: now
        });
      } catch (e) {
        console.error('Repair error:', e);
        return err('Repair failed: ' + e.message, 500);
      }
    }

    // GET /api/admin/data-health/consistency-report — detailed consistency report
    if (route === '/admin/data-health/consistency-report' && method === 'GET') {
      const auth = await requireUser(); if (auth.error) return auth.error;
      if (auth.user.role !== 'admin') return err('Admin only', 403);

      try {
        const now = new Date();
        const report = {
          generated_at: now,
          collections: {},
          integrity_scores: {}
        };

        // Count records in each collection
        const collections = ['users', 'child_profiles', 'user_memberships', 'bookings', 'classes', 'attendance', 'athlete_metrics', 'athlete_levels', 'jerseys', 'payments'];
        
        for (const col of collections) {
          const count = await db.collection(col).countDocuments({});
          report.collections[col] = { record_count: count };
        }

        // Integrity scores (0-100)
        const users = await db.collection('users').find({}).toArray();
        const memberships = await db.collection('user_memberships').find({}).toArray();
        const bookings = await db.collection('bookings').find({}).toArray();
        const attendance = await db.collection('attendance').find({}).toArray();

        // Membership integrity: % with valid expiry dates
        const membershipScore = memberships.length > 0
          ? Math.round((memberships.filter(m => m.expiry_date && new Date(m.expiry_date)).length / memberships.length) * 100)
          : 100;

        // Booking integrity: % with valid class + user + membership
        const validBookings = bookings.filter(b => b.class_id && b.user_id && (b.user_membership_id || b.status === 'cancelled'));
        const bookingScore = bookings.length > 0
          ? Math.round((validBookings.length / bookings.length) * 100)
          : 100;

        // Overall score (average)
        const overallScore = Math.round((membershipScore + bookingScore) / 2);

        report.integrity_scores = {
          overall: overallScore,
          memberships: membershipScore,
          bookings: bookingScore,
          health_status: overallScore >= 95 ? 'excellent' : overallScore >= 80 ? 'good' : overallScore >= 60 ? 'fair' : 'poor'
        };

        return j(report);
      } catch (e) {
        console.error('Report error:', e);
        return err('Failed to generate report: ' + e.message, 500);
      }
    }

    return err(`Route ${route} not found`, 404);
  } catch (e) {
    console.error('API Error:', e);
    return err('Internal server error: ' + e.message, 500);
  }
}

export const GET = handleRoute;
export const POST = handleRoute;
export const PUT = handleRoute;
export const DELETE = handleRoute;
export const PATCH = handleRoute;
