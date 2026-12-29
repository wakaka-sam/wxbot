import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const RESERVED_TOP_KEYS = new Set([
  'model',
  'approval_policy',
  'default_permissions',
  'project_doc_max_bytes',
  'allow_login_shell',
]);

const RESERVED_FEATURE_KEYS = new Set([
  'shell_tool',
  'unified_exec',
  'multi_agent',
  'skill_search',
  'network_proxy',
  'skip_host_skill_discovery',
  'apps',
  'remote_plugin',
  'plugins',
  'hooks',
  'skill_mcp_dependency_install',
]);

const DEFAULT_FEATURE_LINES = [
  'shell_tool = true',
  'unified_exec = true',
  'multi_agent = true',
  'skill_search = true',
  'network_proxy = true',
  'skip_host_skill_discovery = true',
  '# Shared deployment login must not expose its private connected applications.',
  'apps = false',
  'remote_plugin = false',
  'plugins = false',
  'hooks = false',
  'skill_mcp_dependency_install = false',
];

function stripInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function unquoteTomlString(raw) {
  const cleaned = stripInlineComment(raw);
  if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
    try { return JSON.parse(cleaned); } catch { return cleaned.slice(1, -1); }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'")) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
}

function isReservedSection(header) {
  const name = header.replace(/^\[+|\]+$/g, '').trim().toLowerCase();
  return name === 'permissions'
    || name.startsWith('permissions.')
    || name === 'projects'
    || name.startsWith('projects.')
    || name === 'agents'
    || name.startsWith('agents.');
}

export function parseCodexProviderToml(raw) {
  const text = String(raw || '');
  const topLines = [];
  const featureLines = [];
  const extraSections = [];
  let currentSection = null;
  let currentBlock = null;
  let modelProvider = null;
  let reasoningEffort = null;
  let webSearch = null;
  let hasExplicitNoOpenAiAuth = false;
  let hasProviderSection = false;

  const flushSection = () => {
    if (currentBlock && currentBlock.lines.length) {
      extraSections.push(currentBlock.lines.join('\n'));
    }
    currentBlock = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      flushSection();
      currentSection = trimmed.replace(/^\[+|\]+$/g, '').trim();
      const lower = currentSection.toLowerCase();
      if (lower.startsWith('model_providers.')) hasProviderSection = true;
      if (lower !== 'features' && !isReservedSection(trimmed)) {
        currentBlock = { header: currentSection, lines: [trimmed] };
      }
      continue;
    }

    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      if (currentBlock) currentBlock.lines.push(trimmed);
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();

    if (!currentSection) {
      if (key === 'model_provider') {
        modelProvider = unquoteTomlString(value);
        topLines.push(`model_provider = ${JSON.stringify(modelProvider)}`);
      } else if (key === 'model_reasoning_effort') {
        reasoningEffort = unquoteTomlString(value);
      } else if (key === 'web_search') {
        webSearch = unquoteTomlString(value);
      } else if (key === 'review_model') {
        // review_model follows the active assistant model so /model switches stay consistent.
      } else if (!RESERVED_TOP_KEYS.has(key)) {
        topLines.push(trimmed);
      }
      continue;
    }

    if (currentSection.toLowerCase() === 'features') {
      if (!RESERVED_FEATURE_KEYS.has(key)) featureLines.push(trimmed);
      continue;
    }

    if (currentBlock) {
      if (currentSection.toLowerCase().startsWith('model_providers.')
        && key === 'requires_openai_auth'
        && stripInlineComment(value).toLowerCase() === 'false') {
        hasExplicitNoOpenAiAuth = true;
      }
      currentBlock.lines.push(trimmed);
    }
  }
  flushSection();

  return {
    raw: text,
    version: createHash('sha256').update(text).digest('hex'),
    modelProvider,
    reasoningEffort,
    webSearch,
    topLines,
    featureLines,
    extraSections,
    requiresOpenAiAuth: !(hasExplicitNoOpenAiAuth && (modelProvider || hasProviderSection)),
  };
}

