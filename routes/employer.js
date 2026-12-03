// EMPLOYER-FACING, AGGREGATE ONLY. Employers see group-level numbers, never
// an individual member's name, measurements, logs or coach conversations
// (MedFit's privacy policy promises this: medfit.health/privacy.html#avva).
// The named roster and per-member drill-down live in routes/staffEngagement.js
// for MedFit staff only. Health averages and insights are withheld when a
// group has fewer than MIN_GROUP_SIZE members, so a small group's averages
// can't be traced back to one person. Don't add per-member fields here.
//
// PRIVACY BOUNDARY: progress photos (the `progress_photos` table,
// routes/photos.js) are private to the member and must never be queried,
// counted, or referenced from anything in this file. An employer may see
// generic engagement entries (a "photo" type shows up in a member's
// engagement count the same as a meal or workout), never a photo or a link
// to one. If you're adding a new employer-facing field, keep it that way.

const express = require('express');
const db = require('../db');
const { computeBmi } = require('../lib/health');
const { computeEngagement, foodLoggingGrid } = require('../lib/engagement');

const router = express.Router();

const MIN_GROUP_SIZE = 5;

function latestVitals(memberId) {
  return db
    .prepare('SELECT * FROM vitals WHERE member_id = ? ORDER BY date DESC LIMIT 1')
    .get(memberId);
}

function weightChangePct(member) {
  const latest = latestVitals(member.id);
  if (!latest?.weight_lbs || !member.starting_weight_lbs) return null;
  return ((latest.weight_lbs - member.starting_weight_lbs) / member.starting_weight_lbs) * 100;
}

function bodyFatChange(member) {
  const latest = latestVitals(member.id);
  if (!latest?.body_fat_pct || member.starting_body_fat_pct == null) return null;
  return latest.body_fat_pct - member.starting_body_fat_pct;
}

function bmiChange(member) {
  if (!member.height_in) return null;
  const latest = latestVitals(member.id);
  const startBmi = computeBmi(member.starting_weight_lbs, member.height_in);
  const currentBmi = computeBmi(latest?.weight_lbs, member.height_in);
  if (startBmi == null || currentBmi == null) return null;
  return { starting: startBmi, current: currentBmi, change: +(currentBmi - startBmi).toFixed(1) };
}

// Programmatically generated coaching-triage insights — computed fresh from
// each dashboard's own data every time, never hardcoded copy. Kept short and
// factual on purpose.
function buildInsights(membersWithEngagement) {
  const total = membersWithEngagement.length;
  const notice = [];
  const actions = [];
  if (total === 0) return { what_i_notice: notice, next_best_actions: actions };

  const noWeighIn = membersWithEngagement.filter((m) => m.engagement.weigh_ins === 0);
  if (noWeighIn.length > 0) {
    notice.push(
      `${noWeighIn.length} of ${total} member${total === 1 ? '' : 's'} ${noWeighIn.length === 1 ? 'has' : 'have'} not logged a weigh-in in the last ${noWeighIn[0].engagement.window_days} days.`
    );
  }

  const highLoggers = membersWithEngagement.filter((m) => m.engagement.food_logging_pct >= 70).length;
  const lowLoggers = membersWithEngagement.filter((m) => m.engagement.food_logging_pct < 40).length;
  if (highLoggers > 0 && lowLoggers > 0) {
    notice.push(
      `Engagement is split: ${highLoggers} member${highLoggers === 1 ? '' : 's'} log${highLoggers === 1 ? 's' : ''} most days, while ${lowLoggers} ${lowLoggers === 1 ? 'has' : 'have'} gaps of a week or more.`
    );
  }

  const needsAttention = membersWithEngagement
    .filter((m) => m.engagement.color === 'red' || m.engagement.color === 'yellow')
    .sort((a, b) => a.engagement.score - b.engagement.score)
    .slice(0, 5);

  needsAttention.forEach((m) => {
    let reason;
    if (m.engagement.days_since_last_engagement == null) {
      reason = 'no engagement logged yet';
    } else if (m.engagement.days_since_last_engagement > 7) {
      reason = `no activity in ${m.engagement.days_since_last_engagement} days`;
    } else {
      reason = `logging is inconsistent (~${m.engagement.food_logging_pct}% of days)`;
    }
    const action =
      m.engagement.color === 'red'
        ? 'Reach out and invite them back to a simple daily check-in.'
        : 'A light nudge or reminder could help before it slips further.';
    actions.push({ member_id: m.id, name: m.name, reason, action });
  });

  return { what_i_notice: notice, next_best_actions: actions };
}

function isoWeekKey(dateStr) {
  const d = new Date(dateStr);
  const year = d.getUTCFullYear();
  const firstDay = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil(((d - firstDay) / 86400000 + firstDay.getUTCDay() + 1) / 7);
  return `${year}-${String(week).padStart(2, '0')}`;
}

