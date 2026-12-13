/**
 * Skills = procedural memory, in the open Agent Skills format (a folder with a SKILL.md that has
 * `name` / `description` front-matter and Markdown instructions).
 *
 * Progressive disclosure: only each skill's name + description sits in the system prompt; the
 * agent loads the full instructions with `use_skill` when a task matches. The agent can also
 * *learn* new skills (`create_skill`, human-approved) — written to skills/learned/<slug>/SKILL.md,
 * so a team can review them in git like any other file.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { config } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';
import { redactSecrets } from '../security/redact.js';

const log = createLogger('skills');

export interface Skill {
  name: string;
  description: string;
  body: string;
  path: string;
  source: 'library' | 'learned';
  author?: string;
}

let cache: { at: number; skills: Map<string, Skill> } | null = null;

export function parseSkillFile(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2]!.trim() };
}

function scan(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) scan(p, out);
    else if (entry === 'SKILL.md') out.push(p);
  }
  return out;
}

export function loadSkills(force = false): Map<string, Skill> {
  if (!force && cache && Date.now() - cache.at < 30_000) return cache.skills;
  const skills = new Map<string, Skill>();
  for (const file of scan(config.storage.skillsDir)) {
    try {
      const { meta, body } = parseSkillFile(readFileSync(file, 'utf8'));
      if (!meta.name || !meta.description) {
        log.warn(`Skipping ${file}: missing name/description front-matter`);
        continue;
      }
      skills.set(meta.name, {
        name: meta.name,
        description: meta.description,
        body,
        path: relative(process.cwd(), file),
        source: file.includes(`${join('learned', '')}`) ? 'learned' : 'library',
        author: meta.author,
      });
    } catch (error) {
      log.warn(`Failed to load skill ${file}: ${errMsg(error)}`);
    }
  }
  cache = { at: Date.now(), skills };
  return skills;
}

export function listSkills(): Skill[] {
  return [...loadSkills().values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function getSkill(name: string): Skill | null {
  const skills = loadSkills();
  return skills.get(name) ?? [...skills.values()].find((s) => s.name.toLowerCase() === name.toLowerCase()) ?? null;
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function createSkill(input: { name: string; description: string; instructions: string; author: string }): Skill {
  const slug = slugify(input.name);
  if (!slug) throw new Error('Skill name must contain letters or numbers');
  const dir = join(config.storage.skillsDir, 'learned', slug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
  const content = `---
name: ${slug}
description: ${oneLine(input.description).slice(0, 300)}
author: ${input.author}
created: ${new Date().toISOString().slice(0, 10)}
---

${redactSecrets(input.instructions.trim())}
`;
  writeFileSync(file, content, 'utf8');
  loadSkills(true);
  return getSkill(slug)!;
}

/** Compact index for the system prompt. */
export function skillsIndex(): string {
  const skills = listSkills();
  if (!skills.length) return '';
  return skills.map((s) => `- ${s.name}: ${s.description}`).join('\n');
}
