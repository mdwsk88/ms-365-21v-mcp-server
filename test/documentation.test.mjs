import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = file => fs.readFileSync(new URL(file, root), 'utf8');

test('Claude Code onboarding uses a valid HTTP MCP configuration', () => {
  const readme = read('README.md');
  const snippets = [...readme.matchAll(/```json\s*\n([\s\S]*?)\n```/g)]
    .map(match => JSON.parse(match[1]));
  const config = snippets.find(snippet => snippet.mcpServers?.['ms365-21v']);
  assert.ok(config, 'README must include the Claude Code MCP configuration');
  assert.deepEqual(config.mcpServers['ms365-21v'], {
    type: 'http',
    url: 'https://your-mcp-host.example.cn/mcp'
  });
});

test('Docker defaults match main metadata and onboarding documents pin the stable release', () => {
  const { version } = JSON.parse(read('package.json'));
  const tag = `v${version}`;
  const image = 'ghcr.io/mdwsk88/ms-365-21v-mcp-server';
  const imageLine = read('docker-compose.release.yml')
    .split('\n')
    .map(line => line.trim())
    .find(line => line.startsWith('image: '));
  assert.equal(imageLine, `image: ${image}:\${MCP_IMAGE_TAG:-${tag}}`);

  // Main's source/version metadata and published stable maintenance releases can differ.
  const stableTag = 'v0.2.1';
  const project = 'https://github.com/mdwsk88/ms-365-21v-mcp-server';
  for (const file of ['README.md', 'README.en.md', 'docs/CONTAINER.md']) {
    const contents = read(file);
    assert.ok(contents.split('\n').some(line =>
      line.includes('`main`') && line.includes(`${tag}`)),
    `${file} must explain the raw main Compose default`);
    assert.ok(contents.includes(`${image}:${stableTag}`), `${file} must show the published stable image`);
    assert.ok(contents.includes(`MCP_IMAGE_TAG=${stableTag}`), `${file} must pin fresh installations to the stable image`);
    assert.ok(contents.includes(`${project}/releases/tag/${stableTag}`), `${file} must link the stable release and upgrade notes`);
    assert.match(contents, /不要降级|请勿降级|do not downgrade/i, `${file} must warn against downgrading newer deployments`);
  }
  for (const file of ['README.md', 'README.en.md']) {
    assert.ok(read(file).includes(`${project}/blob/${stableTag}/docs/CONTAINER.md`),
      `${file} must link the tagged container guide`);
  }
  const container = read('docs/CONTAINER.md');
  assert.ok(container.includes(`git clone --branch ${stableTag} `));
  if (tag !== stableTag) {
    assert.ok(!container.includes(`git clone --branch ${tag} `),
      'fresh Docker setup must not clone the older main-version tag');
  }
  for (const asset of ['docker-compose.release.yml', 'env.example']) {
    assert.ok(container.includes(`${project}/releases/download/${stableTag}/${asset}`));
  }
  assert.ok(container.includes('MCP_OAUTH_REDIRECT_HOSTS'), 'container guide must explain the OAuth upgrade requirement');
});

test('server.json matches the release version and the image ownership label', () => {
  const { version } = JSON.parse(read('package.json'));
  const server = JSON.parse(read('server.json'));
  assert.equal(server.version, version, 'server.json version must match package.json');
  assert.ok(server.packages.length > 0);
  for (const entry of server.packages) {
    assert.ok(entry.identifier.endsWith(`:v${version}`), `${entry.identifier} must use the v${version} image tag`);
  }
  const label = read('Dockerfile').match(/io\.modelcontextprotocol\.server\.name="([^"]+)"/)?.[1];
  assert.equal(label, server.name, 'the image label lets the MCP Registry verify ownership');
});
