import { registry } from '../registry.js';
import { agentTools } from './agent.js';
import { knowledgeTools } from './knowledge.js';
import { memoryTools } from './memory.js';
import { routineTools } from './routines.js';
import { skillTools } from './skills.js';
import { slackTools } from './slack.js';
import { webTools } from './web.js';

export function registerBuiltinTools(): void {
  registry.registerAll([...knowledgeTools, ...memoryTools, ...skillTools, ...slackTools, ...routineTools, ...agentTools, ...webTools]);
}
