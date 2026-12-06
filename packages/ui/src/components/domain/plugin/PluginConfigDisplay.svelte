<script lang="ts">
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { AGY_TARGET_PROTOCOLS } from '$components/domain/agy-router/model-bindings';
  import { agyBindingId } from '@plugins/agy-router/server/config';
  import { createFormatter, isVirtualField } from '$utils/field-transform';
  import { loadCodexGatewayTargets, type CodexGatewayTarget } from '$components/domain/codex-router/gateway-targets';
  import {
    collectSchemaFieldNames,
    displayConfigValue,
    displayModelBindings,
    hasDisplayValue,
    shouldRenderFallbackField,
    shouldShowField,
  } from './plugin-config-display-utils';

  /**
   * 通用的插件配置展示组件
   *
   * 功能：
   * 1. 智能地格式化显示插件参数
   * 2. 支持虚拟字段的反向展示
   * 3. 使用翻译系统翻译标签和选项
   * 4. 适用于所有插件
   */
  let { schema = [], config = {}, pluginName = '' }: { schema?: any[]; config?: Record<string, any>; pluginName?: string } = $props();
  const translate = (label: string) => getPluginText(label, pluginName, $_);
  let targets = $state<CodexGatewayTarget[] | null>(null);
  let targetsFailed = $state(false);
  const needsTargets = $derived(
    (pluginName === 'codex-router' && (hasDisplayValue(config.models) || hasDisplayValue(config.collaborationRelay)))
    || (pluginName === 'agy-router' && hasDisplayValue(config.models))
  );
  $effect(() => {
    if (!needsTargets) return;
    let active = true;
    targets = null;
    targetsFailed = false;
    void loadCodexGatewayTargets().then(next => { if (active) targets = next; })
      .catch(() => { if (active) targetsFailed = true; });
    return () => { active = false; };
  });

  function displayTarget(target: { type: 'route' | 'service'; id: string }): string {
    const kind = translate(`editor.${target.type}`);
    const match = targets?.find(candidate => candidate.type === target.type && candidate.id === target.id);
    if (match) return `${kind}: ${match.label}`;
    if (targetsFailed) return `${kind}: ${translate('editor.targetsError')} (${target.id})`;
    if (targets === null) return `${kind}: ${$_('common.loading')}`;
    return `${kind}: ${translate('editor.targetUnavailable')} (${target.id})`;
  }

  interface DisplayItem {
    label: string;
    value: string;
  }

  let displayItems = $derived($isLoading ? [] : formatConfigForDisplay(schema, config));

  /**
   * 格式化配置为可显示的项列表
   */
  function formatConfigForDisplay(schema: any[], config: Record<string, any>): DisplayItem[] {
    if (!schema || schema.length === 0 || !config || Object.keys(config).length === 0) {
      return [];
    }

    const items: DisplayItem[] = [];
    const processedFields = new Set<string>();
    const schemaFieldNames = collectSchemaFieldNames(schema);
    const showIfContext = buildShowIfContext(schema, config);

    for (const field of schema) {
      // 虚拟字段：使用 formatter 将实际字段值转换回虚拟字段显示格式
      if (isVirtualField(field)) {
        const formatter = field.fieldTransform ? createFormatter(field.fieldTransform) : null;

        if (formatter) {
          const virtualValue = formatter(null, config);

          if (virtualValue) {
            const displayValue = formatFieldValue(field, virtualValue);
            items.push({
              label: translate(field.label),
              value: displayValue
            });

            // 标记虚拟字段对应的实际字段为已处理
            if (field.fieldTransform?.fields) {
              field.fieldTransform.fields.forEach((f: string) => processedFields.add(f));
            }
          }
        }
      }
      // 普通字段
      else if (hasDisplayValue(config[field.name]) && !processedFields.has(field.name) && shouldShowField(field, showIfContext)) {
        const displayValue = formatFieldValue(field, config[field.name]);
        items.push({
          label: translate(field.label),
          value: displayValue
        });
        processedFields.add(field.name);
      }
    }

    // 处理 schema 中未定义但存在于 config 中的字段
    for (const [key, value] of Object.entries(config)) {
      if (shouldRenderFallbackField(key, value, processedFields, schemaFieldNames)) {
        items.push({
          label: key,
          value: displayConfigValue(value)
        });
      }
    }

    return items;
  }

  function buildShowIfContext(schema: any[], config: Record<string, any>): Record<string, any> {
    const context: Record<string, any> = { ...config };

    for (const field of schema) {
      if (!isVirtualField(field) || !field.fieldTransform) continue;

      const formatter = createFormatter(field.fieldTransform);
      if (!formatter) continue;

      const virtualValue = formatter(null, config);
      if (virtualValue !== undefined && virtualValue !== null && virtualValue !== '') {
        context[field.name] = virtualValue;
      }
    }

    return context;
  }

  /**
   * 根据字段类型格式化显示值
   */
  function formatFieldValue(field: any, value: any): string {
    if (pluginName === 'agy-router' && field.name === 'models' && Array.isArray(value)) {
      return value.map(binding => {
        if (!binding || (typeof binding.alias !== 'string' && typeof binding.source !== 'string') || !binding.target || !['route', 'service'].includes(binding.target.type)) {
          return displayConfigValue(binding);
        }
        const id = agyBindingId(binding);
        const source = binding.label ? `${binding.label} (${id})` : id;
        const protocol = AGY_TARGET_PROTOCOLS[binding.target.protocol as keyof typeof AGY_TARGET_PROTOCOLS] ?? binding.target.protocol;
        const mode = translate(typeof binding.source === 'string' ? 'editor.modeReplaceTag' : 'editor.modeAddTag');
        const roles = [
          ...(binding.orchestratorPlanner ? [translate('editor.rolePlannerShort')] : []),
          ...(binding.orchestratorExecutor ? [translate('editor.roleExecutorShort')] : []),
        ];
        const roleSummary = roles.length ? ` · ${roles.join(' / ')}` : '';
        return `${mode}: ${source} → ${binding.model} · ${protocol} · ${displayTarget(binding.target)} · ${binding.contextWindow} tokens${roleSummary}`;
      }).join('\n');
    }

    if (pluginName === 'codex-router' && field.name === 'models') {
      return displayModelBindings(value, displayTarget, mode => translate(mode === 'add' ? 'editor.addModel' : 'editor.replaceModel'));
    }

    if (pluginName === 'codex-router' && field.name === 'collaborationRelay') {
      const target = value?.target;
      if (!target || !['route', 'service'].includes(target.type)) return displayConfigValue(value);
      return `${value.model} · Responses · ${displayTarget(target)}`;
    }

    // select: 显示翻译后的选项标签
    if (field.type === 'select' && field.options) {
      const option = field.options.find((opt: any) => opt.value === value);
      return option ? translate(option.label) : displayConfigValue(value);
    }

    // multiselect: 显示翻译后的选项标签列表
    if (field.type === 'multiselect' && field.options && Array.isArray(value)) {
      const labels = value.map(v => {
        const option = field.options.find((opt: any) => opt.value === v);
        return option ? translate(option.label) : displayConfigValue(v);
      });
      return labels.join(', ');
    }

    // boolean: 显示翻译后的是/否
    if (field.type === 'boolean') {
      return value ? $_('common.yes') : $_('common.no');
    }

    // json: 格式化 JSON
    if (field.type === 'json' && typeof value === 'object') {
      return JSON.stringify(value, null, 2);
    }

    if (field.type === 'model_mapping' && Array.isArray(value)) {
      return value
        .filter((item: unknown) => {
          if (!item || typeof item !== 'object') return false;
          const mapping = item as { source?: unknown; target?: unknown };
          return typeof mapping.source === 'string' && typeof mapping.target === 'string';
        })
        .map((item) => {
          const mapping = item as { source: string; target: string; catalogModel?: { provider: string; model: string } };
          const identity = mapping.catalogModel;
          const catalog = identity && typeof identity.provider === 'string' && typeof identity.model === 'string'
            ? ` · ${translate('modelMapping.catalogLabel')}: ${identity.provider}/${identity.model}` : '';
          return `${mapping.source} → ${mapping.target}${catalog}`;
        })
        .join(', ');
    }

    // 其他类型：直接转字符串
    return displayConfigValue(value);
  }
</script>

{#if displayItems.length > 0}
  <div class="space-y-1.5" data-testid="plugin-config-summary">
    {#each displayItems as item}
      <div class="grid grid-cols-[minmax(80px,auto)_1fr] min-w-0 gap-2 border-l border-carbon-600 pl-2 text-xs">
        <span class="font-mono uppercase tracking-command text-zinc-500">{item.label}:</span>
        <span class="min-w-0 font-mono text-zinc-300 break-all whitespace-pre-line">{item.value}</span>
      </div>
    {/each}
  </div>
{/if}
