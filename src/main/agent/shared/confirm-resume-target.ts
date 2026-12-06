import { UserConfigurationError } from '../../../shared/user-configuration-error';
import { retrievalClient } from '../../retrieval/retrieval-client';
import type { AgentAdapter, SpawnCommandOptions } from '../agent-adapter';

/** Some CLIs can fall back to a title or restore a different working directory. */
export async function confirmResumeTarget(adapter: AgentAdapter, options: SpawnCommandOptions): Promise<void> {
  if (!options.resume || !adapter.runtime.confirmResumeTarget) return;
  const confirmation = options.sessionId && await retrievalClient.call('transcript.confirmResumeTarget', {
    agentName: adapter.name,
    agentSessionId: options.sessionId,
    cwd: options.cwd,
    mode: options.permissionMode,
  });
  if (confirmation === 'confirmed') return;
  if (confirmation === 'permission-mismatch') {
    throw new UserConfigurationError('The saved conversation has a different permission mode. Restore that mode to resume it, or start a new conversation to use the requested mode.');
  }
  throw new UserConfigurationError('The saved conversation, working directory, or permission mode could not be verified.');
}
