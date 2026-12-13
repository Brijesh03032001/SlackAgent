/** `/clawd <subcommand>` — everything is ephemeral (only the caller sees it). */
import type { WebClient } from '@slack/web-api';
import { resetSession, sessionIdFor } from '../agent/session.js';
import { config } from '../config/index.js';
import { getDb } from '../db/index.js';
import { backfillAll, knowledgeStats } from '../knowledge/indexer.js';
import { mcpStatus } from '../mcp/manager.js';
import { clearUserBlock, getBlock } from '../memory/blocks.js';
import { dream, isDreaming } from '../memory/consolidator.js';
import { setAmbient, setIncognito } from '../memory/prefs.js';
import { deleteAllForUser, listMemories, memoryStats } from '../memory/store.js';
import { refreshProjectBudget } from '../llm/client.js';
import { formatTrace, recentRuns, usageStats } from '../observability/tracer.js';
import { formatUsageReport, formatUsd, projectBudget, spentToday } from '../observability/usage.js';
import { describeCron, listRoutines, setRoutineStatus } from '../scheduler/index.js';
import { approvePairing, isAdmin } from '../security/access.js';
import { listSkills } from '../skills/index.js';
import { registry } from '../tools/registry.js';
import { handleTurn } from './conversation.js';
import { helpText } from './help.js';

export interface CommandInput {
  web: WebClient;
  userId: string;
  channelId: string;
  text: string;
  teamId: string | null;
}

