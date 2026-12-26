import type { SessionConfigOption, SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import {
  catalogModel, modelEffortFor, resolveActiveModelConnection, resolveModelConfig, setAgentConfig,
  type ReasoningEffort, type ShenlanConfig,
} from '@shenlan/core';
import { buildModelOptions, setModelEffort } from '../commands/model.js';
import {
  enableAuto, getEffectiveModel, getLockedModel, getPolicy, lockModel, resetSessionSticky,
} from '../router.js';

function modelChoiceOptions(config: ShenlanConfig): {
  options: SessionConfigSelectOption[];
  currentValue: string;
} {
  const activeConnection = resolveActiveModelConnection(config);
  const options: SessionConfigSelectOption[] = [];
  const seen = new Set<string>();
  const add = (value: string, name = value, description?: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    options.push({ value, name, ...(description ? { description } : {}) });
  };

  if (!activeConnection) add('auto', 'Auto (default)', 'Automatic model routing');
  for (const entry of buildModelOptions(config)) {
    if (entry.kind === 'model') add(entry.model, entry.model, entry.group);
  }
  if (activeConnection) add(activeConnection.model, activeConnection.model, activeConnection.name);
  else add(resolveModelConfig(config).model);

  const currentValue = activeConnection
    ? activeConnection.model
    : getPolicy() === 'manual' && getLockedModel()
      ? getLockedModel()!
      : 'auto';
  if (!seen.has(currentValue)) add(currentValue);

  return { options, currentValue };
}

function effortConfigOption(config: ShenlanConfig, currentModel: string): SessionConfigOption | null {
  if (currentModel === 'auto') return null;
  const levels = catalogModel(currentModel)?.effortLevels;
  if (!levels?.length) return null;
  const options: SessionConfigSelectOption[] = [
    { value: 'default', name: 'Default' },
    ...levels.map(level => ({ value: level, name: level })),
  ];
  const currentValue = modelEffortFor(config, currentModel) ?? 'default';
  return {
    id: 'thought_level',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue,
    options,
  };
}

/** Build ACP session configOptions from the worker's current Shenlan config and routing state. */
export function buildAcpConfigOptions(config: ShenlanConfig): SessionConfigOption[] {
  const { options, currentValue } = modelChoiceOptions(config);
  const result: SessionConfigOption[] = [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    options,
  }];
  const effort = effortConfigOption(config, currentValue);
  if (effort) result.push(effort);
  return result;
}

/** Apply an ACP config option update in memory for the current session; null on invalid input. */
export function applyAcpConfigOption(
  config: ShenlanConfig,
  configId: string,
  value: string,
): SessionConfigOption[] | null {
  const current = buildAcpConfigOptions(config);
  const target = current.find(option => option.id === configId);
  if (!target || target.type !== 'select') return null;
  const allowed = target.options.some(entry => 'value' in entry && entry.value === value);
  if (!allowed) return null;

  if (configId === 'model') {
    if (value === 'auto') {
      enableAuto();
    } else {
      lockModel(value);
    }
    resetSessionSticky();
    setAgentConfig(config, getEffectiveModel());
    return buildAcpConfigOptions(config);
  }

  if (configId === 'thought_level') {
    const currentModel = getPolicy() === 'manual' && getLockedModel() ? getLockedModel()! : getEffectiveModel();
    setModelEffort(config, currentModel, value as ReasoningEffort | 'default', false);
    return buildAcpConfigOptions(config);
  }

  return null;
}
