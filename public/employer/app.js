(function () {
  const params = new URLSearchParams(location.search);
  const employerId = params.get('employer') || 'demo-employer';


  function fmtPct(v) {
    if (v == null) return '—';
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
  }
  function fmtPts(v) {
    if (v == null) return '—';
    return `${v > 0 ? '+' : ''}${v.toFixed(1)} pts`;
  }
  function timeAgo(iso) {
    if (!iso) return 'no activity';
    const diffMs = Date.now() - new Date(iso + 'Z').getTime();
    const days = Math.floor(diffMs / (24 * 3600 * 1000));
    if (days <= 0) return 'today';
    if (days === 1) return '1 day ago';
    return `${days} days ago`;
  }

  function barChart(rows) {
    if (!rows.length) return '<p style="color:var(--text-muted)">No engagement data yet.</p>';
    const w = 900, h = 220, pad = 34;
    const max = Math.max(...rows.map((r) => r.engagements), 1);
    const barW = (w - pad * 2) / rows.length - 8;
    const bars = rows
      .map((r, i) => {
        const x = pad + i * ((w - pad * 2) / rows.length);
        const barH = (r.engagements / max) * (h - pad * 2);
        const y = h - pad - barH;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="var(--primary)" />
                <text x="${(x + barW / 2).toFixed(1)}" y="${h - 12}" font-size="10" fill="var(--text-muted)" text-anchor="middle">${r.yweek.split('-')[1]}</text>`;
      })
      .join('');
    return `<svg viewBox="0 0 ${w} ${h}">
      <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="var(--border)" stroke-width="1"/>
      ${bars}
      <text x="${pad}" y="16" font-size="11" fill="var(--text-muted)">${max} engagements / wk max</text>
    </svg>`;
  }

  function groupLineChart(rows, key, color) {
    if (!rows.length || rows.length < 2) return '<p style="color:var(--text-muted)">Not enough weekly readings yet.</p>';
    const w = 900, h = 200, pad = 34;
    const ys = rows.map((r) => r[key]);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const spanY = maxY - minY || 1;
    const x = (i) => pad + (i / (rows.length - 1)) * (w - pad * 2);
    const y = (v) => h - pad - ((v - minY) / spanY) * (h - pad * 2);
    const path = rows.map((r, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(r[key]).toFixed(1)}`).join(' ');
    return `<svg viewBox="0 0 ${w} ${h}">
      <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="var(--border)" stroke-width="1"/>
      <path d="${path}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round"/>
      <text x="${pad}" y="16" font-size="11" fill="var(--text-muted)">${maxY.toFixed(1)}</text>
      <text x="${pad}" y="${h - pad - 4}" font-size="11" fill="var(--text-muted)">${minY.toFixed(1)}</text>
      <text x="${w - pad}" y="${h - 10}" font-size="11" fill="var(--text-muted)" text-anchor="end">wk ${rows[rows.length - 1].yweek.split('-')[1]}</text>
    </svg>`;
  }

  async function load() {
    const res = await fetch(`/api/employer/${employerId}/dashboard`);
    if (res.status === 401) {
      location.href = '/admin/login.html?next=' + encodeURIComponent(location.pathname + location.search);
      return;
    }
    if (!res.ok) {
      document.querySelector('.wrap').innerHTML = '<p>Employer not found. Try appending <code>?employer=&lt;id&gt;</code> to the URL.</p>';
      return;
    }
    const data = await res.json();
    document.getElementById('employerName').textContent = `${data.employer.name} · Engagement Console`;
    document.getElementById('kpiMembers').textContent = data.summary.member_count;
    document.getElementById('kpiParticipation').textContent = `${Math.round(data.summary.participation_rate * 100)}%`;
    document.getElementById('kpiParticipationSub').textContent = `${data.summary.active_last_7_days} of ${data.summary.member_count} participants`;
    document.getElementById('kpiWeight').textContent = fmtPct(data.summary.avg_weight_change_pct);
    document.getElementById('kpiBmi').textContent = data.summary.avg_current_bmi != null ? data.summary.avg_current_bmi.toFixed(1) : '—';
    document.getElementById('kpiBmiSub').textContent =
      data.summary.avg_bmi_change != null
        ? `${data.summary.avg_bmi_change > 0 ? '+' : ''}${data.summary.avg_bmi_change.toFixed(1)} vs. start`
        : 'vs. program start';
    document.getElementById('kpiWorkouts').textContent = data.summary.total_workouts_logged;
    document.getElementById('trendChart').innerHTML = barChart(data.weekly_trend);
    document.getElementById('bmiTrendChart').innerHTML = groupLineChart(data.weekly_bmi_trend, 'avg_bmi', 'var(--accent)');

    const engagementEl = document.getElementById('kpiEngagement');
    engagementEl.textContent = data.summary.avg_engagement_score != null ? Math.round(data.summary.avg_engagement_score) : '—';
    document.getElementById('kpiEngagementSub').textContent =
      data.summary.avg_food_logging_pct != null ? `Food logging avg. ${Math.round(data.summary.avg_food_logging_pct)}% of days` : '0-100, food logging + weigh-ins + recency';

    const attn = data.summary.needs_attention;
    const attentionEl = document.getElementById('kpiAttention');
    attentionEl.textContent = attn ? `${attn.count}/${attn.total}` : '—';
    attentionEl.classList.toggle('attention-red', !!attn && attn.count > 0);
    document.getElementById('kpiAttentionSub').textContent = attn ? `${attn.red} red · ${attn.yellow} yellow (group count)` : '';

    const noticeEl = document.getElementById('whatINotice');
    noticeEl.innerHTML = data.insights?.what_i_notice?.length
      ? data.insights.what_i_notice.map((n) => `<li>${n}</li>`).join('')
      : '<li style="color:var(--text-muted)">Nothing notable this period.</li>';

    if (data.small_group_suppressed) {
      const note = document.getElementById('smallGroupNote');
      note.hidden = false;
      note.textContent = `Health averages, BMI trends and insights appear once at least ${data.min_group_size} members are enrolled, so no individual's results can be identified.`;
    }

  }

  load();
})();
