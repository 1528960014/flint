/**
 * Tool card registry.
 * Maps tool configs to components.
 */

import { createLogger } from '@/shared/utils/logger';
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';
import { isMcpToolName } from '@/infrastructure/mcp/toolName';
import { isOrchestrationWorkerToolName } from './orchestrationWorkerTool';
import type { ToolNameForOwner } from '@openbitfun/flow-chat-presentation/registry';
import type { JSXElementConstructor } from 'react';
import type { ToolCardProps } from '../types/flow-chat';

type CompatibilityStandardToolName = 'AgentInterrupt' | 'AgentDelete' | 'FinalizeMiniApp';
type CompatibilityProductToolName = 'Task' | 'InitMiniApp';
type StandardToolCardRegistry = Record<
  ToolNameForOwner<'standard'>,
  JSXElementConstructor<ToolCardProps>
> &
  Partial<Record<CompatibilityStandardToolName, JSXElementConstructor<ToolCardProps>>>;
type ProductToolCardRegistry = Partial<Record<
  ToolNameForOwner<'product'>,
  JSXElementConstructor<ToolCardProps>
>> &
  Partial<Record<CompatibilityProductToolName, JSXElementConstructor<ToolCardProps>>>;

export {
  TOOL_CARD_CONFIGS,
  getToolCardConfig,
  getToolItemCardConfig,
  requiresConfirmation,
  getAllToolNames,
  COLLAPSIBLE_TOOL_NAMES,
  READ_TOOL_NAMES,
  SEARCH_TOOL_NAMES,
  COMMAND_TOOL_NAMES,
  DEDICATED_TOOL_CARD_NAMES,
  isCollapsibleTool,
  isCollapsibleItem,
  isCollapsibleItemWithContext,
  usesDefaultToolCard,
} from './toolCardMetadata';

const log = createLogger('ToolCardRegistry');
// Tool display components (core high-frequency and contract-tested cards stay eager;
// heavy/infrequent specialized cards are code-split via lazyWithRecovery).
import { ReadFileDisplay } from './ReadFileDisplay';
import { GrepSearchDisplay } from './GrepSearchDisplay';
import { GlobSearchDisplay } from './GlobSearchDisplay';
import { LSDisplay } from './LSDisplay';
import { TodoWriteDisplay } from './TodoWriteDisplay';
import { TaskToolDisplay } from './TaskToolDisplay';
import { OrchestrationWorkerToolCard } from './OrchestrationWorkerToolCard';
import { AgentControlToolCard } from './AgentControlToolCard';
import { AgentInteractionToolCard } from './AgentInteractionToolCard';
import { AgentDeleteToolCard } from './AgentDeleteToolCard';
import { AgentWaitToolCard } from './AgentWaitToolCard';
import { FileOperationToolCard } from './FileOperationToolCard';
import { DefaultToolCard } from './DefaultToolCard';
import { WebSearchCard } from './WebSearchCard'; // Temporary until WebSearchDisplay exists.
import { WebFetchCard } from './WebFetchCard';
import { GetToolSpecCard } from './GetToolSpecCard';
import { ContextCompressionDisplay } from './ContextCompressionDisplay';
import { SkillDisplay } from './SkillDisplay';
import { ExecCommandToolCard } from './ExecCommandToolCard';
import { WriteStdinToolCard } from './WriteStdinToolCard';
import { ExecControlToolCard } from './ExecControlToolCard';
import { OpenBitFunControlToolCard } from './OpenBitFunControlToolCard';
import { BuiltinToolCard } from './BuiltinToolCard';
import { GenerateImageToolCard } from './GenerateImageToolCard';
import {
  AutopilotGoalToolCard,
  isAutopilotMilestoneCardToolName,
} from './AutopilotGoalToolCard';