router.get('/:employerId/dashboard', (req, res) => {
  const employer = db.prepare('SELECT * FROM employers WHERE id = ?').get(req.params.employerId);
  if (!employer) return res.status(404).json({ error: 'not found' });

  const members = db.prepare('SELECT * FROM members WHERE employer_id = ?').all(employer.id);
  const memberIds = members.map((m) => m.id);
  const placeholders = memberIds.map(() => '?').join(',') || 'NULL';

  const weightChanges = members.map(weightChangePct).filter((v) => v != null);
  const fatChanges = members.map(bodyFatChange).filter((v) => v != null);
  const bmiChanges = members.map(bmiChange).filter((v) => v != null);

  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const avgWeightChangePct = avg(weightChanges);
  const avgBodyFatChange = avg(fatChanges);
  const avgCurrentBmi = avg(bmiChanges.map((b) => b.current));
  const avgBmiChange = avg(bmiChanges.map((b) => b.change));

  const activeLast7 = db
    .prepare(
      `SELECT COUNT(DISTINCT member_id) as c FROM engagements
       WHERE member_id IN (${placeholders}) AND created_at >= datetime('now', '-7 days')`
    )
    .get(...memberIds).c;

  const totalWorkouts = db
    .prepare(`SELECT COUNT(*) as c FROM workouts WHERE member_id IN (${placeholders})`)
    .get(...memberIds).c;

  // Weekly engagement volume across the whole group, last 8 weeks.
  const weeklyTrend = db
    .prepare(
      `SELECT strftime('%Y-%W', created_at) as yweek, COUNT(*) as engagements
       FROM engagements
       WHERE member_id IN (${placeholders})
       GROUP BY yweek ORDER BY yweek ASC`
    )
    .all(...memberIds);

  // Weekly average BMI across the group — computed in JS since it depends on
  // each member's fixed height, not just the vitals row.
  const heightByMember = Object.fromEntries(members.map((m) => [m.id, m.height_in]));
  const allVitals = memberIds.length
    ? db
        .prepare(`SELECT member_id, date, weight_lbs FROM vitals WHERE member_id IN (${placeholders}) AND weight_lbs IS NOT NULL`)
        .all(...memberIds)
    : [];
  const bmiByWeek = {};
  allVitals.forEach((v) => {
    const height = heightByMember[v.member_id];
    const bmi = computeBmi(v.weight_lbs, height);
    if (bmi == null) return;
    const key = isoWeekKey(v.date);
    (bmiByWeek[key] = bmiByWeek[key] || []).push(bmi);
  });
  const weeklyBmiTrend = Object.keys(bmiByWeek)
    .sort()
    .map((yweek) => ({ yweek, avg_bmi: +(bmiByWeek[yweek].reduce((a, b) => a + b, 0) / bmiByWeek[yweek].length).toFixed(1) }));

  const roster = members.map((m) => {
    const lastEngagement = db
      .prepare('SELECT created_at, type, summary FROM engagements WHERE member_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(m.id);
    const engagementCount = db.prepare('SELECT COUNT(*) as c FROM engagements WHERE member_id = ?').get(m.id).c;
    const bmi = bmiChange(m);
    const engagement = computeEngagement(m.id, m);
    return {
      id: m.id,
      name: m.name,
      status: m.status,
      program_start_date: m.program_start_date,
      gender: m.gender,
      age: m.age,
      weight_change_pct: weightChangePct(m),
      body_fat_change: bodyFatChange(m),
      bmi_current: bmi?.current ?? null,
      bmi_change: bmi?.change ?? null,
      engagement_count: engagementCount,
      last_engagement: lastEngagement || null,
      engagement,
    };
  });

  const activeRoster = roster.filter((r) => r.status === 'active');
  const avgEngagementScore = avg(activeRoster.map((r) => r.engagement.score));
  const avgFoodLoggingPct = avg(activeRoster.map((r) => r.engagement.food_logging_pct));
  const redCount = activeRoster.filter((r) => r.engagement.color === 'red').length;
  const yellowCount = activeRoster.filter((r) => r.engagement.color === 'yellow').length;
  const insights = buildInsights(activeRoster);

  const small = members.length < MIN_GROUP_SIZE;
  const hide = (v) => (small ? null : v);

  res.json({
    employer: { id: employer.id, name: employer.name },
    aggregate_only: true,
    min_group_size: MIN_GROUP_SIZE,
    small_group_suppressed: small,
    summary: {
      member_count: members.length,
      active_last_7_days: activeLast7,
      participation_rate: members.length ? activeLast7 / members.length : 0,
      avg_weight_change_pct: hide(avgWeightChangePct),
      avg_body_fat_change: hide(avgBodyFatChange),
      avg_current_bmi: hide(avgCurrentBmi),
      avg_bmi_change: hide(avgBmiChange),
      total_workouts_logged: totalWorkouts,
      avg_engagement_score: hide(avgEngagementScore),
      avg_food_logging_pct: hide(avgFoodLoggingPct),
      needs_attention: small ? null : { count: redCount + yellowCount, red: redCount, yellow: yellowCount, total: activeRoster.length },
    },
    weekly_trend: weeklyTrend,
    weekly_bmi_trend: small ? [] : weeklyBmiTrend,
    insights: { what_i_notice: small ? [] : insights.what_i_notice },
  });
});

module.exports = router;
