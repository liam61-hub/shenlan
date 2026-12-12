import { randomUUID } from 'node:crypto';
import {
  canonicalizePermissionPath, expandHome, listPermissionRules, revokePermissionRule,
  savePermissionRule, validatePermissionRule,
  type Lang, type PermissionEffect, type PermissionMatcher, type PermissionRule,
  type PermissionScope, type ScopedPermissionContext,
} from '@shenlan/core';
import { listShellGrants, revokeShellGrant } from '../shell-grants.js';

const SCOPES = ['session', 'project', 'user'] as const;
const NAME = /^[a-zA-Z0-9_.-]{1,128}$/u;
const sessionRules: PermissionRule[] = [];
let sessionId = randomUUID();

export function resetPermissionSession(): void {
  sessionRules.length = 0;
  sessionId = randomUUID();
}

export function permissionContext(project: string): ScopedPermissionContext {
  return { project, sessionId, sessionRules };
}

async function addRule(scope: PermissionScope, effect: PermissionEffect, matcher: PermissionMatcher, project: string): Promise<PermissionRule> {
  const rule: PermissionRule = { id: randomUUID(), scope, effect, matcher, createdAt: new Date().toISOString() };
  if (scope !== 'user') rule.project = canonicalizePermissionPath(project);
  if (scope === 'session') rule.sessionId = sessionId;
  if ((scope !== 'user' && !rule.project) || !validatePermissionRule(rule)) throw new Error('Invalid rule');
  if (scope !== 'session') return savePermissionRule(rule);
  if (sessionRules.length >= 2000) throw new Error('Session rule limit reached');
  sessionRules.push(rule);
  return rule;
}

export function rememberPermission(scope: PermissionScope, matcher: PermissionMatcher, project: string): Promise<PermissionRule> {
  return addRule(scope, 'allow', matcher, project);
}