const CodeReviewToolCard = lazyWithRecovery(() =>
  import('./CodeReviewToolCard').then(module => ({ default: module.CodeReviewToolCard }))
);
const MCPToolDisplay = lazyWithRecovery(() =>
  import('./MCPToolDisplay').then(module => ({ default: module.MCPToolDisplay }))
);
const AskUserQuestionCard = lazyWithRecovery(() =>
  import('./AskUserQuestionCard').then(module => ({ default: module.AskUserQuestionCard }))
);
const GetFileDiffDisplay = lazyWithRecovery(() =>
  import('./GetFileDiffDisplay').then(module => ({ default: module.GetFileDiffDisplay }))
);
const CreatePlanDisplay = lazyWithRecovery(() =>
  import('./CreatePlanDisplay').then(module => ({ default: module.CreatePlanDisplay }))
);
const RunCodeToolCard = lazyWithRecovery(() =>
  import('./RunCodeToolCard').then(module => ({ default: module.RunCodeToolCard }))
);
const InitMiniAppDisplay = lazyWithRecovery(() =>
  import('./MiniAppToolDisplay').then(module => ({ default: module.InitMiniAppDisplay }))
);
const ReviewSessionSummaryCard = lazyWithRecovery(() =>
  import('./ReviewSessionSummaryCard').then(module => ({ default: module.ReviewSessionSummaryCard }))
);
const SessionControlToolCard = lazyWithRecovery(() =>
  import('./SessionControlToolCard').then(module => ({ default: module.SessionControlToolCard }))
);
const SessionMessageToolCard = lazyWithRecovery(() =>
  import('./SessionMessageToolCard').then(module => ({ default: module.SessionMessageToolCard }))
);
const CronToolCard = lazyWithRecovery(() =>
  import('./CronToolCard').then(module => ({ default: module.CronToolCard }))
);
const ViewImageToolCard = lazyWithRecovery(() =>
  import('./ViewImageToolCard').then(module => ({ default: module.ViewImageToolCard }))
);
const ListModelsToolCard = lazyWithRecovery(() =>
  import('./ListModelsToolCard').then(module => ({ default: module.ListModelsToolCard }))
);
const ControlHubToolCard = lazyWithRecovery(() =>
  import('./ControlHubToolCard').then(module => ({ default: module.ControlHubToolCard }))
);

/**
 * Standard tool adapters backed by concrete `@openbitfun/ui/flow-chat` views.
 *
 * These components may translate product data, localization, host callbacks,
 * and heavyweight renderer slots, but they must not own a second card anatomy.
 */
export const STANDARD_TOOL_CARD_ADAPTERS = {
  // File tools
  'Read': ReadFileDisplay, // Read does not need snapshot support.
  'Write': FileOperationToolCard,
  'Edit': FileOperationToolCard,
  'Delete': FileOperationToolCard,
  
  // Search tools
  'Grep': GrepSearchDisplay,
  'Glob': GlobSearchDisplay,
  'LS': LSDisplay,
  
  // Web tools
  'WebSearch': WebSearchCard,
  'WebFetch': WebFetchCard,
  'ListModels': ListModelsToolCard,
  'ControlHub': ControlHubToolCard,
  
  // Agent activity
  'AgentSpawn': AgentControlToolCard,
  'AgentFork': AgentControlToolCard,
  'AgentSendInput': AgentControlToolCard,
  'AgentInterrupt': AgentInteractionToolCard,
  'AgentWait': AgentWaitToolCard,
  'TodoWrite': TodoWriteDisplay,

  // Context compression
  'ContextCompression': ContextCompressionDisplay,
  'GetToolSpec': GetToolSpecCard,

  // Skill tool
  'Skill': SkillDisplay,

  'ReviewSessionSummary': ReviewSessionSummaryCard,

  // GetFileDiff tool
  'GetFileDiff': GetFileDiffDisplay,

  // Session tools
  'SessionControl': SessionControlToolCard,
  'SessionMessage': SessionMessageToolCard,

  // Scheduled jobs
  'Cron': CronToolCard,

  // Code-mode agents: one program per step instead of one card per action
  'RunCode': RunCodeToolCard,

  // Exec process tools
  'ExecCommand': ExecCommandToolCard,
  'WriteStdin': WriteStdinToolCard,
  'ExecControl': ExecControlToolCard,

  // Model vision image preview
  'view_image': ViewImageToolCard,
  'get_goal': BuiltinToolCard,
  'create_goal': BuiltinToolCard,
  'update_goal': BuiltinToolCard,
  'AgentList': BuiltinToolCard,
  'AgentDelete': AgentDeleteToolCard,
  'SessionHistory': BuiltinToolCard,
  'analyze_image': BuiltinToolCard,
  'generate_image': GenerateImageToolCard,
  'GetTime': BuiltinToolCard,
  'ListMCPResources': BuiltinToolCard,
  'ReadMCPResource': BuiltinToolCard,
  'ListMCPPrompts': BuiltinToolCard,
  'GetMCPPrompt': BuiltinToolCard,
  'Worktree': BuiltinToolCard,
  'PortForward': BuiltinToolCard,
  'ReviewPlatform': BuiltinToolCard,
  'FrontendWorkbench': BuiltinToolCard,
  'FinalizeSpark': BuiltinToolCard,
  'FinalizeMiniApp': BuiltinToolCard,
  'Playbook': BuiltinToolCard,
  'DesktopCard': BuiltinToolCard,
} as const satisfies StandardToolCardRegistry;

