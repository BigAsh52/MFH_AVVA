const {
  getGroceryList,
  getShakeRecipe,
  getDinnerRecipe,
  SYSTEM_PROMPT,
  PROGRAM_OVERVIEW,
  UNLIMITED_SNACK_VEGGIES,
  SHAKE_TARGETS,
  SHAKE_CATEGORIES,
  DINNER_CATEGORIES,
} = require('./framework');
const { RESOURCE_LIBRARY } = require('./resources');
const { lookupExternalKnowledge } = require('./webKnowledge');

function formatResource(r) {
  return `${r.title} (${r.source}) — ${r.url}`;
}

// ---- Web search tool (used only when the real Claude API path is active) ----
// Trusted-allowlist-first, open-web-fallback — see lib/webKnowledge.js.
async function webSearch(query) {
  const result = await lookupExternalKnowledge(query);
  if (!result.ok) {
    return {
      live: false,
      note: `Live web search is not configured or returned nothing for this deployment (${result.reason}). Answer from general knowledge and say so explicitly.`,
    };
  }
  return {
    live: true,
    source_tier: result.tier, // 'trusted' (curated clinical sources) or 'open' (general web fallback)
    results: result.results.map((r) => `${r.title}: ${r.snippet} (${r.url})`),
  };
}

function formatRecipe(r) {
  return `${r.name}\n\nIngredients:\n${r.ingredients.map((i) => `- ${i}`).join('\n')}\n\nMethod: ${r.method}`;
}

function formatGroceryList(list) {
  return (
    `${list.theme}\n\n` +
    `Produce: ${list.produce.join(', ')}\n` +
    `Protein: ${list.protein.join(', ')}\n` +
    `Pantry: ${list.pantry.join(', ')}\n` +
    `Skip during the reset: ${list.avoid.join(', ')}`
  );
}

const randomSeed = () => Math.floor(Math.random() * 1000);

// MedFit's own recipes/grocery lists (lib/framework.js) — the coach's
// primary content for these topics.
async function runTool(name, input = {}) {
  if (name === 'get_shake_recipe') return { source: 'MedFit', recipe: getShakeRecipe(randomSeed()) };
  if (name === 'get_dinner_recipe') return { source: 'MedFit', recipe: getDinnerRecipe(randomSeed()) };
  if (name === 'get_grocery_list') {
    const week = Number.isInteger(input.week) && input.week > 0 ? input.week : 1;
    return { source: 'MedFit', grocery_list: getGroceryList(week) };
  }
  if (name === 'web_search') return webSearch(input.query || '');
  return { error: `unknown tool ${name}` };
}

