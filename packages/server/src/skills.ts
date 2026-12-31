import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { getAgyAppDataDir } from './agyWebConfig.js';

export interface HostSkill {
  id: string;
  name: string;
  description?: string;
  group?: string;
  cwd?: string;
}

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  const lines = match[1].split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else if (/^[|>][+-]?$/.test(val)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        const t = lines[i].trim();
        if (t) block.push(t);
      }
      val = block.join(' ');
    }
    if (key === 'name' && val) name = val;
    if (key === 'description' && val) description = val;
  }
  return { name, description };
}

async function scanSkillsDir(
  dir: string,
  group: string,
  cwd: string | undefined,
  seen: Set<string>,
  out: HostSkill[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillMd = join(dir, entry.name, 'SKILL.md');
    let content: string;
    try {
      content = await readFile(skillMd, 'utf-8');
    } catch {
      continue;
    }
    const meta = parseFrontmatter(content);
    const name = meta.name || basename(entry.name);
    const key = `${cwd ?? ''}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `${group}:${cwd ?? 'user'}:${name}`,
      name,
      description: meta.description,
      group,
      ...(cwd ? { cwd } : {}),
    });
  }
}

async function scanPluginSkills(
  pluginsRoot: string,
  seen: Set<string>,
  out: HostSkill[],
): Promise<void> {
  let plugins;
  try {
    plugins = await readdir(pluginsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const plugin of plugins) {
    if (!plugin.isDirectory() && !plugin.isSymbolicLink()) continue;
    await scanSkillsDir(join(pluginsRoot, plugin.name, 'skills'), 'plugin', undefined, seen, out);
  }
}

export async function listHostSkills(cwds: string[] = []): Promise<HostSkill[]> {
  const home = homedir();
  const out: HostSkill[] = [];
  const seen = new Set<string>();

  const appDataDir = getAgyAppDataDir();
  await scanSkillsDir(join(home, '.gemini', 'config', 'skills'), 'user', undefined, seen, out);
  await scanSkillsDir(join(appDataDir, 'skills'), 'user', undefined, seen, out);
  await scanSkillsDir(join(home, '.agents', 'skills'), 'user', undefined, seen, out);
  await scanPluginSkills(join(home, '.gemini', 'config', 'plugins'), seen, out);
  await scanSkillsDir(join(appDataDir, 'builtin', 'skills'), 'builtin', undefined, seen, out);

  for (const cwd of cwds) {
    if (!cwd) continue;
    await scanSkillsDir(join(cwd, '.gemini', 'skills'), 'project', cwd, seen, out);
    await scanSkillsDir(join(cwd, '.agents', 'skills'), 'project', cwd, seen, out);
  }

  return out;
}