/**
 * Bespoke product cards intentionally kept in Web UI.
 *
 * Their view is inseparable from a product workflow, runtime surface, or host
 * capability. They may compose the public framework, but are not represented
 * as generic concrete views in the independent package.
 */
export const PRODUCT_OWNED_TOOL_CARD_COMPONENTS = {
  'Task': TaskToolDisplay,
  'LaunchReviewAgent': TaskToolDisplay,
  'submit_code_review': CodeReviewToolCard,
  'AskUserQuestion': AskUserQuestionCard,
  // Legacy CreatePlan history remains displayable after runtime tool removal.
  'CreatePlan': CreatePlanDisplay,
  'InitSpark': InitMiniAppDisplay,
  'InitMiniApp': InitMiniAppDisplay,
  'OpenBitFunControl': OpenBitFunControlToolCard,

} as const satisfies ProductToolCardRegistry;

// Runtime map keyed by backend tool names.
export const TOOL_CARD_COMPONENTS = {
  ...STANDARD_TOOL_CARD_ADAPTERS,
  ...PRODUCT_OWNED_TOOL_CARD_COMPONENTS,
};

const TOOL_CARD_NAME_ALIASES: Record<string, keyof typeof TOOL_CARD_COMPONENTS> = {
  'Ls': 'LS',
  'bash': 'ExecCommand',
};

const warnedUnknownTools = new Set<string>();

/**
 * Get tool card component.
 */
export function getToolCardComponent(toolName: string) {
  // Route Flint orchestration worker dispatch tools (across MCP/ACP naming variants)
  // to the dedicated SubagentElementDealStrip-backed worker card.
  if (isOrchestrationWorkerToolName(toolName)) {
    return OrchestrationWorkerToolCard;
  }

  // Autopilot milestone events use the compact single-line timeline card,
  // even when delivered through the MCP `mcp__server__tool` naming form.
  if (isAutopilotMilestoneCardToolName(toolName)) {
    return AutopilotGoalToolCard;
  }

  // Check MCP tools (prefix: mcp__).
  if (isMcpToolName(toolName)) {
    return MCPToolDisplay;
  }

  const resolvedToolName = TOOL_CARD_NAME_ALIASES[toolName] ?? toolName;
  const component = TOOL_CARD_COMPONENTS[resolvedToolName as keyof typeof TOOL_CARD_COMPONENTS];
  
  // Warn at most once per unknown tool name so repeated renders do not flood logs.
  if (!component && !warnedUnknownTools.has(toolName)) {
    warnedUnknownTools.add(toolName);
    log.warn('Tool card component not found, using default', { toolName });
  }
  
  return component || DefaultToolCard;
}

export type { PlanDisplayProps } from './CreatePlanDisplay';
export { OrchestrationWorkerToolCard } from './OrchestrationWorkerToolCard';
export { isOrchestrationWorkerToolName, matchOrchestrationWorkerTool } from './orchestrationWorkerTool';
