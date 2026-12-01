export interface CommandGrant {
  key: string;
  label: string;
  family: boolean;
}

/** A family grant is only offered for a small set of stable command forms. */
export function commandGrant(command: string): CommandGrant {
  const exact = command.trim();
  const stable = /^(?:git (?:status|diff|log)(?: (?:--short|--stat|--oneline|--name-only|--name-status|--porcelain(?:=v1)?))*|npm test|npm run [a-z0-9:_-]+)$/i;
  if (stable.test(exact)) {
    const base = /^(git (?:status|diff|log)|npm test|npm run [a-z0-9:_-]+)/i.exec(exact)![1]!;
    return { key: base.toLowerCase(), label: base, family: true };
  }
  return { key: exact, label: exact, family: false };
}

export function commandMatchesGrant(command: string, grant: CommandGrant): boolean {
  const current = commandGrant(command);
  return grant.family ? current.family && current.key === grant.key : current.key === grant.key;
}
