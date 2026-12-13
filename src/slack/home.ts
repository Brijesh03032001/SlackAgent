/**
 * App Home: a personal dashboard — transparent memory you can edit, the team brain's stats,
 * the dream journal, your routines and recent activity.
 */
import type { WebClient } from '@slack/web-api';
import { config } from '../config/index.js';
import { countDecisions, recentDecisions } from '../knowledge/decisions.js';
import { knowledgeStats } from '../knowledge/indexer.js';
import { mcpStatus } from '../mcp/manager.js';
import { getBlock } from '../memory/blocks.js';
import { lastDream } from '../memory/consolidator.js';
import { isIncognito } from '../memory/prefs.js';
import { listMemories, memoryStats } from '../memory/store.js';
import { recentRuns, usageStats } from '../observability/tracer.js';
import { formatUsd, projectBudget, spentToday } from '../observability/usage.js';
import { isAdmin } from '../security/access.js';
import { describeCron, listRoutines } from '../scheduler/index.js';
import { listSkills } from '../skills/index.js';
import { actions, button, context, divider, header, section, type Block } from './ui/blocks.js';

export function buildHome(userId: string): Block[] {
  const blocks: Block[] = [];
  const incognito = isIncognito(userId);
  blocks.push(header(`🧠 ${config.botName}: your AI teammate`));
  blocks.push(
    section(
      `DM me, @mention me in any channel, or open me from the AI-assistant panel. I search the team's history, remember what matters to you, use connected tools, and work on a schedule.\nType \`/clawd help\` for everything I can do.`,
    ),
  );
  blocks.push(
    actions(
      'home_actions',
      button('☕ Catch me up', 'home_catchup', 'catchup', 'primary'),
      button(incognito ? '🕶 Incognito: ON' : '👁 Incognito: OFF', 'home_incognito', incognito ? 'off' : 'on'),
      button('🔄 Refresh', 'home_refresh', 'refresh'),
    ),
  );

  // ---- memory ----
  blocks.push(divider(), header('What I remember about you'));
  const profile = getBlock('human', { userId });
  blocks.push(section(profile ? `*Profile*\n${profile}` : '_No profile yet. I learn as we talk, or tell me "remember that…"._'));
  const mems = listMemories('user', userId, { limit: 8 });
  for (const m of mems) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `• ${m.content.slice(0, 280)}\n_${m.kind} · saved ${new Date(m.createdAt * 1000).toISOString().slice(0, 10)}_` },
      accessory: button('Forget', 'mem_delete', m.id),
    });
  }
  blocks.push(
    context(
      incognito
        ? '🕶 Incognito is on: I won\'t save anything new from our conversations.'
        : '🔒 Personal memories are only used when talking with you. Team memories come from 🧠 reactions and shared channels.',
    ),
  );

  // ---- team brain ----
  const k = knowledgeStats();
  const ms = memoryStats();
  const skills = listSkills();
  const mcp = mcpStatus();
  blocks.push(divider(), header('Team brain'));
  blocks.push(
    section(
      [
        `📚 *${k.chunks.toLocaleString()}* conversations indexed from *${k.channels}* channels (${k.embedded.toLocaleString()} with semantic vectors)`,
        `🧠 *${ms.team}* team memories · *${ms.total}* memories total · ${ms.invalidated} superseded facts kept as history`,
        `📌 *${countDecisions()}* decisions logged · 🛠 *${skills.length}* skills${skills.length ? ` (${skills.slice(0, 5).map((s) => s.name).join(', ')}${skills.length > 5 ? '…' : ''})` : ''}`,
        mcp.length ? `🔌 ${mcp.map((s) => `${s.name} ${s.status === 'connected' ? `✅ ${s.tools} tools` : '⚠️'}`).join(' · ')}` : '🔌 No MCP servers connected',
      ].join('\n'),
    ),
  );
  const decisions = recentDecisions(3);
  if (decisions.length) {
    blocks.push(context(...decisions.map((d) => `📌 ${d.permalink ? `<${d.permalink}|#${d.id}>` : `#${d.id}`} ${d.title.slice(0, 120)}`)));
  }
  const dream = lastDream();
  blocks.push(context(`🌙 *Dream journal:* ${dream?.summary ?? 'No dreams yet. I consolidate memories every night.'}`));

  // ---- routines ----
  const routines = listRoutines({ ownerId: userId });
  blocks.push(divider(), header('Your routines & reminders'));
  if (!routines.length) {
    blocks.push(context('None yet. Try: _"Every Monday at 9am, summarize last week in #eng and post it here."_'));
  }
  for (const r of routines.slice(0, 10)) {
    const when = r.cron ? describeCron(r.cron) : new Date((r.runAt ?? 0) * 1000).toLocaleString('en-US', { timeZone: r.timezone });
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*#${r.id}* ${r.kind === 'reminder' ? '⏰' : '🔁'} ${when} → <#${r.channelId}>${r.status === 'paused' ? ' _(paused)_' : ''}\n${r.prompt.slice(0, 200)}` },
      accessory: button('Cancel', 'routine_cancel', String(r.id)),
    });
  }

  // ---- activity ----
  const runs = recentRuns(userId, 5);
  const usage = usageStats(7);
  blocks.push(divider(), header('Recent activity'));
  if (runs.length) {
    blocks.push(
      context(
        ...runs.map(
          (r) =>
            `${r.status === 'ok' ? '✅' : r.status === 'aborted' ? '⏹' : '⚠️'} ${(r.input ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').slice(0, 70)} · ${r.toolCalls} tools · ${r.costUsd != null ? formatUsd(r.costUsd) : `${r.promptTokens + r.completionTokens} tok`} · \`${r.id}\``,
        ),
      ),
    );
  }
  blocks.push(context(`Workspace, last 7 days: ${usage.runs} conversations · ${usage.toolCalls} tool calls · 👍 ${usage.thumbsUp} / 👎 ${usage.thumbsDown}`));
  const { dailyUsd, userDailyUsd } = config.budget;
  const admin = isAdmin(userId);
  const mine = spentToday(userId);
  const spend = [`💸 Your AI use today: ${formatUsd(mine)}${userDailyUsd > 0 && !admin ? ` of ${formatUsd(userDailyUsd)}` : ''}`];
  if (admin) {
    spend.push(`workspace ${formatUsd(spentToday())}${dailyUsd > 0 ? ` of ${formatUsd(dailyUsd)}` : ''}`);
    const project = projectBudget();
    if (project) spend.push(`CreateAI project ${formatUsd(project.usedUsd)} of ${formatUsd(project.limitUsd)} this month`);
  }
  blocks.push(context(`${spend.join(' · ')} · \`/clawd usage\``));
  blocks.push(
    actions(
      'home_danger',
      button('Forget everything about me', 'forget_me', 'all', 'danger', {
        title: 'Forget everything?',
        text: 'This permanently deletes your personal memories and profile. Team knowledge is not affected. This cannot be undone.',
      }),
    ),
  );
  return blocks.slice(0, 100);
}

export async function publishHome(web: WebClient, userId: string): Promise<void> {
  await web.views.publish({ user_id: userId, view: { type: 'home', blocks: buildHome(userId) as never } });
}