export async function runCommand(c: CommandInput): Promise<string> {
  const [sub = 'help', ...rest] = c.text.trim().split(/\s+/);
  const arg = rest.join(' ').trim();
  const admin = isAdmin(c.userId);

  switch (sub.toLowerCase()) {
    case 'help':
      return helpText();

    case 'status': {
      const k = knowledgeStats();
      const m = memoryStats();
      const u = usageStats(7);
      const mcp = mcpStatus();
      return [
        `*${config.botName} status*`,
        `• Model: \`${config.llm.agentModel}\` (background: \`${config.llm.fastModel}\`) via CreateAI`,
        `• Uptime: ${Math.round(process.uptime() / 60)} min · tools: ${registry.list().length}`,
        `• Knowledge: ${k.chunks} chunks / ${k.messages} messages / ${k.channels} channels (${k.embedded} embedded)`,
        `• Memory: ${m.total} active (${m.team} team) · ${m.users} people`,
        `• MCP: ${mcp.length ? mcp.map((s) => `${s.name} ${s.status} (${s.tools})`).join(', ') : 'none'}`,
        `• Last 7 days: ${u.runs} runs, ${u.toolCalls} tool calls, ${u.tokens.toLocaleString()} tokens, 👍 ${u.thumbsUp} / 👎 ${u.thumbsDown}`,
        `• Spend today: ${formatUsd(spentToday())}${config.budget.dailyUsd > 0 ? ` of ${formatUsd(config.budget.dailyUsd)}` : ''}${(() => {
          const p = projectBudget();
          return p ? ` · CreateAI project ${formatUsd(p.usedUsd)} of ${formatUsd(p.limitUsd)} this month` : '';
        })()} · \`/clawd usage\` for details`,
      ].join('\n');
    }

    case 'usage':
    case 'cost':
    case 'spend': {
      if (admin) await refreshProjectBudget();
      return [`*💸 ${config.botName} spend* (US dollars, as reported by CreateAI)`, ...formatUsageReport({ admin, userId: c.userId })].join('\n');
    }

    case 'memory': {
      const profile = getBlock('human', { userId: c.userId });
      const mems = listMemories('user', c.userId, { limit: 20 });
      return [
        '*Your profile*',
        profile || '_empty_',
        '',
        `*Your memories (${mems.length})*`,
        ...(mems.length ? mems.map((x) => `• \`${x.id}\` ${x.content}`) : ['_none yet_']),
        '',
        '_Ask me "forget …" to delete something, or use the App Home tab._',
      ].join('\n');
    }

    case 'forget-me': {
      const n = deleteAllForUser(c.userId);
      clearUserBlock(c.userId);
      return `🧹 Done: deleted ${n} personal memories and your profile. Team knowledge is unaffected.`;
    }

    case 'incognito': {
      const on = !/^off$/i.test(arg);
      setIncognito(c.userId, on);
      return on ? "🕶 Incognito on: I won't save anything new from our conversations." : '👁 Incognito off: I\'ll learn from our conversations again.';
    }

    case 'routines': {
      const rs = listRoutines({ ownerId: c.userId });
      if (!rs.length) return 'No routines. Ask me something like _"every weekday at 9am, post a digest of #eng to #standup"_.';
      return rs.map((r) => `• *#${r.id}* ${r.cron ? describeCron(r.cron) : new Date((r.runAt ?? 0) * 1000).toISOString()} → <#${r.channelId}>: ${r.prompt.slice(0, 120)}`).join('\n') + '\n_Cancel with `/clawd cancel <id>`_';
    }

    case 'cancel': {
      const id = Number.parseInt(arg, 10);
      if (!id) return 'Usage: `/clawd cancel <routine id>`';
      return setRoutineStatus(id, 'cancelled', c.userId) ? `Routine #${id} cancelled.` : `Routine #${id} not found or not yours.`;
    }

    case 'skills': {
      const skills = listSkills();
      if (!skills.length) return 'No skills yet. Teach me one: _"learn how we write release notes: …"_';
      return skills.map((s) => `• *${s.name}*${s.source === 'learned' ? ' _(learned)_' : ''}: ${s.description}`).join('\n');
    }

    case 'trace': {
      const id = arg || recentRuns(c.userId, 1)[0]?.id;
      if (!id) return 'No runs yet.';
      const row = getDb().prepare('SELECT user_id FROM runs WHERE id = ?').get(id) as { user_id: string } | undefined;
      if (!row || (row.user_id !== c.userId && !admin)) return 'Run not found.';
      return formatTrace(id) ?? 'Run not found.';
    }

    case 'reset': {
      resetSession(sessionIdFor({ userId: c.userId, channelId: c.channelId, threadTs: null, surface: 'slack' }));
      return '🔄 Conversation history cleared for our DM. (In channel threads, reply `reset` in the thread.)';
    }

    case 'ambient': {
      if (config.security.adminUsers.length && !admin) return 'Only bot admins can change ambient mode.';
      if (c.channelId.startsWith('D')) return 'Run this in the channel you want me to watch.';
      const on = !/^off$/i.test(arg);
      setAmbient(c.channelId, on);
      return on
        ? `👀 Ambient mode on for <#${c.channelId}>: if a question goes unanswered for ${Math.round(config.features.ambientDelayMs / 60_000)} min and past conversations clearly answer it, I'll reply in the thread.`
        : `Ambient mode off for <#${c.channelId}>.`;
    }

    case 'catchup': {
      const im = await c.web.conversations.open({ users: c.userId });
      void handleTurn({ web: c.web, userId: c.userId, channelId: im.channel!.id!, text: 'Catch me up on what I missed.', messageTs: String(Date.now() / 1000), isDM: true, teamId: c.teamId });
      return '☕ On it. Check our DM.';
    }

    case 'approve': {
      if (!admin) return 'Only bot admins (ADMIN_USERS) can approve DM access.';
      const user = approvePairing(arg, c.userId);
      return user ? `✅ <@${user}> can now DM me.` : `❌ Invalid or expired code: ${arg}`;
    }

    case 'dream': {
      if (!admin) return 'Only bot admins can trigger consolidation.';
      if (isDreaming()) return 'Already dreaming… 🌙';
      void dream();
      return '🌙 Consolidating memories in the background. Check App Home for the dream journal.';
    }

    case 'index': {
      if (!admin) return 'Only bot admins can trigger indexing.';
      void backfillAll();
      return '📚 Re-indexing channels in the background.';
    }

    default:
      return `Unknown command \`${sub}\`.\n\n${helpText()}`;
  }
}
