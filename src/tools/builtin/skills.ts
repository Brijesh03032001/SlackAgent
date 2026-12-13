import { z } from 'zod';
import { createSkill, getSkill, listSkills } from '../../skills/index.js';
import { defineTool } from '../registry.js';

export const useSkillTool = defineTool({
  name: 'use_skill',
  description: 'Load the full instructions of a skill (a reusable procedure) by name. Call this before performing a task that matches a skill in your skills list.',
  input: z.object({ name: z.string() }),
  risk: 'read',
  category: 'skills',
  label: (a) => `Loading skill: ${a.name}`,
  async run(args, ctx) {
    const skill = getSkill(args.name);
    if (!skill) return `No skill named "${args.name}". Available: ${listSkills().map((s) => s.name).join(', ') || 'none'}.`;
    ctx.cite({ title: `skill: ${skill.name}`, source: 'skill' });
    return `# Skill: ${skill.name}\n${skill.description}\n\n${skill.body}`;
  },
});

export const createSkillTool = defineTool({
  name: 'create_skill',
  triggers: /\b(skill|learn (how|this|to)|teach you|remember how|here'?s how we|our process for|from now on when)\b/i,
  description:
    'Learn a new reusable skill (procedural memory) from this conversation — e.g. "how we write release notes" or "our incident checklist". Write clear step-by-step instructions another assistant could follow. Requires approval.',
  input: z.object({
    name: z.string().min(3).max(48).describe('Short kebab-case name, e.g. "release-notes"'),
    description: z.string().min(10).max(300).describe('When to use this skill (this is what you will see in your skills list)'),
    instructions: z.string().min(40).max(8000).describe('Markdown instructions: steps, format, examples, pitfalls'),
  }),
  risk: 'write',
  category: 'skills',
  deferred: true,
  label: (a) => `Learning skill: ${a.name}`,
  approval: (a) => ({
    title: `Teach ${'me'} a new skill: “${a.name}”`,
    detail: `*When to use:* ${a.description}\n\n${a.instructions.slice(0, 1200)}${a.instructions.length > 1200 ? '…' : ''}`,
  }),
  async run(args, ctx) {
    const skill = createSkill({ name: args.name, description: args.description, instructions: args.instructions, author: ctx.userId });
    return `Learned skill "${skill.name}" (saved to ${skill.path}). It will appear in my skills list from now on.`;
  },
});

export const skillTools = [useSkillTool, createSkillTool];
