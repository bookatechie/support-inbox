/**
 * AI Agents Page
 * Connect AI agents to the inbox over MCP with personal tokens
 */

import { useState, useEffect } from 'react';
import { agentTokens as agentTokensApi } from '@/lib/api';
import { useFeatures } from '@/hooks/useFeatures';
import type { AgentToken } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { FormModal } from '@/components/FormModal';
import { Bot, Copy, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { formatRelativeTime } from '@/lib/formatters';
import { AppHeader } from '@/components/AppHeader';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageHeader } from '@/components/PageHeader';
import { PageLoader } from '@/components/PageLoader';
import { EmptyState } from '@/components/EmptyState';

const MCP_URL = `${window.location.origin}/mcp`;

/** claude.ai connects from the internet, so it can't reach a local or plain HTTP address */
const IS_PUBLIC_ADDRESS = window.location.protocol === 'https:' && !window.location.port && window.location.hostname !== 'localhost';

const errorMessage = (err: unknown, fallback: string) =>
  (err as { data?: { error?: string } })?.data?.error || fallback;

/** Read-only value with a copy button. The text can be selected where the clipboard is blocked (plain HTTP). */
function CopyField({ id, label, value }: { id: string; label: string; value: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success('Copied');
    } catch {
      toast.error('Could not copy. Select the text and copy it instead.');
    }
  };

  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2 mt-1">
        <Input id={id} value={value} readOnly onFocus={(e) => e.target.select()} className="font-mono text-xs sm:text-sm" />
        <Button type="button" variant="outline" onClick={copy} aria-label={`Copy ${label}`}>
          <Copy className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