export async function loadCodexProviderConfig(configPath = process.env.PLATFORM_CODEX_PROVIDER_CONFIG) {
  if (!configPath || !String(configPath).trim()) return null;
  try {
    const raw = await readFile(String(configPath).trim(), 'utf8');
    return parseCodexProviderToml(raw);
  } catch {
    throw new Error('Codex 模型提供方配置不可用，请管理员检查 PLATFORM_CODEX_PROVIDER_CONFIG');
  }
}

export function catalogConfig(model, providerConfig) {
  const lines = [];
  if (providerConfig?.topLines?.length) lines.push(...providerConfig.topLines);
  lines.push(`model = ${JSON.stringify(model)}`);
  lines.push(`review_model = ${JSON.stringify(model)}`);
  if (providerConfig?.featureLines?.length) {
    lines.push('', '[features]', ...providerConfig.featureLines);
  }
  if (providerConfig?.extraSections?.length) {
    lines.push('', ...providerConfig.extraSections.flatMap((section, i) => (i ? ['', section] : [section])));
  }
  return `${lines.join('\n')}\n`;
}

function applyApiKeyOverride(extraSections, apiKeyOverride) {
  if (!apiKeyOverride || !String(apiKeyOverride).trim()) return extraSections || [];
  const tokenLine = `experimental_bearer_token = ${JSON.stringify(String(apiKeyOverride).trim())}`;
  return (extraSections || []).map(section => {
    const lines = section.split('\n');
    const header = (lines[0] || '').trim().toLowerCase();
    if (!header.startsWith('[model_providers.')) return section;
    let replaced = false;
    const next = lines.map(line => {
      if (/^\s*experimental_bearer_token\s*=/.test(line)) {
        replaced = true;
        return tokenLine;
      }
      return line;
    });
    if (!replaced) next.push(tokenLine);
    return next.join('\n');
  });
}

// The outer bubblewrap mount namespace separates assistants. This inner Codex
// profile confines commands and keeps the shared model login out of tool reads.
export function agentConfig(model, proxyPort, { providerConfig = null, reasoningEffort = process.env.PLATFORM_CODEX_REASONING_EFFORT, apiKeyOverride = null } = {}) {
  const effort = String(reasoningEffort || providerConfig?.reasoningEffort || 'medium').trim() || 'medium';
  const webSearch = String(providerConfig?.webSearch || 'live').trim() || 'live';
  const topLines = [];
  if (providerConfig?.topLines?.length) topLines.push(...providerConfig.topLines);
  topLines.push(`model = ${JSON.stringify(model)}`);
  if (providerConfig) topLines.push(`review_model = ${JSON.stringify(model)}`);
  topLines.push(
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    'approval_policy = "never"',
    'default_permissions = "assistant"',
    `web_search = ${JSON.stringify(webSearch)}`,
    'project_doc_max_bytes = 32768',
    'allow_login_shell = false',
  );

  const featureLines = [...DEFAULT_FEATURE_LINES, ...(providerConfig?.featureLines || [])];
  const sections = [
    topLines.join('\n'),
    ['[features]', ...featureLines].join('\n'),
    ...applyApiKeyOverride(providerConfig?.extraSections, apiKeyOverride),
    `[projects."/workspace"]
trust_level = "untrusted"

[agents]
max_threads = 2

[permissions.assistant]
extends = ":workspace"

[permissions.assistant.filesystem]
"/home/assistant" = "read"
"/home/assistant/.cache" = "write"
"/home/assistant/.local" = "write"
"/home/assistant/.npm" = "write"
"/home/assistant/.codex" = "deny"
"/home/assistant/.codex/skills" = "read"

[permissions.assistant.network]
enabled = true
proxy_url = "http://127.0.0.1:${proxyPort}"
enable_socks5 = false
allow_local_binding = false
allow_upstream_proxy = false

[permissions.assistant.network.domains]
"*" = "allow"`,
  ];

  return `${sections.join('\n\n')}\n`;
}
