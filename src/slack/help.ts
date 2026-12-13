import { config } from '../config/index.js';

export function helpText(): string {
  const n = config.botName;
  return `*${n}*: your AI teammate 🧠

*Talk to me*
• DM me, @mention me in a channel, or open me from the AI-assistant side panel. In threads I already joined, just reply. No need to mention me again.
• I can search the team's Slack history, remember what matters, use connected tools (GitHub, Notion, …), and run scheduled routines.

*Try*
• "Catch me up on what I missed"
• "What did we decide about the auth migration? Link the thread"
• "Who knows the most about our deploy pipeline?"
• "Every weekday at 9am, post a digest of #eng to #standup"
• "Remember that I prefer bullet-point answers"
• "What do you remember about me?" / "Forget that I'm on the payments team"

*Reactions*
🧠 save a message to team memory · 📌 log it as a decision · 🔍 find the answer in past conversations · 📝 summarize the thread

*Commands*
\`/clawd help\` · \`memory\` · \`forget-me\` · \`incognito on|off\` · \`routines\` · \`skills\` · \`status\` · \`usage\` · \`trace\` · \`ambient on|off\` · \`reset\`
Admin: \`approve CODE\` · \`dream\` · \`index\``;
}