export function AgentsPage() {
  const features = useFeatures();
  const [tokens, setTokens] = useState<AgentToken[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [name, setName] = useState('');
  const [canSend, setCanSend] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState('');

  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<AgentToken | null>(null);

  const loadTokens = async () => {
    try {
      setTokens(await agentTokensApi.getAll());
      setLoadError('');
    } catch (err) {
      console.error('Failed to load agent tokens:', err);
      setLoadError(errorMessage(err, 'Failed to load agents'));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadTokens();
  }, []);

  const closeCreateModal = () => {
    setShowCreateModal(false);
    setName('');
    setCanSend(false);
    setError('');
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsCreating(true);
    try {
      const created = await agentTokensApi.create({ name: name.trim(), can_send: canSend });
      closeCreateModal();
      setNewSecret(created.token);
      await loadTokens();
    } catch (err) {
      console.error('Failed to create agent token:', err);
      setError(errorMessage(err, 'Failed to create token'));
    } finally {
      setIsCreating(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking) return;
    try {
      await agentTokensApi.revoke(revoking.id);
      setRevoking(null);
      toast.success('Access revoked');
      await loadTokens();
    } catch (err) {
      console.error('Failed to revoke agent token:', err);
      toast.error(errorMessage(err, 'Failed to revoke access'));
    }
  };

  const header = (
    <AppHeader>
      <PageHeader
        icon={Bot}
        title="AI Agents"
        subtitle="They do the first pass. You make the call."
        actions={
          <Button onClick={() => setShowCreateModal(true)} size="sm" className="sm:h-10">
            <Plus className="h-4 w-4 sm:mr-2" />
            <span className="hidden sm:inline">Connect Agent</span>
          </Button>
        }
      />
    </AppHeader>
  );

  // Reached by address only: the menu link is hidden
  if (features && !features.mcp) {
    return (
      <div className="min-h-screen bg-muted/20">
        <AppHeader>
          <PageHeader icon={Bot} title="AI Agents" />
        </AppHeader>
        <div className="container mx-auto px-2 sm:px-4 py-4 sm:py-6">
          <EmptyState icon={Bot} title="AI agents are turned off" description="Whoever runs this server can turn them on with the MCP_ENABLED setting." />
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen bg-muted/20">
        {header}
        <PageLoader />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-muted/20">
      {header}

      <div className="container mx-auto px-2 sm:px-4 py-4 sm:py-6">
        <div className="max-w-4xl mx-auto space-y-4 sm:space-y-6">
          <Card className="p-3 sm:p-4 space-y-3">
            <p className="text-sm text-muted-foreground">
              Connect Claude or any other MCP client, and it can triage tickets, draft replies, look things up and
              leave notes. Its work shows up in your tickets as it happens, marked with the agent's name, and you decide
              what customers receive.
            </p>
            <p className="text-sm">
              Try: <span className="italic">"Go through the new tickets, tag them, and draft replies for the simple ones."</span>
            </p>
            <CopyField id="mcp-url" label="Server address" value={MCP_URL} />
          </Card>

          <div>
            <h2 className="text-base sm:text-lg font-semibold mb-3 sm:mb-4">Your Agents ({tokens.length})</h2>
            {loadError ? (
              <Card className="p-4 text-sm text-destructive">{loadError}</Card>
            ) : tokens.length === 0 ? (
              <EmptyState
                icon={Bot}
                title="Put your first agent to work"
                description="Create a token, paste it into Claude or another MCP client, and give it something to do."
                action={
                  <Button variant="outline" onClick={() => setShowCreateModal(true)}>
                    <Plus className="h-4 w-4 mr-2" />
                    Connect an agent
                  </Button>
                }
              />
            ) : (
              <div className="space-y-3">
                {tokens.map((token) => (
                  <Card key={token.id} className="p-3 sm:p-4 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-semibold text-sm sm:text-base break-words min-w-0">{token.name}</h3>
                        <Badge variant={token.can_send ? 'default' : 'secondary'}>
                          {token.can_send ? 'Can email customers' : 'Drafts only'}
                        </Badge>
                      </div>
                      <div className="text-xs text-muted-foreground mt-1">
                        <span className="font-mono">…{token.token_hint}</span>
                        {' · '}Created {formatRelativeTime(token.created_at)}
                        {' · '}{token.last_used_at ? `Last used ${formatRelativeTime(token.last_used_at)}` : 'Never used'}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRevoking(token)}
                      className="h-9 w-9 p-0 flex-shrink-0"
                      aria-label={`Revoke ${token.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </Card>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <FormModal
        open={showCreateModal}
        onOpenChange={(open) => (open ? setShowCreateModal(true) : closeCreateModal())}
        title="Connect an agent"
        description="Creates a token that lets the agent work in the inbox for you. Use one per agent, so you can revoke them separately."
        onSubmit={handleCreate}
        onCancel={closeCreateModal}
        isSubmitting={isCreating}
        submitDisabled={!name.trim()}
        submitLabel="Create token"
        error={error}
        size="md"
      >
        <div>
          <Label htmlFor="agent-name">Name</Label>
          <Input
            id="agent-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g., Triage assistant"
            maxLength={60}
            required
            autoFocus
            disabled={isCreating}
          />
          <p className="text-xs text-muted-foreground mt-1">Shown to the team next to the agent's notes and changes.</p>
        </div>

        <div className="flex items-start gap-3">
          <Checkbox
            id="agent-can-send"
            checked={canSend}
            onCheckedChange={(checked) => setCanSend(checked === true)}
            disabled={isCreating}
            className="mt-0.5"
          />
          <div>
            <Label htmlFor="agent-can-send">Can email customers without review</Label>
            <p className="text-xs text-muted-foreground mt-1">
              Leave this off to have replies saved as drafts for you to send. Customer emails can contain text meant
              to trick an agent, so only turn it on for an agent you trust to reply on its own.
            </p>
          </div>
        </div>
      </FormModal>

      {/* Shown once: the token can't be read again. Closed only with the button, not by a stray click. */}
      <Dialog open={newSecret !== null}>
        <DialogContent
          className="sm:max-w-2xl max-h-[90vh] overflow-y-auto [&>button]:hidden"
          onEscapeKeyDown={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Copy your token</DialogTitle>
            <DialogDescription>It won't be shown again. Anyone who has it can use the inbox as you.</DialogDescription>
          </DialogHeader>
          {newSecret && (
            <div className="space-y-4 min-w-0">
              <CopyField id="new-token" label="Token" value={newSecret} />

              <div className="space-y-2 border-t pt-4">
                <h3 className="text-sm font-semibold">Claude Code</h3>
                <CopyField
                  id="claude-code-command"
                  label="Run this command"
                  value={`claude mcp add --transport http support-inbox ${MCP_URL} --header "Authorization: Bearer ${newSecret}"`}
                />
              </div>

              <div className="space-y-2 border-t pt-4">
                <h3 className="text-sm font-semibold">claude.ai and Claude Desktop</h3>
                <ol className="list-decimal pl-5 space-y-1 text-sm text-muted-foreground">
                  <li>Add a custom connector with the address <span className="font-mono text-xs break-all">{MCP_URL}</span></li>
                  <li>As the sign-in method, choose <strong>API key</strong>, sent as <strong>Authorization: Bearer</strong></li>
                  <li>Paste the token above as the API key</li>
                </ol>
                {!IS_PUBLIC_ADDRESS && (
                  <p className="text-xs text-muted-foreground">
                    This needs a public HTTPS address on the standard port, which the address you are using now is not.
                  </p>
                )}
              </div>

              <p className="text-xs text-muted-foreground border-t pt-4">
                Other MCP clients: use the same address and send the header{' '}
                <span className="font-mono">Authorization: Bearer</span> followed by the token.
              </p>
            </div>
          )}
          <DialogFooter>
            <Button onClick={() => setNewSecret(null)}>I've copied it</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title="Revoke access"
        description={<><strong>{revoking?.name}</strong> will be disconnected right away. This can't be undone.</>}
        confirmLabel="Revoke access"
        onConfirm={confirmRevoke}
      />
    </div>
  );
}
