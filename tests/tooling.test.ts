// Offline: coding-agent configuration, documented commands and public entry points. These do
// not connect to the MCP server or install skills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SOLANA_MCP = 'https://mcp.solana.com/mcp';

test('project-scoped MCP configuration names only the official Solana Developer MCP', () => {
  assert.deepEqual(JSON.parse(read('.mcp.json')), {
    mcpServers: { 'solana-mcp': { type: 'http', url: SOLANA_MCP } },
  });
  assert.deepEqual(JSON.parse(read('.cursor/mcp.json')), {
    mcpServers: { 'solana-mcp': { url: SOLANA_MCP } },
  });
  const codex = read('.codex/config.toml')
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'));
  assert.deepEqual(codex, ['[mcp_servers.solana-mcp]', `url = "${SOLANA_MCP}"`]);
  assert.equal(read('CLAUDE.md').trim(), '# Claude Code instructions\n\n@AGENTS.md');
});

test('the Solana skill is pinned to a commit and content hash', () => {
  const lock = JSON.parse(read('skills-lock.json'));
  assert.deepEqual(Object.keys(lock.skills), ['solana-dev']);
  const skill = lock.skills['solana-dev'];
  assert.equal(skill.source, 'solana-foundation/solana-dev-skill');
  assert.match(skill.commit, /^[0-9a-f]{40}$/);
  assert.equal(skill.ref, skill.commit);
  assert.match(skill.computedHash, /^[0-9a-f]{64}$/);
  const readme = read('README.md');
  assert.ok(
    readme.includes(`solana-foundation/solana-dev-skill@${skill.commit}`),
    'README pins the same commit',
  );
});

test('every npm script the README documents exists and points at a file in the repository', () => {
  const scripts: Record<string, string> = JSON.parse(read('package.json')).scripts;
  const documented = new Set(
    [...read('README.md').matchAll(/(?:npm run |`)(example:[\w-]+|starter(?::[\w-]+)?)(?=[\s`])/g)].map(
      (match) => match[1] ?? '',
    ),
  );
  assert.ok(documented.size >= 7);
  for (const name of documented) {
    assert.ok(scripts[name], `README names npm run ${name}`);
    const file = scripts[name]?.split(' ').find((part) => part.endsWith('.ts'));
    assert.ok(file && existsSync(new URL(`../${file}`, import.meta.url)), `${name} runs ${file}`);
  }
});

test('AGENTS.md public entry points exist', () => {
  const agents = read('AGENTS.md');
  const line = agents.split('\n').find((l) => l.startsWith('Public entry points are')) ?? '';
  const entries = [...line.matchAll(/`([\w/-]+\.ts)`/g)].map((match) => match[1] ?? '');
  assert.ok(entries.length >= 5);
  for (const entry of entries) assert.ok(existsSync(new URL(`../${entry}`, import.meta.url)), entry);
});