const TOOLS = [
  {
    name: 'get_shake_recipe',
    description: "Returns one of MedFit's own reset shake recipes (name, ingredients, method). Use this for any shake request; call again for a different one.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_dinner_recipe',
    description: "Returns one of MedFit's own reset dinner recipes (name, ingredients, method). Use this for any dinner or recipe request; call again for a different one.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_grocery_list',
    description: "Returns MedFit's grocery list for a given week of the reset (1-4; later weeks rotate).",
    input_schema: {
      type: 'object',
      properties: { week: { type: 'integer', description: "The member's week of the reset, if known" } },
    },
  },
  {
    name: 'web_search',
    description:
      "Search for anything outside your built-in knowledge — general health/nutrition/fitness questions, restaurant/menu specifics, or a reputable recipe/workout resource to share. Automatically tries a curated set of trusted clinical sources first, then falls back to the open web only if that turns up nothing — the result tells you which tier it used.",
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
];

async function anthropicRequest(messages) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
      max_tokens: 900,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Anthropic API error: ${resp.status} ${errText}`);
  }
  return resp.json();
}

// Up to MAX_TOOL_ROUNDS rounds of tool use (recipes, grocery list, search),
// answering every tool call Claude makes in a round.
const MAX_TOOL_ROUNDS = 3;

async function callClaude(history) {
  let messages = history.map((m) => ({ role: m.role, content: m.content }));
  let data = await anthropicRequest(messages);

  for (let round = 0; round < MAX_TOOL_ROUNDS && data.stop_reason === 'tool_use'; round++) {
    const toolUses = (data.content || []).filter((b) => b.type === 'tool_use');
    if (!toolUses.length) break;
    const results = [];
    for (const t of toolUses) {
      results.push({ type: 'tool_result', tool_use_id: t.id, content: JSON.stringify(await runTool(t.name, t.input)) });
    }
    messages = [...messages, { role: 'assistant', content: data.content }, { role: 'user', content: results }];
    data = await anthropicRequest(messages);
  }

  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
  return text || "Sorry, I couldn't put together a response that time — try asking again.";
}

// ---- Scripted fallback (no ANTHROPIC_API_KEY configured) ----
async function scriptedReply(message, memberWeekNumber) {
  const m = message.toLowerCase();

  const weekMatch = m.match(/week\s*(\d+)/);
  const week = weekMatch ? parseInt(weekMatch[1], 10) : memberWeekNumber || 1;

  if (m.includes('grocery') || m.includes('shopping list')) {
    return `Here's your MedFit grocery list:\n\n${formatGroceryList(getGroceryList(week))}`;
  }

  if (m.includes('book') || m.includes('metabolism reset')) {
    const book = RESOURCE_LIBRARY.further_reading?.[0];
    return book
      ? `Your reset follows the approach in ${book.title}. It's optional background reading — your recipes and grocery lists here are MedFit's own: ${formatResource(book)}`
      : "Your recipes and grocery lists here are MedFit's own.";
  }

  if (m.includes('shake')) {
    return `Here's a MedFit reset shake:\n\n${formatRecipe(getShakeRecipe(randomSeed()))}`;
  }

  if (m.includes('dinner') || m.includes('recipe')) {
    return `Here's a MedFit reset dinner:\n\n${formatRecipe(getDinnerRecipe(randomSeed()))}`;
  }

  if (m.includes('workout') || m.includes('work out') || m.includes('exercise plan') || m.includes('training plan')) {
    return (
      `${PROGRAM_OVERVIEW.exercise} Once you're past the reset window and ready for a structured plan, these are solid, free programs: ` +
      RESOURCE_LIBRARY.workouts.map(formatResource).join(' | ')
    );
  }

  if (m.includes('resource') || m.includes('link') || m.includes('where can i find')) {
    return (
      'Here are the resources I pull from:\n\n' +
      `Nutrition: ${RESOURCE_LIBRARY.nutrition.map(formatResource).join(' | ')}\n\n` +
      `Workouts: ${RESOURCE_LIBRARY.workouts.map(formatResource).join(' | ')}`
    );
  }

  if (m.includes('restaurant') || m.includes('menu') || /steak|grill|cafe|kitchen/.test(m)) {
    return (
      "I don't have live access to that restaurant's current menu in this demo mode (that turns on with a search API key), " +
      'but generally: look for a grilled or broiled protein (fish, chicken, or a lean cut of steak), ask for double vegetables instead of a starch side, ' +
      'and go easy on butter-based sauces and bread service — that keeps it lining up with a Mediterranean-style plate.'
    );
  }

  if (m.includes('snack') || m.includes('hungry between')) {
    return (
      `If you get hungry between meals, these are unlimited: ${UNLIMITED_SNACK_VEGGIES.join(', ')}. ` +
      'Most people need snacks for the first week or so and then find they are not as hungry between meals.'
    );
  }

  if (m.includes('exercise') || m.includes('activity')) {
    return PROGRAM_OVERVIEW.exercise;
  }

  if (m.includes('what is the reset') || m.includes('how does this work') || m.includes('what should i eat') || m.includes('overview')) {
    return (
      `Here's the shape of your ${PROGRAM_OVERVIEW.duration_days}-day reset: ${PROGRAM_OVERVIEW.structure} ` +
      `During this window you'll skip ${PROGRAM_OVERVIEW.eliminate.join(', ').toLowerCase()}. ${PROGRAM_OVERVIEW.exercise}`
    );
  }

  // Nothing scripted matched — this is exactly the "outside our knowledge
  // base" case. Without a full conversational AI (ANTHROPIC_API_KEY) we
  // can't synthesize a natural-language answer, but we can still do the
  // same trusted-first/open-fallback lookup and hand back real sources.
  const lookup = await lookupExternalKnowledge(message);
  if (lookup.ok) {
    const tierNote =
      lookup.tier === 'trusted'
        ? 'from trusted clinical sources'
        : "from a general web search (nothing on-topic turned up in MedFit's trusted sources)";
    const links = lookup.results
      .slice(0, 3)
      .map((r) => `${r.title} — ${r.url}`)
      .join('\n');
    return `That's outside what I can answer directly in demo mode, but here's what I found ${tierNote}:\n\n${links}`;
  }

  return (
    "I'm here to help with your reset — ask me for this week's grocery list, a shake or dinner recipe, or how to navigate a restaurant menu on your diet style, " +
    'and I can walk you through it. For anything else, live lookup isn\'t configured for this deployment yet.'
  );
}

async function getCoachReply({ message, history, memberWeekNumber }) {
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      return { reply: await callClaude(history), live: true };
    } catch (err) {
      console.error('Claude API call failed, falling back to scripted reply:', err.message);
      return { reply: await scriptedReply(message, memberWeekNumber), live: false, fallbackReason: err.message };
    }
  }
  return { reply: await scriptedReply(message, memberWeekNumber), live: false };
}

module.exports = { getCoachReply };
