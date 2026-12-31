/**
 * Ticket detail page
 * Shows full conversation thread and reply editor
 */

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { tickets as ticketsApi, drafts as draftsApi, cannedResponses as cannedResponsesApi, messages as messagesApi, uploadFile } from '@/lib/api';
import { useSSE } from '@/hooks/useSSE';
import { useAuth } from '@/contexts/AuthContext';
import type { TicketWithMessages, NewMessageEvent, MessageDeletedEvent, CannedResponse, UserComposingEvent, Attachment, TicketHistoryEntry, Tag, UploadedFile } from '@/types';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Combobox } from '@/components/ui/combobox';
import { Checkbox } from '@/components/ui/checkbox';
import { RichTextEditor } from '@/components/RichTextEditor';
import { TagManager } from '@/components/TagManager';
import { BackButton } from '@/components/BackButton';
import { CustomerInfo } from '@/components/CustomerInfo';
import { FormModal } from '@/components/FormModal';
import { TicketChangeEntry } from '@/components/TicketChangeEntry';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Loader2, Mail, Send, Save, User as UserIcon, Trash2, X, File, Plus, Search, Edit, Menu, Forward, Reply, Clock, Calendar, CalendarClock, MoreVertical, StickyNote } from 'lucide-react';
import { formatMessageDate, formatAbsoluteDate, formatFileSize, formatDay } from '@/lib/formatters';
import { ApiError } from '@/lib/api';
import type { EmailMetadata } from '@/types';
import { STATUS_LABELS, PRIORITY_LABELS } from '@/lib/constants';
import { Avatar } from '@/components/Avatar';
import { MessageItem } from '@/components/MessageItem';
import { toast } from 'sonner';
import { fetchWithCache } from '@/lib/cache';
import { AppHeader } from '@/components/AppHeader';
import { StatusBadge, PriorityBadge } from '@/components/TicketBadges';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useUsers, useActiveUsers } from '@/hooks/useUsers';
import { useResizablePanel } from '@/hooks/useResizablePanel';

/**
 * TicketSubject component - Reusable subject line display
 */
function TicketSubject({ subject, className = '' }: { subject: string; className?: string }) {
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <Mail className="h-5 w-5 flex-shrink-0 hidden sm:block" />
      <h1 className="text-base sm:text-xl font-bold lg:text-xl">{subject}</h1>
    </div>
  );
}

/**
 * TicketMetadata component - Reusable ticket ID and created date
 */
