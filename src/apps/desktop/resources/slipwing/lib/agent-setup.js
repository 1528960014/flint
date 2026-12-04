'use strict';

const { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, join } = require('node:path');
const skill = require('./skill-command');

const SERVER = { command: 'cmd', args: ['/c', 'slipwing', 'mcp'] };
const BACKUP = '.before-slipwing';

const invalid = message => Object.assign(new Error(message), { code: 'INVALID_ARGS' });

/** Claude's desktop app keeps its settings under its Store package when it came from there, otherwise in Roaming. */
function claudeDesktopConfig(env, home) {
  const packages = join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Packages');
  let packaged;
  try { packaged = readdirSync(packages).find(name => /^Claude_/i.test(name)); } catch { packaged = undefined; }
  if (packaged) return join(packages, packaged, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json');
  return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
}

/**
 * The agents Slipwing connects to and how. Agents that run commands get the short skill entry, which points at
 * `slipwing skill`, so the guide they read always matches the installed program. The others get the MCP server in
 * their settings file. `home` is where an agent keeps its files, so `found` says whether it is on this computer.
 */
function agents({ env = process.env, home = homedir() } = {}) {
  const claude = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codex = env.CODEX_HOME || join(home, '.codex');
  const gemini = join(home, '.gemini');
  const desktopConfig = claudeDesktopConfig(env, home);
  return {
    'claude-code': { how: 'skill', where: join(claude, 'skills'), home: claude },
    codex: { how: 'skill', where: join(codex, 'skills'), home: codex },
    antigravity: { how: 'skill', where: join(gemini, 'config', 'skills'), home: join(gemini, 'antigravity') },
    cursor: { how: 'mcp', where: join(home, '.cursor', 'mcp.json'), home: join(home, '.cursor') },
    'claude-desktop': { how: 'mcp', where: desktopConfig, home: dirname(desktopConfig) },
    windsurf: { how: 'mcp', where: join(home, '.codeium', 'windsurf', 'mcp_config.json'), home: join(home, '.codeium', 'windsurf') },
  };
}

function readConfig(file) {
  if (!existsSync(file)) return { config: {}, existed: false };
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return { config: {}, existed: true };
  try {
    const config = JSON.parse(text);
    if (config && typeof config === 'object' && !Array.isArray(config)) return { config, existed: true };
  } catch { /* Reported below. */ }
  throw Object.assign(new Error(file + ' is not a JSON object, so it was left as it is. Fix or move it, then run setup again.'), { code: 'ACTION_FAILED' });
}

function writeConfig(file, config, existed) {
  mkdirSync(dirname(file), { recursive: true });
  if (existed && !existsSync(file + BACKUP)) copyFileSync(file, file + BACKUP);
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n');
  renameSync(temporary, file);
}

const isOurs = entry => entry?.command === SERVER.command && JSON.stringify(entry.args) === JSON.stringify(SERVER.args);

function addServer(file, force) {
  const { config, existed } = readConfig(file);
  const servers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
  if (isOurs(servers.slipwing)) return 'already there';
  if (servers.slipwing && !force) return 'kept: an entry named slipwing that this command did not write is there; add --force to replace it';
  writeConfig(file, { ...config, mcpServers: { ...servers, slipwing: SERVER } }, existed);
  return 'added';
}

function removeServer(file) {
  if (!existsSync(file)) return 'nothing to remove';
  const { config, existed } = readConfig(file);
  if (!isOurs(config.mcpServers?.slipwing)) return config.mcpServers?.slipwing ? 'kept: the slipwing entry there is not one this command wrote' : 'nothing to remove';
  const { slipwing, ...rest } = config.mcpServers;
  writeConfig(file, { ...config, mcpServers: rest }, existed);
  return 'removed';
}

function addSkill(folder, force) {
  const file = join(folder, skill.NAME, 'SKILL.md');
  if (existsSync(file) && readFileSync(file, 'utf8') === skill.stub()) return 'already there';
  const result = skill.install({ dir: folder, force });
  return result.installed.length ? 'added' : 'kept: ' + result.note;
}

function removeSkill(folder) {
  const file = join(folder, skill.NAME, 'SKILL.md');
  if (!existsSync(file)) return 'nothing to remove';
  if (!readFileSync(file, 'utf8').includes(skill.STUB_MARK)) return 'kept: that skill is not one this command wrote';
  rmSync(join(folder, skill.NAME), { recursive: true, force: true });
  return 'removed';
}

function connected(agent) {
  if (agent.how === 'skill') return existsSync(join(agent.where, skill.NAME, 'SKILL.md'));
  try { return isOurs(readConfig(agent.where).config.mcpServers?.slipwing); } catch { return false; }
}

/**
 * Connects Slipwing to the named agents, or to every agent found on this computer when none is named. With `remove`
 * it takes out only what it put in. `list` changes nothing and says where each agent stands.
 */
function setup(names = [], { remove = false, list = false, force = false, env, home } = {}) {
  const known = agents({ env, home });
  const unknown = names.filter(name => !Object.hasOwn(known, name));
  if (unknown.length) throw invalid('Unknown agent: ' + unknown.join(', ') + '. Known: ' + Object.keys(known).join(', ') + '.');
  const chosen = names.length ? names : Object.keys(known).filter(name => existsSync(known[name].home));
  const agentsDone = chosen.map(name => {
    const agent = known[name];
    const base = { agent: name, how: agent.how === 'skill' ? 'skill (it runs slipwing skill)' : 'MCP server (slipwing mcp)', where: agent.where };
    if (list) return { ...base, found: existsSync(agent.home), connected: connected(agent) };
    const done = agent.how === 'skill'
      ? (remove ? removeSkill(agent.where) : addSkill(agent.where, force))
      : (remove ? removeServer(agent.where) : addServer(agent.where, force));
    return { ...base, result: done };
  });
  const changed = agentsDone.some(item => ['added', 'removed'].includes(item.result));
  return {
    agents: agentsDone,
    ...(!names.length && !list ? { note: 'Only agents found on this computer were set up. Name one to set it up anyway: slipwing setup ' + Object.keys(known).join(' | ') + '.' } : {}),
    ...(changed ? { next: 'Restart the agents listed above so they load the change. A settings file that existed was copied to the same name with ' + BACKUP + ' first.' } : {}),
  };
}

module.exports = { setup, agents, SERVER };
