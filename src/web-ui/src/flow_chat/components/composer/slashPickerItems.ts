/**
 * Slash picker catalog: item shapes and pure builders shared by the composer
 * slash-command palette. Extracted from ChatInput to keep the composer shell
 * focused on orchestration; the palette UI lives in SlashCommandPicker.tsx.
 */
import type { SlashActionId } from '../../utils/slashActionSelection';
import type {
  NativePromptCommandDescriptor,
} from '@/infrastructure/api/service-api/ExternalSourcesAPI';
import {
  buildExternalPromptCommandItems,
  type ExternalPromptCommandItem,
} from '../../utils/externalPromptCommands';
import type { MCPPromptMessage } from '@/infrastructure/api/service-api/MCPAPI';

export type SlashActionItem = {
  kind: 'action';
  id: SlashActionId;
  command: string;
  label: string;
};

export type SlashMcpPromptItem = {
  kind: 'mcpPrompt';
  id: string;
  command: string;
  label: string;
  serverId: string;
  serverName: string;
  promptName: string;
  description?: string;
  arguments: Array<{
    name: string;
    required: boolean;
    description?: string;
  }>;
};

export type SlashAcpCommandItem = {
  kind: 'acpCommand';
  id: string;
  command: string;
  label: string;
};

export type SlashSkillItem = {
  kind: 'skill';
  id: string;
  command: string;
  label: string;
  skillName: string;
};

export type SlashExternalPromptCommandItem = ExternalPromptCommandItem & {
  kind: 'externalCommand';
};

export type SlashPickerItem =
  | SlashActionItem
  | SlashMcpPromptItem
  | SlashAcpCommandItem
  | SlashSkillItem
  | SlashExternalPromptCommandItem;

export function toSlashExternalPromptCommands(
  snapshot: Parameters<typeof buildExternalPromptCommandItems>[0],
): SlashExternalPromptCommandItem[] {
  return buildExternalPromptCommandItems(snapshot).map(item => ({
    ...item,
    kind: 'externalCommand' as const,
  }));
}

export function nativePromptCommandCandidateId(
  kind: Exclude<SlashPickerItem['kind'], 'externalCommand'>,
  id: string,
): string {
  return `openbitfun.desktop:${kind}:${id}`;
}

export function toNativePromptCommandDescriptor(
  item: Exclude<SlashPickerItem, SlashExternalPromptCommandItem>,
): NativePromptCommandDescriptor {
  const command = item.command;
  const commandName = command.slice(1).split(/\s+/, 1)[0]?.toLowerCase() ?? '';
  const behaviorVersion = item.kind === 'mcpPrompt'
    ? JSON.stringify({
        kind: item.kind,
        serverId: item.serverId,
        promptName: item.promptName,
        arguments: item.arguments.map(argument => ({
          name: argument.name,
          required: argument.required,
        })),
      })
    : JSON.stringify(item.kind === 'skill'
        ? { kind: item.kind, id: item.id, skillName: item.skillName }
        : { kind: item.kind, id: item.id, command });
  return {
    commandName,
    candidateId: nativePromptCommandCandidateId(item.kind, item.id),
    behaviorVersion,
  };
}

export function getCharacterCount(text: string): number {
  return Array.from(text).length;
}

export function buildMcpPromptSlashCommand(serverId: string, promptName: string): string {
  return `/${serverId}:${promptName}`;
}

export function parseSlashArguments(input: string): string[] {
  const matches = input.match(/"([^"]*)"|'([^']*)'|[^\s]+/g) || [];
  return matches.map(token => {
    if (
      (token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith('\'') && token.endsWith('\''))
    ) {
      return token.slice(1, -1);
    }
    return token;
  });
}

export function renderMcpPromptContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (!content || typeof content !== 'object') {
    return '[Unsupported MCP prompt content]';
  }

  const block = content as Record<string, unknown>;
  const type = typeof block.type === 'string' ? block.type : undefined;

  if (type === 'text' && typeof block.text === 'string') {
    return block.text;
  }

  if (type === 'image') {
    return `[Image${typeof block.mimeType === 'string' ? `: ${block.mimeType}` : ''}]`;
  }

  if (type === 'audio') {
    return `[Audio${typeof block.mimeType === 'string' ? `: ${block.mimeType}` : ''}]`;
  }

  if (type === 'resource_link') {
    const uri = typeof block.uri === 'string' ? block.uri : 'unknown';
    const name = typeof block.name === 'string' ? block.name : undefined;
    return name ? `[Resource Link: ${name} (${uri})]` : `[Resource Link: ${uri}]`;
  }

  if (type === 'resource' && block.resource && typeof block.resource === 'object') {
    const resource = block.resource as Record<string, unknown>;
    const resourceText =
      typeof resource.text === 'string'
        ? resource.text
        : typeof resource.content === 'string'
          ? resource.content
          : undefined;
    if (resourceText) {
      return resourceText;
    }
    const uri = typeof resource.uri === 'string' ? resource.uri : 'unknown';
    return `[Resource: ${uri}]`;
  }

  return '[Unsupported MCP prompt content]';
}

export function renderMcpPromptMessages(messages: MCPPromptMessage[]): string {
  return messages
    .map(message => {
      const text = renderMcpPromptContent(message.content).trim();
      if (!text) {
        return '';
      }

      switch (message.role) {
        case 'system':
          return text;
        case 'user':
          return `User: ${text}`;
        case 'assistant':
          return `Assistant: ${text}`;
        default:
          return `${message.role}: ${text}`;
      }
    })
    .filter(Boolean)
    .join('\n\n');
}
