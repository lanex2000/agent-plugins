/**
 * The only source-level boundary to DSH product APIs.
 *
 * OPS owns its kernels and contracts; this module is the product adapter's type
 * surface. It contains type-only exports, so importing OPS never evaluates a
 * DSH package at load time. Runtime host lookups belong in host.ts.
 */
export type { Context, Fiber } from '@deepseek-ai/cordis';
export type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader';
export type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
export type { FileSystem, FsTarget, FsInfo, FsObservation } from '@deepseek-ai/dsh-fs';
export type { GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm';
export type { Session } from '@deepseek-ai/dsh-session';
export type { SettingsPathOpView } from '@deepseek-ai/dsh-settings/types';
export type { AssembleContext, PromptAssembly, PromptPresentation, SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
export type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy';
export type { SubprocessHandle, SubprocessOutputRead, SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
export type { InvocationDescriptor, RemoteResult, TypertCodec, TypertGatewayBinding } from '@deepseek-ai/dsh-typert-protocol';
export type { JsonSchemaNode, JsonSchemaType, ObjectJsonSchema, ToolActivationContext, ToolDefinition, ToolExecution, ToolExecutionResult, ToolExecutionToken, ToolGuard, ToolRunContext, ResolvedToolSet } from '@deepseek-ai/dsh-tools';
export type { default as ToolRuntime } from '@deepseek-ai/dsh-tools';
export type { ConfinedArgv, RunnerFailureRule, SandboxExecutionPolicy, SandboxMode, SandboxProvider } from '@deepseek-ai/dsh-sandbox';
export type { ConfigPageForm, PluginConfigViewProps, PluginDetailProps, PluginPackageRef, PluginRowRef, PluginsSubject, } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
export type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots';
export type { ProfileContext } from '@deepseek-ai/dsh-app-boot';
export type * as Atomic from '@deepseek-ai/dsh-atomic-write';
export type * as Boot from '@deepseek-ai/dsh-app-boot';
/** Narrow runtime shapes consumed by the profile carrier. */
export type BootApi = Pick<typeof import('@deepseek-ai/dsh-app-boot'), 'loadProfileDirectory' | 'composeEntries' | 'readProfilePatches' | 'resolveBundleDir' | 'loadOverlayPatches' | 'readProfilePlugins'>;
export type AtomicApi = Pick<typeof import('@deepseek-ai/dsh-atomic-write'), 'withFileLock' | 'writeFileAtomic'>;