function TicketMetadata({
  ticketId,
  createdAt,
  className = ''
}: {
  ticketId: number;
  createdAt: string;
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap items-center gap-2 text-sm text-muted-foreground ${className}`}>
      <span className="font-medium">#{ticketId}</span>
      <span>•</span>
      <span className="font-medium">Created:</span>
      <span>{formatAbsoluteDate(createdAt)}</span>
    </div>
  );
}

export function TicketDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user: currentUser } = useAuth();
  const [ticket, setTicket] = useState<TicketWithMessages | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [replyContent, setReplyContent] = useState('');
  const [isInternal, setIsInternal] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isGeneratingResponse, setIsGeneratingResponse] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [draftSaved, setDraftSaved] = useState(false);
  const { data: users = [] } = useUsers();
  const sortedActiveUsers = useActiveUsers();
  const [cannedResponses, setCannedResponses] = useState<CannedResponse[]>([]);
  const [attachments, setAttachments] = useState<UploadedFile[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [toEmails, setToEmails] = useState<string[]>([]);
  const [showToInput, setShowToInput] = useState(false);
  const [toInputValue, setToInputValue] = useState('');
  const [showCcInput, setShowCcInput] = useState(false);
  const [ccEmails, setCcEmails] = useState<string[]>([]);
  const [ccInputValue, setCcInputValue] = useState('');
  const [customerEmails, setCustomerEmails] = useState<string[]>([]);
  const [additionalCustomerInfo, setAdditionalCustomerInfo] = useState<string | null>(null);
  const [isLoadingCustomerInfo, setIsLoadingCustomerInfo] = useState(false);
  const [customerInfoError, setCustomerInfoError] = useState<string | null>(null);
  const [customerInfoDrawerOpen, setCustomerInfoDrawerOpen] = useState(false);
  const customerPanel = useResizablePanel<HTMLDivElement>({
    storageKey: 'customerInfoPanelWidth',
    defaultWidth: 384,
    minWidth: 280,
    maxWidth: 720,
  });
  // Desktop customer panel collapsed to a thin strip; remembered across tickets and visits
  const [customerPanelCollapsed, setCustomerPanelCollapsedState] = useState(() =>
    localStorage.getItem('customerInfoPanelCollapsed') === 'true');
  const setCustomerPanelCollapsed = (collapsed: boolean) => {
    setCustomerPanelCollapsedState(collapsed);
    localStorage.setItem('customerInfoPanelCollapsed', String(collapsed));
  };
  const [composingUsers, setComposingUsers] = useState<Array<{ email: string; name: string }>>([]);
  const [deletingMessageIds, setDeletingMessageIds] = useState<Set<number>>(new Set());
  const [ticketHistory, setTicketHistory] = useState<TicketHistoryEntry[]>([]);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [messageToDelete, setMessageToDelete] = useState<number | null>(null);
  const [showCollisionWarning, setShowCollisionWarning] = useState(false);
  const [scheduledToCancel, setScheduledToCancel] = useState<number | null>(null);
  const [changeContactDialogOpen, setChangeContactDialogOpen] = useState(false);
  const [isSavingContact, setIsSavingContact] = useState(false);
  const [editedCustomerEmail, setEditedCustomerEmail] = useState('');
  const [editedCustomerName, setEditedCustomerName] = useState('');
  const [showNewEmailModal, setShowNewEmailModal] = useState(false);
  const [newEmailSubject, setNewEmailSubject] = useState('');
  const [showForwardEmailModal, setShowForwardEmailModal] = useState(false);
  const [forwardEmailAddress, setForwardEmailAddress] = useState('');
  const [forwardComments, setForwardComments] = useState('');
  const [messageToForward, setMessageToForward] = useState<number | null>(null);
  const [isForwarding, setIsForwarding] = useState(false);
  const [replyToMessageId, setReplyToMessageId] = useState<number | null>(null);
  const [scheduledAt, setScheduledAt] = useState<string>('');
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);
  const [composerHeight, setComposerHeight] = useState<number>(() => {
    const saved = localStorage.getItem('composerHeight');
    return saved ? parseInt(saved, 10) : 250;
  });
  const [isResizing, setIsResizing] = useState(false);
  const [subjectExpanded, setSubjectExpanded] = useState(false);
  // Open/closed is remembered across tickets (like the height): close it once and it stays
  // closed on the next ticket until reopened. On phones the open composer covers the whole
  // screen, so it always starts closed there, letting the conversation be read first
  const [isComposerMinimized, setIsComposerMinimizedState] = useState(() =>
    window.matchMedia('(max-width: 639px)').matches || localStorage.getItem('composerMinimized') === 'true');
  const setIsComposerMinimized = (minimized: boolean) => {
    setIsComposerMinimizedState(minimized);
    localStorage.setItem('composerMinimized', String(minimized));
    if (minimized) setFocusComposerOnOpen(false);
  };
  // Opened by the agent (not on page load): put the cursor in the reply box
  const [focusComposerOnOpen, setFocusComposerOnOpen] = useState(false);
  const openComposer = () => {
    if (!isComposerMinimized) {
      document.querySelector<HTMLElement>('[data-reply-editor] .ProseMirror')?.focus();
      return;
    }
    // Phones (iOS) only raise the keyboard for a focus made during the tap itself, and the editor
    // doesn't exist until the composer renders. Focus a stand-in input now; the editor takes the
    // focus (and the open keyboard) from it when it mounts
    if (window.matchMedia('(max-width: 639px)').matches) {
      const standIn = document.createElement('input');
      standIn.setAttribute('aria-hidden', 'true');
      standIn.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;';
      document.body.appendChild(standIn);
      standIn.focus();
      setTimeout(() => standIn.remove(), 1000);
    }
    setFocusComposerOnOpen(true);
    setIsComposerMinimized(false);
  };
  const composingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composingUserTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const messagesPanelRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);

  // On phones the open composer covers the screen. The keyboard doesn't shrink 100dvh on iOS;
  // Safari scrolls the page instead and drags the composer with it. Pin it to the visual
  // viewport (the part above the keyboard) and stop the page behind it from scrolling
  useEffect(() => {
    const vv = window.visualViewport;
    const el = composerRef.current;
    if (isComposerMinimized || !vv || !el || !window.matchMedia('(max-width: 639px)').matches) return;
    const fit = () => {
      el.style.setProperty('--vv-top', `${vv.offsetTop}px`);
      el.style.setProperty('--vv-height', `${vv.height}px`);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    const root = document.documentElement;
    const prevOverflow = [root.style.overflow, document.body.style.overflow];
    root.style.overflow = document.body.style.overflow = 'hidden';
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
      el.style.removeProperty('--vv-top');
      el.style.removeProperty('--vv-height');
      [root.style.overflow, document.body.style.overflow] = prevOverflow;
    };
  }, [isComposerMinimized]);

  // Reply-all: pre-fill To/CC with everyone else on the latest incoming email, once per
  // ticket (not on every live update, so recipients the agent removed stay removed)
  const prefilledTicketIdRef = useRef<number | null>(null);
  const prefillRecipients = (t: TicketWithMessages) => {
    setToEmails(t.reply_all?.to ?? []);
    setCcEmails(t.reply_all?.cc ?? []);
  };
  useEffect(() => {
    if (ticket && prefilledTicketIdRef.current !== ticket.id) {
      prefilledTicketIdRef.current = ticket.id;
      prefillRecipients(ticket);
    }
  }, [ticket]);

  const loadTicket = useCallback(async () => {
    if (!id) return;

    try {
      const data = await ticketsApi.getById(Number(id));
      setTicket(data);
      ticketsApi.markRead(data.id).catch(() => {});
    } catch (error) {
      console.error('Failed to load ticket:', error);
    } finally {
      setIsLoading(false);
    }
  }, [id]);

  const loadHistory = useCallback(async () => {
    if (!id) return;

    try {
      const data = await ticketsApi.getHistory(Number(id));
      setTicketHistory(data);
    } catch (error) {
      console.error('Failed to load ticket history:', error);
    }
  }, [id]);

  const fetchAdditionalCustomerInfo = useCallback(async () => {
    if (!ticket) return;

    setIsLoadingCustomerInfo(true);
    setCustomerInfoError(null);

    try {
      const data = await ticketsApi.getCustomerInfo(ticket.id);
      setAdditionalCustomerInfo(data.html);
    } catch (error) {
      console.error('Failed to fetch additional customer info:', error);
      // If 404, it means the feature is not configured - silently skip
      if (error instanceof ApiError && error.status === 404) {
        return;
      }
      setCustomerInfoError(error instanceof Error ? error.message : 'Failed to load additional information');
    } finally {
      setIsLoadingCustomerInfo(false);
    }
  }, [ticket]);

  // Load ticket and history on mount
  useEffect(() => {
    loadTicket();
    loadHistory();
  }, [loadTicket, loadHistory]);

  // Reset composing users when ticket changes
  useEffect(() => {
    setComposingUsers([]);
    // Clear all pending composing timeouts
    composingUserTimeoutsRef.current.forEach((timeout) => clearTimeout(timeout));
    composingUserTimeoutsRef.current.clear();
  }, [id]);

  // Fetch additional customer info when ticket loads or customer email changes
  useEffect(() => {
    if (ticket) {
      fetchAdditionalCustomerInfo();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket?.id, ticket?.customer_email]);

  // Latest email not sent by us (from the customer or someone they copied in): shown expanded
  const latestIncomingId = useMemo(
    () => [...(ticket?.messages ?? [])].reverse().find(m => m.type === 'email' && !m.from_us)?.id ?? null,
    [ticket?.messages]
  );
  // The thread opens at the newest message of any kind (customer email, our reply or a note)
  const latestMessageId = ticket?.messages?.length ? ticket.messages[ticket.messages.length - 1].id : null;

  // When a ticket opens, put the top of the newest message at the top of the view. Emails above
  // it keep resizing as their iframes load, so stay anchored until the user scrolls or a few
  // seconds pass.
  useEffect(() => {
    const panel = messagesPanelRef.current;
    if (!ticket || !panel) return;

    const anchor = () => {
      const target = latestMessageId !== null
        ? panel.querySelector<HTMLElement>(`[data-message-id="${latestMessageId}"]`)
        : null;
      if (target) {
        panel.scrollTop += target.getBoundingClientRect().top - panel.getBoundingClientRect().top - 16;
      } else {
        panel.scrollTop = panel.scrollHeight;
      }
    };

    const timer = setTimeout(anchor, 100);
    const content = panel.firstElementChild;
    const observer = new ResizeObserver(anchor);
    if (content) observer.observe(content);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      clearTimeout(giveUp);
      panel.removeEventListener('wheel', stop);
      panel.removeEventListener('touchstart', stop);
      panel.removeEventListener('mousedown', stop);
      window.removeEventListener('keydown', stop);
    };
    const giveUp = setTimeout(stop, 3000);
    panel.addEventListener('wheel', stop, { passive: true });
    panel.addEventListener('touchstart', stop, { passive: true });
    panel.addEventListener('mousedown', stop);
    window.addEventListener('keydown', stop);
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket?.id]);

  // Load canned responses on mount (with caching)
  // Note: Customer emails are now loaded on-demand as user types
  useEffect(() => {
    const loadData = async () => {
      try {
        const responsesData = await fetchWithCache('canned-responses', () => cannedResponsesApi.getAll());
        setCannedResponses(responsesData);
      } catch (error) {
        console.error('Failed to load data:', error);
      }
    };

    loadData();
  }, []);


  // Load draft on mount
  useEffect(() => {
    const loadDraft = async () => {
      if (!id) return;

      try {
        const draft = await draftsApi.get(Number(id));
        if (draft) {
          setReplyContent(draft.content);
          setDraftSaved(true);
        }
      } catch (error: any) {
        // 404 means no draft exists yet, which is normal - silently ignore
        if (error?.status !== 404) {
          console.error('Failed to load draft:', error);
        }
      }
    };

    loadDraft();
  }, [id]);

  // Auto-save draft
  const stripInlineImages = (html: string) => html.replace(/<img\b[^>]*\bsrc=["']data:[^"']*["'][^>]*>/gi, '');
  useEffect(() => {
    if (!id || !replyContent.trim()) return;

    const timeoutId = setTimeout(async () => {
      try {
        // Pasted images are base64 in the editor until sent: leave them out of the saved draft
        // (they'd exceed the request size limit and bloat the drafts table); the text is kept
        const content = stripInlineImages(replyContent);
        const hasText = content.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim() !== '';
        if (!hasText) {
          // Editor emptied (cleared by hand, or after sending, when it leaves an empty <p></p>):
          // remove the draft rather than saving an empty one or keeping stale text
          await draftsApi.delete(Number(id));
          return;
        }
        setIsSavingDraft(true);
        await draftsApi.save(Number(id), content);
        setDraftSaved(true);
        setTimeout(() => setDraftSaved(false), 2000);
      } catch (error) {
        console.error('Failed to save draft:', error);
      } finally {
        setIsSavingDraft(false);
      }
    }, 3000); // Debounce 3 seconds

    return () => clearTimeout(timeoutId);
  }, [id, replyContent]);

  // Debounced email search for CC input
  useEffect(() => {
    if (!ccInputValue || ccInputValue.length < 2) {
      setCustomerEmails([]);
      return;
    }

    const timeoutId = setTimeout(async () => {
      try {
        const data = await ticketsApi.getCustomerEmails(ccInputValue);
        setCustomerEmails(data);
      } catch (error) {
        console.error('Failed to search customer emails:', error);
      }
    }, 300); // 300ms debounce

    return () => clearTimeout(timeoutId);
  }, [ccInputValue]);

  // Debounced email search for change contact dialog
  useEffect(() => {
    if (!changeContactDialogOpen || !editedCustomerEmail || editedCustomerEmail.length < 2) {
      // Only clear if dialog is closed
      if (!changeContactDialogOpen) {
        setCustomerEmails([]);
      }
      return;
    }

    const timeoutId = setTimeout(async () => {
      try {
        const data = await ticketsApi.getCustomerEmails(editedCustomerEmail);
        setCustomerEmails(data);
      } catch (error) {
        console.error('Failed to search customer emails:', error);
      }
    }, 300); // 300ms debounce

    return () => clearTimeout(timeoutId);
  }, [editedCustomerEmail, changeContactDialogOpen]);

  // Real-time updates for new messages
  const queryClient = useQueryClient();
  useSSE({
    onEvent: (event) => {
      if (event.type === 'ticket-tags-updated') {
        // Tags changed (by another agent, a rule, or an auto-reply): update TagManager's cache
        const { ticketId, tags } = event.data as { ticketId: number; tags: Tag[] };
        if (ticketId === Number(id)) {
          queryClient.setQueryData(['tickets', ticketId, 'tags'], tags);
          loadHistory();
        }
      }

      if (event.type === 'draft-saved') {
        // An AI agent left a draft for this user. Never replace what they are typing.
        const { ticketId, userId } = event.data as { ticketId: number; userId: number };
        if (ticketId === Number(id) && userId === currentUser?.id) {
          const isEmpty = !replyContent.replace(/<(?!img\b)[^>]*>/gi, '').replace(/&nbsp;/g, ' ').trim();
          if (isEmpty) {
            draftsApi.get(ticketId).then((draft) => {
              setReplyContent((current) => (current === replyContent ? draft.content : current));
              setDraftSaved(true);
              toast.info('An agent drafted a reply for you to review');
            }).catch((error) => console.error('Failed to load draft:', error));
          } else {
            toast.info('An agent saved a new draft. It is not shown, because your reply box is not empty.');
          }
        }
      }

      if (event.type === 'new-message') {
        const messageEvent = event as NewMessageEvent;
        if (messageEvent.data.ticketId === Number(id)) {
          // Seen it live, so it shouldn't show as unread when going back to the inbox
          ticketsApi.markRead(Number(id)).catch(() => {});

          // Add new message to the list (check for duplicates first)
          setTicket((prev) => {
            if (!prev) return prev;

            // Check if message already exists (prevents duplicates from optimistic updates)
            const messageExists = prev.messages.some(m => m.id === messageEvent.data.message.id);
            if (messageExists) return prev;

            return {
              ...prev,
              messages: [...prev.messages, messageEvent.data.message],
            };
          });

          // Scroll to bottom when new message arrives
          setTimeout(() => {
            if (messagesPanelRef.current) {
              messagesPanelRef.current.scrollTop = messagesPanelRef.current.scrollHeight;
            }
          }, 100);
        }
      }

      if (event.type === 'message-deleted') {
        const deleteEvent = event as MessageDeletedEvent;
        if (deleteEvent.data.ticketId === Number(id)) {
          // Mark message as deleting to trigger fade-out animation
          setDeletingMessageIds((prev) => new Set(prev).add(deleteEvent.data.messageId));

          // Remove the message after fade-out animation completes (300ms)
          setTimeout(() => {
            setTicket((prev) => {
              if (!prev) return prev;

              return {
                ...prev,
                messages: prev.messages.filter(m => m.id !== deleteEvent.data.messageId),
              };
            });

            // Clean up deletingMessageIds
            setDeletingMessageIds((prev) => {
              const next = new Set(prev);
              next.delete(deleteEvent.data.messageId);
              return next;
            });
          }, 300);
        }
      }

      if (event.type === 'user-composing') {
        const composingEvent = event as UserComposingEvent;
        if (composingEvent.data.ticketId === Number(id) && composingEvent.data.userEmail !== currentUser?.email) {
          const userEmail = composingEvent.data.userEmail;

          // Add user to composing list
          setComposingUsers((prev) => {
            const existing = prev.find((u) => u.email === userEmail);
            if (existing) return prev;
            return [...prev, { email: userEmail, name: composingEvent.data.userName }];
          });

          // Clear any existing timeout for this user (reset the 5s timer)
          const existingTimeout = composingUserTimeoutsRef.current.get(userEmail);
          if (existingTimeout) {
            clearTimeout(existingTimeout);
          }

          // Remove user after 5 seconds (typing stopped)
          const timeout = setTimeout(() => {
            setComposingUsers((prev) => prev.filter((u) => u.email !== userEmail));
            composingUserTimeoutsRef.current.delete(userEmail);
          }, 5000);

          composingUserTimeoutsRef.current.set(userEmail, timeout);
        }
      }

      if (event.type === 'ticket-update') {
        const ticketUpdateEvent = event as any;
        if (ticketUpdateEvent.data.id === Number(id)) {
          // Update ticket fields (status, priority, assignee, etc.)
          setTicket((prev) => {
            if (!prev) return prev;

            return {
              ...prev,
              status: ticketUpdateEvent.data.status,
              priority: ticketUpdateEvent.data.priority,
              assignee_id: ticketUpdateEvent.data.assignee_id,
              updated_at: ticketUpdateEvent.data.updated_at,
            };
          });
          loadHistory();
        }
      }
    },
  });

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !id) return;

    setIsUploading(true);
    try {
      for (const file of Array.from(files)) {
        const fileInfo = await uploadFile(Number(id), file);
        setAttachments(prev => [...prev, fileInfo]);
      }
    } catch (error) {
      console.error('Failed to upload file:', error);
      // The server explains rejections (type not allowed, too large) in { error }
      const serverError = error instanceof ApiError ? (error.data as { error?: string } | undefined)?.error : undefined;
      const errorMessage = serverError || 'Failed to upload file. Please try again.';
      toast.error('Failed to upload file', {
        description: errorMessage
      });
    } finally {
      setIsUploading(false);
      // Reset file input
      e.target.value = '';
    }
  };

  const handleRemoveAttachment = (index: number) => {
    setAttachments(prev => prev.filter((_, i) => i !== index));
  };

  // Notify other agents that user is composing
  const notifyComposing = useCallback(() => {
    if (!id) return;

    // Throttle composing notifications (max once every 3 seconds)
    if (composingTimeoutRef.current) return;

    ticketsApi.notifyComposing(Number(id)).catch(console.error);

    composingTimeoutRef.current = setTimeout(() => {
      composingTimeoutRef.current = null;
    }, 3000);
  }, [id]);

  // Track when user types to notify composing
  useEffect(() => {
    if (replyContent.trim()) {
      notifyComposing();
    }
  }, [replyContent, notifyComposing]);

  // Extract inline images from HTML and convert to file attachments
  const extractInlineImages = async (html: string): Promise<{ html: string; inlineImages: Array<{ blob: Blob; filename: string; cid: string }> }> => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const images = doc.querySelectorAll('img[src^="data:"]');
    const inlineImages: Array<{ blob: Blob; filename: string; cid: string }> = [];

    for (let i = 0; i < images.length; i++) {
      const img = images[i] as HTMLImageElement;
      const dataURL = img.src;

      try {
        // Convert data URL to blob
        const response = await fetch(dataURL);
        const blob = await response.blob();

        // Generate unique CID
        const cid = `image-${Date.now()}-${i}`;
        const extension = blob.type.split('/')[1] || 'png';
        const filename = `${cid}.${extension}`;

        // Replace data URL with CID reference in HTML
        img.src = `cid:${cid}`;

        inlineImages.push({ blob, filename, cid });
      } catch (error) {
        console.error('Failed to process inline image:', error);
      }
    }

    return {
      html: doc.body.innerHTML,
      inlineImages,
    };
  };

  const handleSendReply = () => {
    if (!id || !replyContent.trim()) return;

    // Check for collision - warn if someone else is composing
    if (composingUsers.length > 0 && !isInternal) {
      setShowCollisionWarning(true);
      return;
    }

    // No collision, send directly
    sendReply();
  };

  const sendReply = async () => {
    if (!id || !replyContent.trim()) return;

    try {
      setIsSending(true);
      setShowCollisionWarning(false);

      // Extract inline images from HTML
      const { html: htmlWithCids, inlineImages } = await extractInlineImages(replyContent);

      // Upload inline images as attachments
      const inlineAttachments: Array<UploadedFile & { cid: string }> = [];

      for (const image of inlineImages) {
        try {
          const data = await uploadFile(Number(id), image.blob, image.filename);
          inlineAttachments.push({ ...data, cid: image.cid });
        } catch (error) {
          console.error('Failed to upload inline image:', error);
        }
      }

      // Combine regular attachments with inline image attachments
      const allAttachments = [...attachments, ...inlineAttachments];

      // Determine primary recipient based on reply-to or default
      let primaryRecipient = ticket?.customer_email || '';
      if (replyToMessageId) {
        const replyToMessage = ticket?.messages?.find(m => m.id === replyToMessageId);
        primaryRecipient = replyToMessage?.sender_email || ticket?.customer_email || '';
      }

      // Build complete To list: primary recipient + additional To emails (no duplicates)
      const allToEmails = [primaryRecipient, ...toEmails.filter(e => e.toLowerCase() !== primaryRecipient.toLowerCase())];

      // Send message with cid: references in HTML
      // Backend will convert to cid: for email, and when messages are displayed
      // we'll replace cid: with /api/attachments/:id using attachment IDs
      await ticketsApi.reply(Number(id), {
        body: htmlWithCids,  // Keep cid: references in database
        type: isInternal ? 'note' : 'email',
        uploadedFiles: allAttachments.length > 0 ? allAttachments : undefined,
        to_emails: !isInternal ? allToEmails : undefined, // Always send to_emails for email type
        cc_emails: ccEmails.length > 0 ? ccEmails : undefined,
        reply_to_message_id: replyToMessageId || undefined,
        scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
      });

      // Message will be added via SSE event (no optimistic update to avoid duplicates)

      // Show toast for scheduled messages
      if (scheduledAt) {
        toast.success('Reply scheduled', {
          description: `Will be sent on ${formatAbsoluteDate(scheduledAt)}`
        });
      }

      // Clear the form
      setReplyContent('');
      setIsInternal(false);
      setAttachments([]);
      if (ticket) prefillRecipients(ticket); // back to reply-all for the next reply
      setShowToInput(false);
      setShowCcInput(false);
      setReplyToMessageId(null);
      setScheduledAt('');
      setShowSchedulePicker(false);

      // Delete the draft
      try {
        await draftsApi.delete(Number(id));
      } catch (error) {
        console.log('No draft to delete');
      }
    } catch (error) {
      console.error('Failed to send reply:', error);
      toast.error('Failed to send reply. Please try again.');
    } finally {
      setIsSending(false);
    }
  };

  const handleGenerateAIResponse = async () => {
    if (!id) return;

    try {
      setIsGeneratingResponse(true);
      const result = await ticketsApi.generateResponse(Number(id), replyContent);

      // Insert AI response into the editor
      if (result.response) {
        setReplyContent(result.response);
      }
    } catch (error) {
      console.error('Failed to generate AI response:', error);
      if (error instanceof ApiError && error.status === 404) {
        toast.error('AI response generation is not configured', {
          description: 'Please set AI_RESPONSE_API_URL in the server configuration'
        });
      } else {
        toast.error('Failed to generate AI response. Please try again.');
      }
    } finally {
      setIsGeneratingResponse(false);
    }
  };

  const handleDeleteMessage = (messageId: number) => {
    setMessageToDelete(messageId);
    setDeleteConfirmOpen(true);
  };

  const confirmDeleteMessage = async () => {
    if (!messageToDelete) return;

    try {
      await messagesApi.delete(messageToDelete);
      // Message will be removed via SSE event
      setDeleteConfirmOpen(false);
      setMessageToDelete(null);
      toast.success('Message deleted');
    } catch (error) {
      console.error('Failed to delete message:', error);
      toast.error('Failed to delete message. Please try again.');
    }
  };

  const handleCancelScheduled = async (messageId: number) => {
    try {
      await messagesApi.cancelScheduled(messageId);
      // Remove from UI
      setTicket((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          messages: prev.messages.filter(m => m.id !== messageId),
        };
      });
      toast.success('Scheduled message cancelled');
    } catch (error) {
      console.error('Failed to cancel scheduled message:', error);
      toast.error('Failed to cancel scheduled message. Please try again.');
    }
  };

  const handleStatusChange = async (newStatus: string) => {
    if (!id) return;

    try {
      const updatedTicket = await ticketsApi.update(Number(id), {
        status: newStatus as any,
      });
      setTicket((prev) => (prev ? { ...prev, ...updatedTicket } : prev));
    } catch (error) {
      console.error('Failed to update status:', error);
      toast.error('Failed to update status. Please try again.');
    }
  };

  const handlePriorityChange = async (newPriority: string) => {
    if (!id) return;

    try {
      const updatedTicket = await ticketsApi.update(Number(id), {
        priority: newPriority as any,
      });
      setTicket((prev) => (prev ? { ...prev, ...updatedTicket } : prev));
    } catch (error) {
      console.error('Failed to update priority:', error);
      toast.error('Failed to update priority. Please try again.');
    }
  };

  const handleAssigneeChange = async (value: string) => {
    if (!id) return;

    try {
      const assigneeId = value === 'unassigned' ? null : Number(value);
      const updatedTicket = await ticketsApi.update(Number(id), {
        assignee_id: assigneeId,
      });
      setTicket((prev) => (prev ? { ...prev, ...updatedTicket } : prev));
    } catch (error) {
      console.error('Failed to update assignee:', error);
      toast.error('Failed to update assignee. Please try again.');
    }
  };

  const handleFollowUpChange = async (value: string) => {
    if (!id) return;

    try {
      const followUpAt = value || null;
      const updatedTicket = await ticketsApi.update(Number(id), {
        follow_up_at: followUpAt,
      });
      setTicket((prev) => (prev ? { ...prev, ...updatedTicket } : prev));
      if (followUpAt) {
        toast.success('Follow-up date set');
      } else {
        toast.success('Follow-up date cleared');
      }
    } catch (error) {
      console.error('Failed to update follow-up date:', error);
      toast.error('Failed to update follow-up date. Please try again.');
    }
  };

  const handleDeleteDraft = async () => {
    if (!id) return;

    try {
      await draftsApi.delete(Number(id));
      setReplyContent('');
      setDraftSaved(false);
    } catch (error) {
      console.error('Failed to delete draft:', error);
      toast.error('Failed to delete draft. Please try again.');
    }
  };

  const handleAddCcEmail = () => {
    const email = ccInputValue.trim();
    if (!email) return;

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      toast.error('Please enter a valid email address');
      return;
    }

    // Check if email already exists
    if (ccEmails.includes(email) || email === ticket?.customer_email) {
      toast.error('This email is already in the recipient list');
      return;
    }

    setCcEmails([...ccEmails, email]);
    setCcInputValue('');
  };

  const handleRemoveCcEmail = (email: string) => {
    setCcEmails(ccEmails.filter(e => e !== email));
  };

  const handleAddToEmail = () => {
    const email = toInputValue.trim();
    if (!email) return;

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      toast.error('Please enter a valid email address');
      return;
    }

    // Check if email already exists in To or CC
    if (toEmails.includes(email) || ccEmails.includes(email)) {
      toast.error('This email is already in the recipient list');
      return;
    }

    setToEmails([...toEmails, email]);
    setToInputValue('');
  };

  const handleRemoveToEmail = (email: string) => {
    setToEmails(toEmails.filter(e => e !== email));
  };

  const handleOpenChangeContactDialog = () => {
    if (ticket) {
      setEditedCustomerEmail(ticket.customer_email);
      setEditedCustomerName(ticket.customer_name || '');
      setChangeContactDialogOpen(true);
    }
  };

  const handleSaveCustomerContact = async () => {
    if (!id || !editedCustomerEmail.trim()) return;

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(editedCustomerEmail)) {
      toast.error('Please enter a valid email address');
      return;
    }

    try {
      await ticketsApi.update(Number(id), {
        customer_email: editedCustomerEmail.trim(),
        customer_name: editedCustomerName.trim() || undefined,
      });

      // Reload the full ticket to get updated customer_ticket_count and other data
      await loadTicket();

      setChangeContactDialogOpen(false);
      toast.success('Customer contact updated');
    } catch (error) {
      console.error('Failed to update customer contact:', error);
      toast.error('Failed to update customer contact. Please try again.');
    }
  };

  const handleCancelChangeContact = () => {
    setChangeContactDialogOpen(false);
    setEditedCustomerEmail('');
    setEditedCustomerName('');
  };

  const handleNewConversation = async () => {
    if (!ticket) return;

    try {
      // Create ticket via API client
      const data = await ticketsApi.create({
        subject: newEmailSubject || 'New message',
        customer_email: ticket.customer_email,
        message_body: '',  // Empty body - ticket starts with no messages
      });

      // Reset form and close modal
      setNewEmailSubject('');
      setShowNewEmailModal(false);

      // Navigate to the new ticket
      window.location.href = `/tickets/${data.id}`;
    } catch (error) {
      console.error('Failed to create ticket:', error);
      toast.error('Failed to create ticket', {
        description: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  };

  const handleReplyToMessage = (messageId: number) => {
    if (!ticket) return;

    // Find the message
    const message = ticket.messages?.find(m => m.id === messageId);
    if (!message) return;

    // Set the reply_to_message_id for backend to quote this specific message
    setReplyToMessageId(messageId);
    openComposer(); // the reply is written in the composer, so show it

    const senderName = message.sender_name || message.sender_email;
    toast.success(`Replying to ${senderName}`, {
      description: `Email will be sent to ${message.sender_email}`
    });
  };

  const handleForwardEmail = (messageId: number) => {
    setMessageToForward(messageId);
    setShowForwardEmailModal(true);
  };

  const handleSubmitForwardEmail = async () => {
    if (!messageToForward || !forwardEmailAddress.trim()) return;

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(forwardEmailAddress)) {
      toast.error('Please enter a valid email address');
      return;
    }

    try {
      setIsForwarding(true);

      // Call the forward API endpoint
      await ticketsApi.forwardMessage(messageToForward, forwardEmailAddress.trim(), forwardComments.trim());

      // Reset form and close modal
      setForwardEmailAddress('');
      setForwardComments('');
      setShowForwardEmailModal(false);
      setMessageToForward(null);

      toast.success('Email forwarded successfully');
    } catch (error) {
      console.error('Failed to forward email:', error);
      toast.error('Failed to forward email', {
        description: error instanceof Error ? error.message : 'Unknown error'
      });
    } finally {
      setIsForwarding(false);
    }
  };

  // Build sorted timeline: messages + history entries by timestamp
  // Must be before early returns to satisfy Rules of Hooks
  const timeline = useMemo(() => {
    if (!ticket) return [];

    // Combine messages and history entries
    const messages = ticket.messages || [];
    const history = ticketHistory || [];
    const combined = [...messages, ...history];

    // Sort by timestamp (oldest first)
    return combined.sort((a, b) => {
      const aTime = 'created_at' in a ? a.created_at : a.changed_at;
      const bTime = 'created_at' in b ? b.created_at : b.changed_at;
      return new Date(aTime).getTime() - new Date(bTime).getTime();
    });
  }, [ticket, ticketHistory]);

  // Create users lookup map for history entries
  const usersMap = useMemo(() =>
    Object.fromEntries(users.map(u => [u.id, u.name])),
    [users]
  );

  // Handle composer resize. Pointer capture sends every move (and the release) to the handle,
  // even when the cursor is over an email iframe; with document listeners those events went
  // into the iframe, so the drag stalled or never ended. DOM is updated directly while dragging.
  const handleResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    setIsResizing(true);

    const startY = e.clientY;
    const startHeight = composerRef.current?.offsetHeight || 250;
    let finalHeight = startHeight;
    let ended = false;

    const handleMove = (moveEvent: PointerEvent) => {
      finalHeight = Math.max(150, Math.min(window.innerHeight * 0.7, startHeight + (startY - moveEvent.clientY)));
      if (composerRef.current) {
        composerRef.current.style.height = `${finalHeight}px`;
      }
    };

    const handleEnd = () => {
      if (ended) return;
      ended = true;
      handle.removeEventListener('pointermove', handleMove);
      handle.removeEventListener('pointerup', handleEnd);
      handle.removeEventListener('pointercancel', handleEnd);
      handle.removeEventListener('lostpointercapture', handleEnd);
      setIsResizing(false);
      setComposerHeight(Math.round(finalHeight));
      localStorage.setItem('composerHeight', String(Math.round(finalHeight)));
    };

    handle.addEventListener('pointermove', handleMove);
    handle.addEventListener('pointerup', handleEnd);
    handle.addEventListener('pointercancel', handleEnd);
    handle.addEventListener('lostpointercapture', handleEnd);
  }, []);

  // Render reply editor (can be shown inline or floating at bottom)
  const renderReplyEditor = (isFloating = false) => {
    if (!ticket) return null;

    return (
      <div className={isFloating ? "flex flex-col h-full min-h-0" : "space-y-4 my-8"}>
        <Card className={isFloating ? "p-0 border-0 bg-transparent shadow-none flex flex-col h-full min-h-0" : "lg:p-6 lg:border p-0 border-0 lg:bg-card bg-transparent shadow-none"}>
          <div className={isFloating ? "flex flex-col h-full min-h-0 gap-2" : "space-y-4"}>
            {/* Reply-to indicator when replying to a specific message */}
            {replyToMessageId && (
              <div className="flex items-center gap-2 text-sm bg-info-subtle text-info px-3 py-2 rounded-md border border-info-border flex-shrink-0">
                <Reply className="h-4 w-4 flex-shrink-0" />
                <span className="flex-1 truncate">
                  Replying to {(() => {
                    const replyToMessage = ticket?.messages?.find(m => m.id === replyToMessageId);
                    return replyToMessage?.sender_name || replyToMessage?.sender_email || 'message';
                  })()}
                </span>
                <button
                  onClick={() => setReplyToMessageId(null)}
                  className="p-1 rounded hover:bg-info/10"
                  title="Clear reply-to"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* Recipients Section with Draft Status */}
            <div className={isFloating ? "space-y-2 flex-shrink-0" : "space-y-2"}>
              <div className="flex items-center justify-between gap-4">
                {!isInternal ? (
                  <div className="flex items-center flex-wrap gap-2 text-sm">
                    <span className="text-muted-foreground">To:</span>
                    {/* Primary recipient (based on reply-to or default) */}
                    <Badge variant="secondary" className="text-sm">
                      {(() => {
                        // Show specific recipient if replying to a message
                        if (replyToMessageId) {
                          const replyToMessage = ticket?.messages?.find(m => m.id === replyToMessageId);
                          return replyToMessage?.sender_email || ticket?.customer_email;
                        }
                        return ticket?.customer_email;
                      })()}
                    </Badge>
                    {/* Additional To recipients */}
                    {toEmails.map((email) => (
                      <Badge key={email} variant="secondary" className="text-sm">
                        {email}
                        <button
                          onClick={() => handleRemoveToEmail(email)}
                          className="ml-1 hover:text-destructive"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </Badge>
                    ))}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowToInput(!showToInput)}
                      className="h-6 px-2 text-xs"
                    >
                      <Plus className="h-3 w-3 mr-1" />
                      Add To
                    </Button>

                    {/* CC recipients */}
                    {ccEmails.length > 0 && (
                      <>
                        <span className="text-muted-foreground">Cc:</span>
                        {ccEmails.map((email) => (
                          <Badge key={email} variant="outline" className="text-sm">
                            {email}
                            <button
                              onClick={() => handleRemoveCcEmail(email)}
                              className="ml-1 hover:text-destructive"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </Badge>
                        ))}
                      </>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowCcInput(!showCcInput)}
                      className="h-6 px-2 text-xs"
                    >
                      <Plus className="h-3 w-3 mr-1" />
                      Add Cc
                    </Button>
                  </div>
                ) : (
                  <div />
                )}
                <div className="flex items-center gap-2 self-start shrink-0">
                  {(isSavingDraft || draftSaved) && (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      {isSavingDraft ? (
                        <>
                          <Save className="h-4 w-4 animate-pulse" />
                          <span>Saving draft...</span>
                        </>
                      ) : (
                        <>
                          <Save className="h-4 w-4 text-success" />
                          <span className="text-success">Draft saved</span>
                        </>
                      )}
                    </div>
                  )}
                  {replyContent.trim() && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={handleDeleteDraft}
                      className="h-6 w-6 p-0"
                      title="Delete draft"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                  {isFloating && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setIsComposerMinimized(true)}
                      className="h-6 w-6 p-0"
                      title="Close (keeps the draft)"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>

              {/* To Email Input */}
              {!isInternal && showToInput && (
                <div className="flex gap-2">
                  <Combobox
                    placeholder="Enter email address"
                    value={toInputValue}
                    onChange={setToInputValue}
                    options={customerEmails}
                    className="flex-1"
                    onEnter={handleAddToEmail}
                  />
                  <Button
                    size="sm"
                    onClick={handleAddToEmail}
                    className="h-8"
                  >
                    Add
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setShowToInput(false);
                      setToInputValue('');
                    }}
                    className="h-8"
                  >
                    Cancel
                  </Button>
                </div>
              )}

              {/* Cc Email Input */}
              {!isInternal && showCcInput && (
                <div className="flex gap-2">
                  <Combobox
                    placeholder="Enter email address"
                    value={ccInputValue}
                    onChange={setCcInputValue}
                    options={customerEmails}
                    className="flex-1"
                    onEnter={handleAddCcEmail}
                  />
                  <Button
                    size="sm"
                    onClick={handleAddCcEmail}
                    className="h-8"
                  >
                    Add
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setShowCcInput(false);
                      setCcInputValue('');
                    }}
                    className="h-8"
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>

            {/* Composing Indicator */}
            {composingUsers.length > 0 && (
              <div className="flex items-center gap-2 text-sm text-warning bg-warning-subtle px-3 py-2 rounded-md border border-warning-border flex-shrink-0">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>
                  {composingUsers.map((u) => u.name).join(', ')} {composingUsers.length === 1 ? 'is' : 'are'} composing a reply...
                </span>
              </div>
            )}

            {/* Reply Editor */}
            <div data-reply-editor className={isFloating ? "flex-1 min-h-0" : ""}>
              <RichTextEditor
                content={replyContent}
                onChange={setReplyContent}
                placeholder="Type your reply here... (Press / for templates)"
                disabled={isSending}
                className={isInternal ? 'border-note-border bg-note-subtle' : ''}
                cannedResponses={cannedResponses}
                variables={{
                  customer_name: ticket.customer_name || ticket.customer_email || 'Customer',
                  customer_first_name: (ticket.customer_name || ticket.customer_email || 'Customer').split(' ')[0],
                  customer_email: ticket.customer_email || '',
                  ticket_id: String(ticket.id),
                  ticket_subject: ticket.subject,
                }}
                onFileUpload={handleFileUpload}
                isUploading={isUploading}
                onAiSuggest={handleGenerateAIResponse}
                isGeneratingAi={isGeneratingResponse}
                fillHeight={isFloating}
                autoFocus={isFloating && focusComposerOnOpen}
              />
            </div>

            {/* Attachments */}
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-2 flex-shrink-0">
                {attachments.map((file, index) => (
                  <div
                    key={index}
                    className="flex items-center gap-2 px-3 py-2 bg-muted rounded-md text-sm"
                  >
                    <File className="h-4 w-4" />
                    <span className="truncate max-w-xs">{file.filename}</span>
                    <span className="text-muted-foreground">({formatFileSize(file.size)})</span>
                    <button
                      onClick={() => handleRemoveAttachment(index)}
                      className="hover:text-destructive"
                      title="Remove attachment"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Actions */}
            <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="internal"
                  checked={isInternal}
                  onCheckedChange={(checked) => setIsInternal(checked === true)}
                />
                <Label htmlFor="internal" className="text-sm cursor-pointer">
                  Internal Note<span className="hidden sm:inline"> (not sent to customer)</span>
                </Label>
              </div>

              <div className="flex-1" />

              {/* Schedule picker */}
              {!isInternal && (
                <div className="flex items-center gap-2">
                  {showSchedulePicker ? (
                    <div className="flex items-center gap-2">
                      <Input
                        type="datetime-local"
                        value={scheduledAt}
                        onChange={(e) => setScheduledAt(e.target.value)}
                        min={new Date().toISOString().slice(0, 16)}
                        className="w-auto text-sm"
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setShowSchedulePicker(false);
                          setScheduledAt('');
                        }}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowSchedulePicker(true)}
                      title="Schedule for later"
                    >
                      <Clock className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              )}

              <div className="flex gap-2 w-full sm:w-auto">
                <Button
                  onClick={handleSendReply}
                  disabled={!replyContent.trim() || isSending}
                  className="flex-1 sm:flex-initial"
                >
                  {isSending ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {scheduledAt ? 'Scheduling...' : 'Sending...'}
                    </>
                  ) : (
                    <>
                      {scheduledAt ? (
                        <>
                          <Calendar className="mr-2 h-4 w-4" />
                          Schedule
                        </>
                      ) : (
                        <>
                          <Send className="mr-2 h-4 w-4" />
                          {isInternal ? 'Add Note' : 'Send Reply'}
                        </>
                      )}
                    </>
                  )}
                </Button>
              </div>
            </div>
          </div>
        </Card>
      </div>
    );
  };

  if (isLoading) {
    return (
      <div className="h-full flex flex-col bg-muted/20">
        {/* Header placeholder with back button only */}
        <AppHeader className="flex-shrink-0">
          <div className="px-2 sm:px-4 py-2">
            <BackButton to="/tickets" />
          </div>
        </AppHeader>

        {/* Centered loading indicator */}
        <div className="flex-1 flex flex-col items-center justify-center gap-4">
          <Loader2 className="h-12 w-12 animate-spin text-primary" />
          <p className="text-base font-medium text-foreground">Loading ticket...</p>
        </div>
      </div>
    );
  }

  if (!ticket) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Card className="p-8">
          <p className="text-muted-foreground">Ticket not found</p>
          <Link to="/tickets">
            <Button className="mt-4">Back to Tickets</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-muted/20">
      {/* Header - Fixed at top */}
      <AppHeader className="flex-shrink-0">
        <div className="px-2 sm:px-4 py-2">
          {/* Mobile: Top Bar with Back Button and Action Buttons */}
          <div className="flex lg:hidden items-center gap-2 mb-2">
            <BackButton to="/tickets" />
            <div className="flex-1" />
            <div className="flex items-center gap-2">
              <Link to="/search" className="flex items-center justify-center h-9 w-9 flex-shrink-0">
                <Search className="h-5 w-5" />
              </Link>
              <Button
                variant="outline"
                size="icon"
                className="flex-shrink-0"
                onClick={() => setCustomerInfoDrawerOpen(true)}
              >
                <Menu className="h-4 w-4" />
              </Button>
            </div>
          </div>

          {/* Mobile: which ticket this is (status, priority etc. are in the menu drawer) */}
          <div className="lg:hidden px-1 pb-1">
            {/* Clamped to two lines; tap to read a long subject in full */}
            <button type="button" className="block w-full text-left" onClick={() => setSubjectExpanded(e => !e)}>
              <TicketSubject subject={ticket.subject} className={subjectExpanded ? '' : '[&_h1]:line-clamp-2'} />
            </button>
            <div className="flex items-center gap-1.5 mt-1 text-xs text-muted-foreground min-w-0">
              <span className="flex-shrink-0">#{ticket.id}</span>
              <span>•</span>
              <span className="truncate">{ticket.customer_name || ticket.customer_email}</span>
              <StatusBadge status={ticket.status} className="flex-shrink-0" />
              {ticket.priority !== 'normal' && <PriorityBadge priority={ticket.priority} className="flex-shrink-0" />}
            </div>
          </div>

          {/* Desktop: Two-column layout */}
          <div className="hidden lg:flex gap-4">
            {/* Left Column: Back Button */}
            <div className="flex-shrink-0">
              <BackButton to="/tickets" />
            </div>

            {/* Right Column: Content */}
            <div className="flex-1 min-w-0">
              {/* Top Row: Subject and Controls */}
              <div className="flex items-start gap-4 mb-2">
                {/* Subject */}
                <div className="flex-1 min-w-0">
                  <TicketSubject subject={ticket.subject} />
                </div>

                {/* Action Buttons and Dropdowns */}
                <div className="flex items-center gap-2 flex-shrink-0">
                  <Select value={ticket.status} onValueChange={handleStatusChange}>
                    <SelectTrigger className="w-[140px] text-xs sm:text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="new">{STATUS_LABELS.new}</SelectItem>
                      <SelectItem value="open">{STATUS_LABELS.open}</SelectItem>
                      <SelectItem value="awaiting_customer">{STATUS_LABELS.awaiting_customer}</SelectItem>
                      <SelectItem value="resolved">{STATUS_LABELS.resolved}</SelectItem>
                    </SelectContent>
                  </Select>

                  <Select value={ticket.priority} onValueChange={handlePriorityChange}>
                    <SelectTrigger className="w-[100px] text-xs sm:text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="low">{PRIORITY_LABELS.low}</SelectItem>
                      <SelectItem value="normal">{PRIORITY_LABELS.normal}</SelectItem>
                      <SelectItem value="high">{PRIORITY_LABELS.high}</SelectItem>
                      <SelectItem value="urgent">{PRIORITY_LABELS.urgent}</SelectItem>
                    </SelectContent>
                  </Select>

                  <Select
                    value={ticket.assignee_id ? String(ticket.assignee_id) : 'unassigned'}
                    onValueChange={handleAssigneeChange}
                  >
                    <SelectTrigger className="w-[140px] text-xs sm:text-sm">
                      <SelectValue placeholder="Unassigned" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="unassigned">Unassigned</SelectItem>
                      {sortedActiveUsers.map((u) => (
                        <SelectItem key={u.id} value={String(u.id)}>
                          {u.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="outline"
                        size="icon"
                        className={`flex-shrink-0 ${ticket.follow_up_at ? 'text-primary border-primary' : ''}`}
                        title={ticket.follow_up_at ? `Follow-up: ${formatDay(ticket.follow_up_at)}` : 'Set follow-up date'}
                      >
                        <CalendarClock className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="p-3 w-[200px]">
                      <Label className="text-xs text-muted-foreground mb-2 block">Follow-up Date</Label>
                      <Input
                        type="date"
                        value={ticket.follow_up_at ? ticket.follow_up_at.split('T')[0] : ''}
                        onChange={(e) => handleFollowUpChange(e.target.value)}
                        className="w-full"
                      />
                      {ticket.follow_up_at && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="w-full mt-2"
                          onClick={() => handleFollowUpChange('')}
                        >
                          <X className="h-3 w-3 mr-1" />
                          Clear
                        </Button>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Link to="/search">
                    <Button variant="outline" size="icon" className="flex-shrink-0">
                      <Search className="h-4 w-4" />
                    </Button>
                  </Link>
                </div>
              </div>

              {/* Bottom Row: Ticket Details */}
              <div className="flex flex-wrap items-center gap-2">
                <TicketMetadata
                  ticketId={ticket.id}
                  createdAt={
                    ticket.messages?.find(m => m.sender_email === ticket.customer_email)?.created_at ||
                    ticket.messages?.[0]?.created_at ||
                    ticket.created_at
                  }
                />
                <span className="text-sm text-muted-foreground">•</span>
                <TagManager ticketId={ticket.id} showTags={true} showAddButton={true} />
              </div>
            </div>
          </div>

        </div>
      </AppHeader>

      {/* Main Content Area - Two independent scrolling panels */}
      <div className="flex-1 flex overflow-hidden min-h-0">
        {/* Left Panel: Messages Thread + Floating Composer */}
        <div className="flex-1 min-w-0 flex flex-col h-full">
          {/* Scrollable Messages Area */}
          <div ref={messagesPanelRef} className={`flex-1 min-w-0 overflow-y-auto lg:overflow-hidden lg:hover:overflow-y-auto ${isResizing || customerPanel.isResizing ? '[&_iframe]:pointer-events-none select-none' : ''}`}>
            <div className="px-2 sm:px-4 pt-4 pb-6 space-y-4 sm:space-y-6">

          {/* Mobile: created date and tags at the top of the thread (the subject is in the header) */}
          <div className="lg:hidden mb-4 pb-4 border-b">
            {/* Ticket Details */}
            <div className="space-y-2">
              {/* Ticket ID and Date */}
              <TicketMetadata
                ticketId={ticket.id}
                createdAt={
                  ticket.messages?.find(m => m.sender_email === ticket.customer_email)?.created_at ||
                  ticket.messages?.[0]?.created_at ||
                  ticket.created_at
                }
              />

              {/* Tags */}
              <div className="flex flex-wrap items-center gap-2">
                <TagManager ticketId={ticket.id} showTags={true} showAddButton={true} />
              </div>
            </div>
          </div>

          {timeline.length === 0 ? (
            <Card className="p-8 text-center">
              <p className="text-muted-foreground">No messages yet</p>
              <p className="text-xs text-muted-foreground mt-2">Compose your first message below to start the conversation</p>
            </Card>
          ) : (
            timeline.map((item, index) => {
            // Discriminate by property: history entries have 'field_name', messages have 'sender_email'
            if ('field_name' in item) {
              return (
                <TicketChangeEntry
                  key={`history-${item.id}`}
                  entry={item}
                  users={usersMap}
                />
              );
            }

            // Handle message
            const message = item;
            const isFirstMessage = timeline.findIndex(t => 'sender_email' in t) === index;
            const isDeleting = deletingMessageIds.has(message.id);

            return (
              <MessageItem
                key={message.id}
                message={message}
                customerEmail={ticket.customer_email}
                isFirstMessage={isFirstMessage}
                isDeleting={isDeleting}
                expandEmail={message.id === latestIncomingId}
                onReply={handleReplyToMessage}
                onForward={handleForwardEmail}
                onDelete={handleDeleteMessage}
                onCancelScheduled={setScheduledToCancel}
              />
            );
          })
          )}

          </div>
        </div>

          {/* Floating Reply Editor at Bottom */}
          <div
            ref={composerRef}
            className={`flex-shrink-0 border-t bg-background shadow-[0_-4px_6px_-1px_rgba(0,0,0,0.05)] flex flex-col ${isResizing ? '' : 'transition-[height] duration-200'} ${isComposerMinimized ? '' : 'max-sm:fixed max-sm:inset-x-0 max-sm:top-[var(--vv-top,0px)] max-sm:z-50 max-sm:!h-[var(--vv-height,100dvh)] max-sm:!transition-none max-sm:overscroll-contain max-sm:border-t-0 max-sm:pt-2'}`}
            style={{ height: isComposerMinimized ? 44 : composerHeight }}
          >
            {/* Minimized Bar */}
            {isComposerMinimized ? (
              <div
                className="h-full flex items-center justify-between px-4 sm:pl-[72px] cursor-pointer"
                onClick={() => {
                  if (!replyContent.trim()) setIsInternal(false);
                  openComposer();
                }}
              >
                <div className="flex items-center gap-1 text-sm text-muted-foreground">
                  {/* No onClick: the bar's handler opens the reply */}
                  <Button variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground">
                    <Mail className="h-4 w-4 mr-1.5" />
                    {replyContent.trim() ? 'Draft in progress...' : 'Write a reply'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-muted-foreground"
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsInternal(true);
                      openComposer();
                    }}
                  >
                    <StickyNote className="h-4 w-4 mr-1.5" />
                    Write a note
                  </Button>
                  {replyToMessageId && (
                    <Badge variant="secondary" className="text-xs">
                      Replying to message
                    </Badge>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* Resize Handle */}
                <div
                  className={`relative h-3 cursor-ns-resize touch-none select-none flex items-center justify-center hover:bg-muted/50 transition-colors flex-shrink-0 max-sm:hidden before:absolute before:inset-x-0 before:-top-2 before:-bottom-1 before:content-[''] ${isResizing ? 'bg-muted' : ''}`}
                  onPointerDown={handleResizeStart}
                  title="Drag to resize"
                >
                  <div className="w-12 h-1 rounded-full bg-muted-foreground/30" />
                </div>
                <div className="flex-1 min-h-0 px-2 sm:px-4 pb-3">
                  {renderReplyEditor(true)}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Right Panel: Customer Info Sidebar - Scrollable (or a thin strip when collapsed) */}
        {customerPanelCollapsed ? (
        <div className="hidden lg:flex shrink-0 border-l bg-background h-full w-11 flex-col items-center pt-4">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0 text-muted-foreground"
            onClick={() => setCustomerPanelCollapsed(false)}
            title="Show customer information"
            aria-label="Show customer information"
          >
            <UserIcon className="h-5 w-5" />
          </Button>
        </div>
        ) : (
        <div
          ref={customerPanel.panelRef}
          className={`hidden lg:block relative shrink-0 border-l bg-background h-full ${customerPanel.isResizing ? 'select-none' : ''}`}
          style={{ width: customerPanel.width }}
        >
          {/* Drag handle on the left edge; double-click resets the width */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize customer information panel"
            aria-valuenow={customerPanel.width}
            tabIndex={0}
            title="Drag to resize, double-click to reset"
            className={`absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/30 focus-visible:outline-none ${customerPanel.isResizing ? 'bg-primary/30' : ''}`}
            {...customerPanel.handleProps}
          />
          <div className="h-full overflow-y-auto lg:overflow-hidden lg:hover:overflow-y-auto">
            <div className="px-4 pt-4 pb-4 animate-slide-in-right">
              {/* Customer Information Header */}
              <div className="flex items-center gap-2 mb-4">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 p-0 -ml-1 text-muted-foreground"
                  onClick={() => setCustomerPanelCollapsed(true)}
                  title="Hide customer information"
                  aria-label="Hide customer information"
                >
                  <UserIcon className="h-5 w-5" />
                </Button>
                <h3 className="font-semibold">Customer Information</h3>
                <div className="ml-auto">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0"
                      >
                        <MoreVertical className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => setShowNewEmailModal(true)}>
                        <Mail className="h-4 w-4 mr-2" />
                        New Ticket
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={handleOpenChangeContactDialog}>
                        <Edit className="h-4 w-4 mr-2" />
                        Change Contact
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>

              <CustomerInfo
                customerName={ticket.customer_name}
                customerEmail={ticket.customer_email}
                customerTicketCount={ticket.customer_ticket_count}
                additionalInfo={additionalCustomerInfo}
                isLoadingAdditionalInfo={isLoadingCustomerInfo}
                additionalInfoError={customerInfoError}
              />
            </div>
          </div>
        </div>
        )}
      </div>

      {/* Mobile Drawer - Dropdowns + Customer Info (only visible on medium screens and smaller) */}
      <Sheet open={customerInfoDrawerOpen} onOpenChange={setCustomerInfoDrawerOpen} modal={false}>
        <SheetContent side="right" className="w-full sm:w-[400px] sm:max-w-md overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Ticket Details</SheetTitle>
          </SheetHeader>

          <div className="mt-6 space-y-6">
            {/* Ticket Controls */}
            <div className="space-y-3">
              <div>
                <Label className="text-xs text-muted-foreground mb-1.5 block">Status</Label>
                <Select value={ticket.status} onValueChange={(value) => {
                  handleStatusChange(value);
                  setCustomerInfoDrawerOpen(false);
                }}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="new">{STATUS_LABELS.new}</SelectItem>
                    <SelectItem value="open">{STATUS_LABELS.open}</SelectItem>
                    <SelectItem value="awaiting_customer">{STATUS_LABELS.awaiting_customer}</SelectItem>
                    <SelectItem value="resolved">{STATUS_LABELS.resolved}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label className="text-xs text-muted-foreground mb-1.5 block">Priority</Label>
                <Select value={ticket.priority} onValueChange={(value) => {
                  handlePriorityChange(value);
                  setCustomerInfoDrawerOpen(false);
                }}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="low">{PRIORITY_LABELS.low}</SelectItem>
                    <SelectItem value="normal">{PRIORITY_LABELS.normal}</SelectItem>
                    <SelectItem value="high">{PRIORITY_LABELS.high}</SelectItem>
                    <SelectItem value="urgent">{PRIORITY_LABELS.urgent}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label className="text-xs text-muted-foreground mb-1.5 block">Assigned To</Label>
                <Select
                  value={ticket.assignee_id ? String(ticket.assignee_id) : 'unassigned'}
                  onValueChange={(value) => {
                    handleAssigneeChange(value);
                    setCustomerInfoDrawerOpen(false);
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Unassigned" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="unassigned">Unassigned</SelectItem>
                    {sortedActiveUsers.map((u) => (
                      <SelectItem key={u.id} value={String(u.id)}>
                        {u.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label className="text-xs text-muted-foreground mb-1.5 block">Follow-up Date</Label>
                <div className="flex gap-2">
                  <Input
                    type="date"
                    value={ticket.follow_up_at ? ticket.follow_up_at.split('T')[0] : ''}
                    onChange={(e) => {
                      handleFollowUpChange(e.target.value);
                      setCustomerInfoDrawerOpen(false);
                    }}
                    className="flex-1"
                  />
                  {ticket.follow_up_at && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        handleFollowUpChange('');
                        setCustomerInfoDrawerOpen(false);
                      }}
                      title="Clear follow-up date"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            </div>

            <Separator />

            {/* Customer Information */}
            <div className="space-y-4">
              {/* Mobile: Show full-width stacked buttons instead of dropdown */}
              <div className="flex flex-col gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setCustomerInfoDrawerOpen(false);
                    setShowNewEmailModal(true);
                  }}
                  className="w-full h-9"
                >
                  <Mail className="h-4 w-4 mr-2" />
                  New Ticket
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setCustomerInfoDrawerOpen(false);
                    handleOpenChangeContactDialog();
                  }}
                  className="w-full h-9"
                >
                  <Edit className="h-4 w-4 mr-2" />
                  Change Contact
                </Button>
              </div>

              <h3 className="text-sm font-semibold flex items-center gap-2">
                <UserIcon className="h-4 w-4" />
                Customer Information
              </h3>

              <CustomerInfo
                customerName={ticket.customer_name}
                customerEmail={ticket.customer_email}
                customerTicketCount={ticket.customer_ticket_count}
                additionalInfo={additionalCustomerInfo}
                isLoadingAdditionalInfo={isLoadingCustomerInfo}
                additionalInfoError={customerInfoError}
              />
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* Cancel scheduled reply confirmation */}
      <ConfirmDialog
        open={scheduledToCancel !== null}
        onOpenChange={(open) => { if (!open) setScheduledToCancel(null); }}
        title="Cancel scheduled reply"
        description="Cancel this scheduled reply? It won't be sent, and it's removed from the thread."
        confirmLabel="Cancel reply"
        cancelLabel="Keep it"
        onConfirm={async () => {
          if (scheduledToCancel === null) return;
          await handleCancelScheduled(scheduledToCancel);
          setScheduledToCancel(null);
        }}
      />

      {/* Delete note confirmation */}
      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={(open) => { setDeleteConfirmOpen(open); if (!open) setMessageToDelete(null); }}
        title="Delete internal note"
        description="Delete this internal note? This can't be undone."
        confirmLabel="Delete note"
        onConfirm={confirmDeleteMessage}
      />

      {/* Collision warning: someone else is writing a reply */}
      <ConfirmDialog
        open={showCollisionWarning}
        onOpenChange={setShowCollisionWarning}
        title="Someone else is replying"
        description={<>
          <strong>{composingUsers.map((u) => u.name).join(', ')}</strong>{' '}
          {composingUsers.length === 1 ? 'is' : 'are'} writing a reply to this ticket right now. Sending yours too may give the customer duplicate or conflicting answers.
        </>}
        confirmLabel="Send anyway"
        destructive={false}
        onConfirm={sendReply}
      />

      {/* Change Contact Dialog */}
      <FormModal
        open={changeContactDialogOpen}
        onOpenChange={setChangeContactDialogOpen}
        title="Change Contact Information"
        description="Update the customer's email address and name for this ticket."
        onSubmit={async (e) => {
          e.preventDefault();
          setIsSavingContact(true);
          try {
            await handleSaveCustomerContact();
          } finally {
            setIsSavingContact(false);
          }
        }}
        onCancel={handleCancelChangeContact}
        isSubmitting={isSavingContact}
        submitDisabled={!editedCustomerEmail.trim()}
        submitLabel="Save Changes"
        size="md"
      >
        <div className="space-y-2">
          <Label htmlFor="customer-name">Customer Name</Label>
          <Input
            id="customer-name"
            placeholder="Enter customer name"
            value={editedCustomerName}
            onChange={(e) => setEditedCustomerName(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="customer-email">Customer Email *</Label>
          <Combobox
            id="customer-email"
            placeholder="Enter customer email"
            value={editedCustomerEmail}
            onChange={setEditedCustomerEmail}
            options={customerEmails}
            required
          />
        </div>
      </FormModal>

      {/* New Ticket Modal */}
      <FormModal
        open={showNewEmailModal}
        onOpenChange={setShowNewEmailModal}
        title="New Ticket"
        onSubmit={(e) => {
          e.preventDefault();
          handleNewConversation();
        }}
        onCancel={() => {
          setShowNewEmailModal(false);
          setNewEmailSubject('');
        }}
        submitLabel="Continue"
        size="sm"
      >
        <div>
          <Label htmlFor="new-recipient-email">Recipient Email</Label>
          <Input
            id="new-recipient-email"
            type="email"
            value={ticket?.customer_email || ''}
            disabled
            className="bg-muted"
          />
        </div>

        <div>
          <Label htmlFor="new-subject">Subject (optional)</Label>
          <Input
            id="new-subject"
            type="text"
            placeholder="Enter subject"
            value={newEmailSubject}
            onChange={(e) => setNewEmailSubject(e.target.value)}
            autoFocus
          />
        </div>

        <div className="text-sm text-muted-foreground">
          You'll be able to compose your message on the next screen with slash commands and rich text formatting.
        </div>
      </FormModal>

      {/* Forward Email Modal */}
      <FormModal
        open={showForwardEmailModal}
        onOpenChange={(open) => {
          setShowForwardEmailModal(open);
          if (!open) {
            setForwardEmailAddress('');
            setForwardComments('');
            setMessageToForward(null);
          }
        }}
        title="Forward Email"
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmitForwardEmail();
        }}
        onCancel={() => {
          setShowForwardEmailModal(false);
          setForwardEmailAddress('');
          setForwardComments('');
          setMessageToForward(null);
        }}
        submitLabel="Forward"
        isSubmitting={isForwarding}
        size="md"
      >
        <div className="space-y-4">
          <div>
            <Label htmlFor="forward-email">To</Label>
            <Input
              id="forward-email"
              type="email"
              placeholder="Enter email address"
              value={forwardEmailAddress}
              onChange={(e) => setForwardEmailAddress(e.target.value)}
              disabled={isForwarding}
              autoFocus
            />
          </div>

          <div>
            <Label htmlFor="forward-comments">Add a message (optional)</Label>
            <Textarea
              id="forward-comments"
              placeholder="Add context or notes for the recipient..."
              value={forwardComments}
              onChange={(e) => setForwardComments(e.target.value)}
              disabled={isForwarding}
              rows={4}
            />
          </div>

          <div className="text-sm text-muted-foreground">
            The original message will be included below your comments as a forwarded message.
          </div>
        </div>
      </FormModal>
    </div>
  );
}