function display(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

function commandMatch(file: string, argv: readonly string[], cwd: string, prefix: boolean): string {
  return [file, ...argv].map(display).join(' ') + (prefix ? ' …' : '') + ' @ ' + display(cwd);
}

function displayMatcher(matcher: PermissionMatcher): string {
  switch (matcher.kind) {
    case 'tool': return 'tool ' + display(matcher.toolName);
    case 'path': return 'path ' + matcher.toolName + ' ' + display(matcher.path);
    case 'mcp': return 'mcp ' + display(matcher.server) + ' ' + display(matcher.toolName);
    case 'shell-exact': return matcher.kind + ' ' + commandMatch(matcher.executable, matcher.argv, matcher.cwd, false);
    case 'shell-prefix': return matcher.kind + ' ' + commandMatch(matcher.executable, matcher.argvPrefix, matcher.cwd, true);
  }
}

function parseMatcher(kind: string | undefined, args: string[], effect: PermissionEffect, cwd: string): PermissionMatcher | undefined {
  const [first, second] = args;
  if (kind === 'tool' && effect !== 'allow' && args.length === 1 && first && NAME.test(first)) {
    return { kind, toolName: first };
  }
  if (kind === 'mcp' && args.length === 2 && first && second && NAME.test(first) && NAME.test(second)) {
    return { kind, server: first, toolName: second };
  }
  if (kind === 'path' && (first === 'edit' || first === 'write') && second) {
    const path = canonicalizePermissionPath(expandHome(args.slice(1).join(' ')), cwd);
    if (path) return { kind, toolName: first, path };
  }
}

interface RuleRow {
  id: string;
  text: string;
  revoke: () => boolean | Promise<boolean>;
}

function listRules(project: string, selected: readonly PermissionScope[], language: Lang): { rows: RuleRow[]; errors: string[] } {
  const zh = language === 'zh-CN';
  const rows: RuleRow[] = [];
  const errors: string[] = [];
  const root = canonicalizePermissionPath(project);
  for (const scope of selected) {
    const store = scope === 'session'
      ? { rules: sessionRules.filter(rule => rule.project === root) }
      : listPermissionRules(scope, scope === 'project' ? project : undefined);
    if ('error' in store && store.error) {
      errors.push(zh ? `  无法读取 ${scope} 权限规则` : `  Unable to read ${scope} permission rules`);
    }
    for (const rule of store.rules) rows.push({
      id: rule.id,
      text: `  ${rule.id}  ${scope} ${rule.effect} ${displayMatcher(rule.matcher)} [${scope === 'session' ? (zh ? '临时' : 'temporary') : (zh ? '已保存' : 'saved')}]`,
      revoke: () => {
        if (scope !== 'session') return revokePermissionRule(rule.id, scope, scope === 'project' ? project : undefined);
        const index = sessionRules.indexOf(rule);
        if (index < 0) return false;
        sessionRules.splice(index, 1);
        return true;
      },
    });
  }
  if (selected.includes('project')) {
    const legacy = listShellGrants(project);
    if (legacy.error) errors.push(zh ? `  旧版命令授权无法使用（${legacy.error}）` : `  Legacy Shell grants are unavailable (${legacy.error})`);
    for (const grant of legacy.grants) rows.push({
      id: grant.id,
      text: `  ${grant.id}  project allow shell-${grant.kind} ${commandMatch(grant.file, grant.argv, grant.cwd, grant.kind === 'prefix')} [${zh ? '旧版' : 'legacy'}]`,
      revoke: () => revokeShellGrant(project, grant.id),
    });
  }
  return { rows, errors };
}

export async function permissionsCommand(
  args: string[], project: string, language: Lang, cwd = project,
): Promise<{ content: string; kind?: 'success' | 'error' | 'warning' }> {
  const zh = language === 'zh-CN';
  const [action = 'list', scopeOrId, effect, matcher, ...target] = args;
  const scope = SCOPES.find(value => value === scopeOrId);
  const usage = (zh ? '用法：\n' : 'Usage:\n')
    + '/permissions list [session|project|user]\n/permissions inspect|revoke <id>\n'
    + '/permissions add <session|project|user> <allow|ask|deny> path <write|edit> <file>\n'
    + '/permissions add <scope> <effect> mcp <server> <tool>\n'
    + '/permissions add <scope> <ask|deny> tool <tool>';
  try {
    if (action === 'add' && scope && (effect === 'allow' || effect === 'ask' || effect === 'deny')) {
      const parsed = parseMatcher(matcher, target, effect, cwd);
      if (parsed) {
        const rule = await addRule(scope, effect, parsed, project);
        return { content: zh ? `权限规则已添加 ${rule.id}` : `Permission rule added ${rule.id}`, kind: 'success' };
      }
    }
    if (action === 'list' && args.length <= 2 && (!scopeOrId || scope)) {
      const { rows, errors } = listRules(project, scope ? [scope] : SCOPES, language);
      return { content: [...(rows.length ? rows.map(row => row.text)
        : [zh ? '  没有权限规则' : '  No permission rules']), ...errors, usage].join('\n'), kind: errors.length ? 'warning' : undefined };
    }
    if ((action === 'inspect' || action === 'revoke') && scopeOrId && args.length === 2) {
      const { rows, errors } = listRules(project, SCOPES, language);
      const matches = rows.filter(row => row.id === scopeOrId);
      if (matches.length === 1) {
        if (action === 'inspect') return { content: matches[0]!.text };
        if (await matches[0]!.revoke()) {
          return { content: zh ? `权限规则已撤销 ${scopeOrId}` : `Permission rule revoked ${scopeOrId}`, kind: 'success' };
        }
      }
      return { content: [zh ? '未找到唯一的权限规则' : 'No unique permission rule found', ...errors].join('\n'), kind: 'warning' };
    }
  } catch {
    return { content: zh ? '权限规则更新失败，未完成操作。' : 'The permission rule operation could not be completed.', kind: 'error' };
  }
  return { content: usage, kind: 'error' };
}
