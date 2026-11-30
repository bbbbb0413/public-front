import React, { useState, useEffect, useRef, useContext, useCallback } from 'react';
import axios from 'axios';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import {
  getDocuments,
  uploadDocument,
  retryDocument,
  deleteDocument,
  askQuestionStream,
  getSessions,
  getSessionDetail,
  deleteSessionById,
  toggleSessionBookmark,
  renameSession,
  getBookmarks,
  getSessionBookmarks,
  createBookmark,
  deleteBookmark,
  subscribeIngestJob,
  getDocumentFile,
  SourceRef,
  SessionOut,
  BookmarkItem,
  AgentProgress,
  AgentPhase,
  AnswerFeedbackOut,
  submitAnswerFeedback,
  getSessionFeedback,
  deleteAnswerFeedback,
  getDocumentChunks,
  DocumentChunk,
} from '../api/ai';
import { AuthContext } from '../context/AuthContext';
import {
  AnswerFeedback,
  parseReasonsFromComment,
  stripReasonTags,
} from './AnswerFeedback';
import { formatDateTime } from '../utils/date';
import { PromptSettingsModal } from './ai/PromptSettingsModal';
import './AiService.css';

interface DocumentInfo {
  id: string;
  fileName: string;
  status: string;
  chunkCount: number;
  createdAt: string;
  step?: string;
  progress?: number;
  errorMessage?: string;
}

interface ChatMessage {
  sender: 'user' | 'ai';
  text: string;
  confidence?: number;
  missing?: string[];
  iterations?: number;
  sources?: SourceRef[];
  isError?: boolean;
  errorMessage?: string;
  isCancelled?: boolean;
  refinedQueries?: string[];
  isBudgetExhausted?: boolean;
  rewrittenQuery?: string;
}

const getSessionTurnIndex = (chatLog: ChatMessage[], index: number): number => {
  const excludedIndices = new Set<number>();
  chatLog.forEach((msg, i) => {
    if (msg.isError) {
      excludedIndices.add(i);
      if (i > 0 && chatLog[i - 1]?.sender === 'user') {
        excludedIndices.add(i - 1);
      }
    }
  });

  let validCount = 0;
  for (let i = 0; i <= index; i++) {
    if (!excludedIndices.has(i)) {
      validCount++;
    }
  }
  return validCount - 1;
};

const STEP_LABELS: Record<string, string> = {
  extract: '텍스트 추출 중',
  chunk: '청크 분할 중',
  embed: '임베딩 생성 중',
  index: '색인 저장 중',
};

const PHASE_LABELS: Record<AgentPhase, string> = {
  searching: '관련 문서를 찾는 중',
  generating: '답변을 생성하는 중',
  critiquing: '답변을 검토하고 평가하는 중',
  refining: '답변을 보완하고 다듬는 중',
};

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_REHYPE_PLUGINS = [rehypeRaw, rehypeSanitize];

// eslint-disable-next-line react-refresh/only-export-components
export const SYSTEM_STATUS_PATTERNS = [
  '관련 지식베이스 문서를 찾지 못함',
  '비평 파싱 실패',
  '비평 응답 분석 실패',
  '답변 검증 예산 소진으로 상세 비평 생략',
];

// eslint-disable-next-line react-refresh/only-export-components
export const getSanitizedMissing = (missing?: string[]): string[] => {
  if (!missing || !Array.isArray(missing)) return [];
  return missing.filter((item) => {
    if (typeof item !== 'string') return false;
    const trimmed = item.trim();
    if (!trimmed) return false;
    return !SYSTEM_STATUS_PATTERNS.some((pattern) => trimmed.includes(pattern));
  });
};

// eslint-disable-next-line react-refresh/only-export-components
export const getScoreLevelClass = (score?: number): string => {
  if (typeof score !== 'number' || Number.isNaN(score)) {
    return '';
  }
  if (score >= 0.8) return 'score-high';
  if (score >= 0.6) return 'score-medium';
  return 'score-low';
};

const getErrorMessage = (error: unknown, fallback = '답변 수신 도중 에러가 발생했습니다.'): string => {
  if (!error) return fallback;

  if (axios.isAxiosError(error)) {
    const data = error.response?.data;
    if (data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      if (typeof obj.message === 'string' && obj.message.trim()) {
        return obj.message.trim();
      }
      if (typeof obj.error === 'string' && obj.error.trim()) {
        return obj.error.trim();
      }
    }
    if (error.message && error.message.trim()) {
      return error.message.trim();
    }
  }

  if (typeof error === 'object' && error !== null) {
    const maybeAxios = error as { response?: { data?: unknown }; message?: unknown };
    const data = maybeAxios.response?.data;
    if (data && typeof data === 'object') {
      const obj = data as Record<string, unknown>;
      if (typeof obj.message === 'string' && obj.message.trim()) {
        return obj.message.trim();
      }
      if (typeof obj.error === 'string' && obj.error.trim()) {
        return obj.error.trim();
      }
    }
    if (typeof maybeAxios.message === 'string' && maybeAxios.message.trim()) {
      return maybeAxios.message.trim();
    }
  }

  if (error instanceof Error) {
    if (error.message && error.message.trim()) {
      return error.message.trim();
    }
    return fallback;
  }

  if (typeof error === 'string') {
    const trimmed = error.trim();
    return trimmed || fallback;
  }

  return fallback;
};

export const AiService = () => {
  const authCtx = useContext(AuthContext);
  const userId = authCtx?.user?.uuid ?? null;

  const [documents, setDocuments] = useState<DocumentInfo[]>([]);
  const [documentSearchQuery, setDocumentSearchQuery] = useState('');
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadProgressText, setUploadProgressText] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [chatLog, setChatLog] = useState<ChatMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [streamingAnswer, setStreamingAnswer] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [currentSources, setCurrentSources] = useState<SourceRef[]>([]);
  const [currentProgress, setCurrentProgress] = useState<AgentProgress | null>(null);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [currentSessionTitle, setCurrentSessionTitle] = useState<string>('');
  const [isCurrentSessionBookmarked, setIsCurrentSessionBookmarked] = useState<boolean>(false);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState<string>('');
  const [sessions, setSessions] = useState<SessionOut[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState('');
  const [sidebarTab, setSidebarTab] = useState<'sessions' | 'bookmarks'>('sessions');
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [bookmarksByTurn, setBookmarksByTurn] = useState<Record<number, BookmarkItem>>({});
  const [loadingBookmarks, setLoadingBookmarks] = useState(false);
  const [bookmarkSuccessMsg, setBookmarkSuccessMsg] = useState<string | null>(null);
  const bookmarkMsgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [bookmarkModalTarget, setBookmarkModalTarget] = useState<{ turnIndex: number; text: string } | null>(null);
  const [bookmarkNote, setBookmarkNote] = useState('');
  const [isSavingBookmark, setIsSavingBookmark] = useState(false);

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [viewingFileKeys, setViewingFileKeys] = useState<Record<string, boolean>>({});
  const [fileViewErrors, setFileViewErrors] = useState<Record<string, string>>({});
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [feedbackByTurn, setFeedbackByTurn] = useState<Record<number, AnswerFeedbackOut>>({});
  const [activeFeedbackTurns, setActiveFeedbackTurns] = useState<Record<number, boolean>>({});
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isPromptSettingsOpen, setIsPromptSettingsOpen] = useState(false);

  const [deletingDoc, setDeletingDoc] = useState<{ id: string; fileName: string } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null);
  const [retryingDocId, setRetryingDocId] = useState<string | null>(null);

  const [deletingSession, setDeletingSession] = useState<{ sessionId: string; title: string } | null>(null);
  const [isDeletingSession, setIsDeletingSession] = useState(false);

  const [highlightedTurnIndex, setHighlightedTurnIndex] = useState<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTurnIndexRef = useRef<number | null>(null);
  const [deletingBookmark, setDeletingBookmark] = useState<{ id: string; title?: string; content?: string } | null>(null);
  const [isDeletingBookmark, setIsDeletingBookmark] = useState(false);

  const [viewingChunksDoc, setViewingChunksDoc] = useState<
    DocumentInfo | { id: string; fileName: string; chunkCount?: number } | null
  >(null);
  const [chunks, setChunks] = useState<DocumentChunk[]>([]);
  const [isLoadingChunks, setIsLoadingChunks] = useState<boolean>(false);
  const [chunksError, setChunksError] = useState<string | null>(null);
  const targetScrollChunkIndexRef = useRef<number | null>(null);
  const [highlightedChunkIndex, setHighlightedChunkIndex] = useState<number | null>(null);
  const [modalCitedChunks, setModalCitedChunks] = useState<Record<number, number>>({});
  const chunkHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showBookmarkToast = (msg: string) => {
    setBookmarkSuccessMsg(msg);
    if (bookmarkMsgTimerRef.current) clearTimeout(bookmarkMsgTimerRef.current);
    bookmarkMsgTimerRef.current = setTimeout(() => setBookmarkSuccessMsg(null), 3000);
  };

  const handleCopyAnswer = async (text: string, index: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIndex(index);
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => setCopiedIndex(null), 2000);
    } catch {
      setErrorMsg('답변 복사에 실패했습니다.');
    }
  };

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatInputRef = useRef<HTMLInputElement>(null);
  const activeSubscriptionsRef = useRef<Set<() => void>>(new Set());
  const activeStreamCancelRef = useRef<(() => Promise<void>) | null>(null);
  const currentStreamingIdRef = useRef<number>(0);
  const streamingAnswerRef = useRef<string>('');
  const lastFailedQuestionRef = useRef<string>('');
  const lastCancelledQuestionRef = useRef<string>('');

  const fetchSessions = async (searchQuery?: string) => {
    if (!userId) return;
    setLoadingSessions(true);
    try {
      const q = searchQuery !== undefined ? searchQuery : sessionSearchQuery;
      const data = await getSessions(userId, 1, 50, q || undefined);
      setSessions(data || []);
    } catch {
      // 세션 목록 불러오기 실패는 주 기능에 치명적이지 않으므로 콘솔 로그만 남김
    } finally {
      setLoadingSessions(false);
    }
  };

  const fetchBookmarks = async (searchQuery?: string) => {
    if (!userId) return;
    setLoadingBookmarks(true);
    try {
      const q = searchQuery !== undefined ? searchQuery : sessionSearchQuery;
      const data = await getBookmarks(1, 50, q || undefined);
      setBookmarks(data || []);
    } catch {
      // 북마크 목록 불러오기 실패 시 무시
    } finally {
      setLoadingBookmarks(false);
    }
  };

  const openChat = () => {
    setIsChatOpen(true);
    fetchSessions();
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (sidebarTab === 'sessions') {
      fetchSessions(sessionSearchQuery);
    } else {
      fetchBookmarks(sessionSearchQuery);
    }
  };

  const handleToggleSessionBookmark = async (sId: string, currentBookmarked: boolean, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    try {
      const nextStatus = !currentBookmarked;
      await toggleSessionBookmark(sId, nextStatus);
      setSessions((prev) =>
        prev.map((s) => (s.sessionId === sId ? { ...s, isBookmarked: nextStatus } : s)),
      );
      if (sessionId === sId) {
        setIsCurrentSessionBookmarked(nextStatus);
      }
      if (sidebarTab === 'bookmarks') {
        fetchBookmarks();
      }
      showBookmarkToast(nextStatus ? '세션이 보관되었습니다.' : '세션 보관이 해제되었습니다.');
    } catch {
      setErrorMsg('세션 보관 상태 변경에 실패했습니다.');
    }
  };

  const handleStartRenameSession = (session: { sessionId: string; title: string }, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setEditingSessionId(session.sessionId);
    setEditingTitle(session.title);
  };

  const handleCancelRenameSession = (e?: React.MouseEvent | React.KeyboardEvent) => {
    if (e) e.stopPropagation();
    setEditingSessionId(null);
    setEditingTitle('');
  };

  const handleSaveRenameSession = async (sId: string, e?: React.MouseEvent | React.FormEvent) => {
    if (e) {
      e.preventDefault();
      (e as React.SyntheticEvent).stopPropagation();
    }
    const trimmedTitle = editingTitle.trim();
    if (!trimmedTitle) {
      setEditingSessionId(null);
      setEditingTitle('');
      return;
    }
    try {
      const updated = await renameSession(sId, trimmedTitle);
      const newTitle = updated?.title ?? trimmedTitle;
      setSessions((prev) =>
        prev.map((s) => (s.sessionId === sId ? { ...s, title: newTitle } : s)),
      );
      if (sessionId === sId) {
        setCurrentSessionTitle(newTitle);
      }
      showBookmarkToast('세션 제목이 변경되었습니다.');
      setEditingSessionId(null);
      setEditingTitle('');
    } catch {
      setErrorMsg('세션 제목 변경에 실패했습니다.');
    }
  };

  const handleBookmarkAnswer = (turnIndex: number, text: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setBookmarkModalTarget({ turnIndex, text });
    setBookmarkNote('');
  };

  const handleToggleAnswerBookmark = async (turnIndex: number, text: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const existingBookmark = bookmarksByTurn[turnIndex];
    if (existingBookmark) {
      try {
        await deleteBookmark(existingBookmark.id);
        setBookmarksByTurn((prev) => {
          const next = { ...prev };
          delete next[turnIndex];
          return next;
        });
        showBookmarkToast('답변 보관이 해제되었습니다.');
        if (sidebarTab === 'bookmarks') {
          fetchBookmarks();
        }
      } catch {
        setErrorMsg('답변 보관 해제에 실패했습니다.');
      }
      return;
    }
    handleBookmarkAnswer(turnIndex, text, e);
  };

  const handleBookmarkNoteChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    if (val.length <= 200) {
      setBookmarkNote(val);
    } else {
      setBookmarkNote(val.slice(0, 200));
    }
  };

  const handleCloseBookmarkModal = useCallback(() => {
    if (isSavingBookmark) return;
    setBookmarkModalTarget(null);
    setBookmarkNote('');
  }, [isSavingBookmark]);

  const handleConfirmBookmarkAnswer = async () => {
    if (!sessionId || !bookmarkModalTarget) return;
    setIsSavingBookmark(true);
    try {
      const trimmed = bookmarkNote.trim();
      const newBookmark = await createBookmark({
        sessionId,
        turnIndex: bookmarkModalTarget.turnIndex,
        note: trimmed || undefined,
      });
      if (typeof newBookmark?.turnIndex === 'number') {
        setBookmarksByTurn((prev) => ({
          ...prev,
          [newBookmark.turnIndex!]: newBookmark,
        }));
      }
      setBookmarkModalTarget(null);
      setBookmarkNote('');
      showBookmarkToast('답변이 보관함에 저장되었습니다.');
      if (sidebarTab === 'bookmarks') {
        fetchBookmarks();
      }
    } catch {
      setErrorMsg('답변 보관에 실패했습니다.');
    } finally {
      setIsSavingBookmark(false);
    }
  };

  const handleDeleteBookmarkClick = (bookmark: BookmarkItem, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeletingBookmark({
      id: bookmark.id,
      title: bookmark.title,
      content: bookmark.content,
    });
  };

  const handleCancelDeleteBookmark = () => {
    if (isDeletingBookmark) return;
    setDeletingBookmark(null);
  };

  const handleConfirmDeleteBookmark = async () => {
    if (!deletingBookmark || isDeletingBookmark) return;
    const bid = deletingBookmark.id;
    setIsDeletingBookmark(true);
    try {
      await deleteBookmark(bid);
      setBookmarks((prev) => prev.filter((b) => b.id !== bid));
      setBookmarksByTurn((prev) => {
        let changed = false;
        const next: Record<number, BookmarkItem> = {};
        for (const [key, item] of Object.entries(prev)) {
          if (item.id === bid) {
            changed = true;
          } else {
            next[Number(key)] = item;
          }
        }
        return changed ? next : prev;
      });
      setDeletingBookmark(null);
      showBookmarkToast('보관 항목이 삭제되었습니다.');
    } catch {
      setErrorMsg('보관 항목 삭제에 실패했습니다.');
    } finally {
      setIsDeletingBookmark(false);
    }
  };

  const toggleGroup = (groupKey: string) => {
    setExpandedGroups((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }));
  };

  const groupSourcesByDocument = (sources: SourceRef[]) => {
    const groups = new Map<
      string,
      { documentId: string; fileName: string; maxScore?: number; chunks: SourceRef[] }
    >();
    for (const src of sources) {
      const existing = groups.get(src.documentId);
      if (existing) {
        existing.chunks.push(src);
        if (typeof src.score === 'number') {
          existing.maxScore = Math.max(existing.maxScore ?? -Infinity, src.score);
        }
      } else {
        groups.set(src.documentId, {
          documentId: src.documentId,
          fileName: src.fileName,
          maxScore: src.score,
          chunks: [src],
        });
      }
    }
    return [...groups.values()]
      .map((group) => {
        const uniqueChunksMap = new Map<number, SourceRef>();
        for (const chunk of group.chunks) {
          const prev = uniqueChunksMap.get(chunk.chunkIndex);
          if (!prev || (chunk.score ?? -Infinity) > (prev.score ?? -Infinity)) {
            uniqueChunksMap.set(chunk.chunkIndex, chunk);
          }
        }
        return {
          ...group,
          chunks: [...uniqueChunksMap.values()].sort((a, b) => a.chunkIndex - b.chunkIndex),
        };
      })
      .sort((a, b) => (b.maxScore ?? -Infinity) - (a.maxScore ?? -Infinity));
  };

  const handleViewSourceFile = async (documentId: string, fileName: string, groupKey: string) => {
    if (viewingFileKeys[groupKey]) return;
    setViewingFileKeys((prev) => ({ ...prev, [groupKey]: true }));
    setFileViewErrors((prev) => {
      if (!prev[groupKey]) return prev;
      const next = { ...prev };
      delete next[groupKey];
      return next;
    });
    try {
      const blob = await getDocumentFile(documentId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      setFileViewErrors((prev) => ({
        ...prev,
        [groupKey]: '원본 파일을 불러오는 데 실패했습니다.',
      }));
    } finally {
      setViewingFileKeys((prev) => ({ ...prev, [groupKey]: false }));
    }
  };

  const handleNewChat = () => {
    currentStreamingIdRef.current += 1;
    setEditingSessionId(null);
    setEditingTitle('');
    if (activeStreamCancelRef.current) {
      void activeStreamCancelRef.current();
      activeStreamCancelRef.current = null;
    }
    setIsStreaming(false);
    setSessionId(null);
    setCurrentSessionTitle('');
    setIsCurrentSessionBookmarked(false);
    setChatLog([]);
    setStreamingAnswer('');
    streamingAnswerRef.current = '';
    setCurrentSources([]);
    setExpandedGroups({});
    setViewingFileKeys({});
    setFileViewErrors({});
    setCurrentProgress(null);
    setCopiedIndex(null);
    setFeedbackByTurn({});
    setActiveFeedbackTurns({});
    setBookmarksByTurn({});
  };

  const loadFeedback = async (sid: string) => {
    try {
      const items = await getSessionFeedback(sid);
      setFeedbackByTurn(Object.fromEntries(items.map((f) => [f.turnIndex, f])));
    } catch {
      setFeedbackByTurn({});
    }
  };

  const loadSessionBookmarks = async (sid: string) => {
    try {
      const items = await getSessionBookmarks(sid);
      const map: Record<number, BookmarkItem> = {};
      items.forEach((item) => {
        if (typeof item.turnIndex === 'number') {
          map[item.turnIndex] = item;
        }
      });
      setBookmarksByTurn(map);
    } catch {
      setBookmarksByTurn({});
    }
  };

  const handleSubmitFeedback = async (
    turnIndex: number,
    input: { accuracy: number; helpfulness: number; comment?: string },
  ) => {
    if (!sessionId) return;
    const isUpdate = Boolean(feedbackByTurn[turnIndex]);
    const saved = await submitAnswerFeedback({ sessionId, turnIndex, ...input });
    setFeedbackByTurn((prev) => ({ ...prev, [turnIndex]: saved }));
    showBookmarkToast(isUpdate ? '답변 평가가 수정되었습니다.' : '답변 평가가 저장되었습니다.');
  };

  const handleDeleteFeedback = async (turnIndex: number) => {
    if (!sessionId) return;
    await deleteAnswerFeedback(sessionId, turnIndex);
    setFeedbackByTurn((prev) => {
      const next = { ...prev };
      delete next[turnIndex];
      return next;
    });
    showBookmarkToast('답변 평가가 삭제되었습니다.');
  };

  const handleOpenFeedbackFromWarning = (turnIndex: number) => {
    setActiveFeedbackTurns((prev) => ({
      ...prev,
      [turnIndex]: true,
    }));
  };

  const handleCloseFeedback = (turnIndex: number) => {
    setActiveFeedbackTurns((prev) => {
      if (!prev[turnIndex]) return prev;
      const next = { ...prev };
      delete next[turnIndex];
      return next;
    });
  };

  const handleLoadSession = async (
    sid: string,
    targetTurnIndex?: number | null,
    isFromBookmark?: boolean,
  ) => {
    currentStreamingIdRef.current += 1;
    setEditingSessionId(null);
    setEditingTitle('');
    if (activeStreamCancelRef.current) {
      void activeStreamCancelRef.current();
      activeStreamCancelRef.current = null;
    }
    setIsStreaming(false);
    try {
      const detail = await getSessionDetail(sid);
      if (!detail) return;
      setActiveFeedbackTurns({});
      setSessionId(detail.sessionId);
      setCurrentSessionTitle(detail.title || '');
      setIsCurrentSessionBookmarked(Boolean(detail.isBookmarked));
      const loaded: ChatMessage[] = detail.turns.map((t) => ({
        sender: t.role === 'user' ? 'user' : 'ai',
        text: t.content,
        confidence: t.confidence,
        missing: t.missing,
        iterations: t.iterations,
        sources: t.sources,
        isCancelled: t.isCancelled ?? false,
        isError: t.isError ?? false,
        refinedQueries: t.refinedQueries,
        isBudgetExhausted: t.isBudgetExhausted,
        rewrittenQuery: t.rewrittenQuery,
      }));
      setChatLog(loaded);
      await loadFeedback(detail.sessionId);
      await loadSessionBookmarks(detail.sessionId);
      setStreamingAnswer('');
      streamingAnswerRef.current = '';
      setCurrentSources([]);
      setExpandedGroups({});
      setViewingFileKeys({});
      setFileViewErrors({});
      setCurrentProgress(null);
      setCopiedIndex(null);

      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }

      if (typeof targetTurnIndex === 'number') {
        setHighlightedTurnIndex(targetTurnIndex);
        pendingScrollTurnIndexRef.current = targetTurnIndex;
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedTurnIndex(null);
        }, 2000);

        const el = document.querySelector(`[data-turn-index="${targetTurnIndex}"]`);
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } else {
        setHighlightedTurnIndex(null);
        pendingScrollTurnIndexRef.current = null;
      }
    } catch (err) {
      const is404 =
        (axios.isAxiosError(err) && err.response?.status === 404) ||
        (err as { response?: { status?: number } })?.response?.status === 404 ||
        (err as { status?: number })?.status === 404;

      const isBookmarkContext =
        Boolean(isFromBookmark) ||
        sidebarTab === 'bookmarks' ||
        targetTurnIndex !== undefined;

      if (is404 && isBookmarkContext) {
        setErrorMsg('존재하지 않거나 삭제된 대화의 보관 항목입니다.');
        setBookmarks((prev) => prev.filter((b) => b.sessionId !== sid));
      } else {
        setErrorMsg('세션을 불러오는 데 실패했습니다.');
      }
    }
  };

  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as unknown as { __testHandleLoadSession?: typeof handleLoadSession }).__testHandleLoadSession = handleLoadSession;
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as unknown as { __testHandleLoadSession?: unknown }).__testHandleLoadSession;
      }
    };
  });

  const handleDeleteSessionClick = (session: SessionOut, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeletingSession({ sessionId: session.sessionId, title: session.title });
  };

  const handleCancelDeleteSession = () => {
    if (isDeletingSession) return;
    setDeletingSession(null);
  };

  const handleConfirmDeleteSession = async () => {
    if (!deletingSession || isDeletingSession) return;
    const sid = deletingSession.sessionId;
    setIsDeletingSession(true);
    try {
      await deleteSessionById(sid);
      setSessions((prev) => prev.filter((s) => s.sessionId !== sid));
      setBookmarks((prev) => prev.filter((b) => b.sessionId !== sid));
      if (sessionId === sid) handleNewChat();
      setDeletingSession(null);
    } catch {
      setErrorMsg('세션 삭제에 실패했습니다.');
      setDeletingSession(null);
    } finally {
      setIsDeletingSession(false);
    }
  };

  const loadDocuments = () =>
    getDocuments()
      .then((docs) => {
        setDocuments(docs || []);
        setErrorMsg('');
      })
      .catch(() => setErrorMsg('문서 목록을 불러오는 데 실패했습니다.'))
      .finally(() => setLoadingDocs(false));

  const fetchDocuments = async () => {
    setLoadingDocs(true);
    await loadDocuments();
  };

  useEffect(() => {
    loadDocuments();
  }, []);

  useEffect(() => {
    const subscriptions = activeSubscriptionsRef.current;
    return () => {
      subscriptions.forEach((cleanup) => cleanup());
      subscriptions.clear();
      if (activeStreamCancelRef.current) {
        activeStreamCancelRef.current();
        activeStreamCancelRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatLog, streamingAnswer, currentProgress]);

  useEffect(() => {
    if (!isChatOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsChatOpen(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    setTimeout(() => chatInputRef.current?.focus(), 50);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isChatOpen]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const MAX_SIZE = 50 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      setErrorMsg('파일 크기는 최대 50MB까지 허용됩니다.');
      e.target.value = '';
      return;
    }

    const allowedExtensions = ['txt', 'pdf', 'md'];
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (!ext || !allowedExtensions.includes(ext)) {
      setErrorMsg('지원하지 않는 파일 형식입니다. (TXT, PDF, MD 파일만 지원)');
      e.target.value = '';
      return;
    }

    setUploading(true);
    setUploadProgressText('');
    setErrorMsg('');
    try {
      const res = await uploadDocument(file);
      const jobId = res?.jobId;
      if (!jobId) {
        setUploading(false);
        await fetchDocuments();
        return;
      }

      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let cleanupFn: (() => void) | null = null;

      const finishSubscription = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (cleanupFn) {
          activeSubscriptionsRef.current.delete(cleanupFn);
          cleanupFn();
          cleanupFn = null;
        }
        setUploadProgressText('');
        setUploading(false);
      };

      timeoutTimer = setTimeout(() => {
        finishSubscription();
        fetchDocuments();
      }, 15000);

      cleanupFn = subscribeIngestJob(jobId, {
        onProgress: (data) => {
          if (data.step || data.progress !== undefined) {
            const stepLabel = (data.step && STEP_LABELS[data.step]) || data.step || '처리 중';
            const percentText = data.progress ? ` (${data.progress}%)` : '';
            setUploadProgressText(`${stepLabel}${percentText}`);
          }
        },
        onDone: () => {
          finishSubscription();
          fetchDocuments();
        },
        onError: (err) => {
          finishSubscription();
          setErrorMsg(err || '인제스트 처리에 실패했습니다.');
        },
      });

      if (cleanupFn) activeSubscriptionsRef.current.add(cleanupFn);
    } catch (error) {
      const err = error as { response?: { data?: { message?: unknown } } };
      const serverMessage = err.response?.data?.message;
      setErrorMsg(typeof serverMessage === 'string' ? serverMessage : '파일 업로드에 실패했습니다.');
      setUploading(false);
    } finally {
      e.target.value = '';
    }
  };

  const handleRetryDocument = async (doc: DocumentInfo) => {
    if (retryingDocId) return;
    setRetryingDocId(doc.id);
    setErrorMsg('');
    try {
      await retryDocument(doc.id);
      await fetchDocuments();
    } catch (error) {
      const err = error as { response?: { data?: { message?: unknown } } };
      const serverMessage = err.response?.data?.message;
      setErrorMsg(typeof serverMessage === 'string' ? serverMessage : '문서 재처리에 실패했습니다.');
    } finally {
      setRetryingDocId(null);
    }
  };

  useEffect(() => {
    if (!deletingDoc) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeleting) {
        setDeletingDoc(null);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [deletingDoc, isDeleting]);

  const handleDownloadDocument = async (doc: DocumentInfo) => {
    if (downloadingDocId) return;
    setDownloadingDocId(doc.id);
    try {
      const blob = await getDocumentFile(doc.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = doc.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      setErrorMsg('문서 다운로드에 실패했습니다.');
    } finally {
      setDownloadingDocId(null);
    }
  };

  useEffect(() => {
    if (!deletingSession) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeletingSession) {
        setDeletingSession(null);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [deletingSession, isDeletingSession]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (chunkHighlightTimerRef.current) clearTimeout(chunkHighlightTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (pendingScrollTurnIndexRef.current !== null) {
      const targetIdx = pendingScrollTurnIndexRef.current;
      pendingScrollTurnIndexRef.current = null;
      const el = document.querySelector(`[data-turn-index="${targetIdx}"]`);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [chatLog]);

  useEffect(() => {
    if (targetScrollChunkIndexRef.current !== null) {
      const targetIdx = targetScrollChunkIndexRef.current;
      const el = document.querySelector(`[data-chunk-index="${targetIdx}"]`);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [chunks]);

  useEffect(() => {
    if (!deletingBookmark) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeletingBookmark) {
        setDeletingBookmark(null);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [deletingBookmark, isDeletingBookmark]);

  const handleOpenChunks = useCallback(
    async (
      doc: DocumentInfo | { id: string; fileName: string; chunkCount?: number },
      targetChunkIndex?: number | null,
      citedChunks?: SourceRef[],
    ) => {
      if (chunkHighlightTimerRef.current) {
        clearTimeout(chunkHighlightTimerRef.current);
        chunkHighlightTimerRef.current = null;
      }
      const validTargetIndex = typeof targetChunkIndex === 'number' ? targetChunkIndex : null;
      targetScrollChunkIndexRef.current = validTargetIndex;
      setHighlightedChunkIndex(validTargetIndex);

      if (citedChunks && citedChunks.length > 0) {
        const map: Record<number, number> = {};
        citedChunks.forEach((c) => {
          if (typeof c.score === 'number') {
            map[c.chunkIndex] = c.score;
          } else {
            map[c.chunkIndex] = -1;
          }
        });
        setModalCitedChunks(map);
      } else {
        setModalCitedChunks({});
      }

      setViewingChunksDoc(doc);
      setIsLoadingChunks(true);
      setChunksError(null);
      setChunks([]);
      try {
        const data = await getDocumentChunks(doc.id);
        setChunks(data);
        if (validTargetIndex !== null) {
          chunkHighlightTimerRef.current = setTimeout(() => {
            setHighlightedChunkIndex(null);
          }, 2000);
          setTimeout(() => {
            const el = document.querySelector(`[data-chunk-index="${validTargetIndex}"]`);
            if (el && typeof el.scrollIntoView === 'function') {
              el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }, 0);
        }
      } catch {
        setChunksError('청크 목록을 불러오지 못했습니다.');
      } finally {
        setIsLoadingChunks(false);
      }
    },
    [],
  );

  const handleCloseChunksModal = () => {
    if (chunkHighlightTimerRef.current) {
      clearTimeout(chunkHighlightTimerRef.current);
      chunkHighlightTimerRef.current = null;
    }
    setHighlightedChunkIndex(null);
    targetScrollChunkIndexRef.current = null;
    setViewingChunksDoc(null);
    setChunks([]);
    setChunksError(null);
    setIsLoadingChunks(false);
    setModalCitedChunks({});
  };

  useEffect(() => {
    if (!viewingChunksDoc) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleCloseChunksModal();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [viewingChunksDoc]);

  useEffect(() => {
    if (!bookmarkModalTarget) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSavingBookmark) {
        handleCloseBookmarkModal();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [bookmarkModalTarget, isSavingBookmark, handleCloseBookmarkModal]);

  const handleDeleteClick = (doc: DocumentInfo) => {
    setDeletingDoc({ id: doc.id, fileName: doc.fileName });
  };

  const handleCancelDelete = () => {
    if (isDeleting) return;
    setDeletingDoc(null);
  };

  const confirmDeleteDocument = async () => {
    if (!deletingDoc || isDeleting) return;
    setIsDeleting(true);
    try {
      await deleteDocument(deletingDoc.id);
      setDeletingDoc(null);
      await fetchDocuments();
    } catch (error) {
      const err = error as { response?: { data?: { message?: unknown } } };
      const serverMessage = err.response?.data?.message;
      setErrorMsg(typeof serverMessage === 'string' ? serverMessage : '문서 삭제에 실패했습니다.');
      setDeletingDoc(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleOpenPromptSettings = () => {
    setIsPromptSettingsOpen(true);
  };

  const handleCancelStreaming = async () => {
    currentStreamingIdRef.current += 1;
    const canceledText = streamingAnswerRef.current || streamingAnswer;
    if (activeStreamCancelRef.current) {
      await activeStreamCancelRef.current();
      activeStreamCancelRef.current = null;
    }
    const messageText = canceledText || '답변 생성이 중단되었습니다.';
    setChatLog((prev) => [
      ...prev,
      {
        sender: 'ai',
        text: messageText,
        isCancelled: true,
      },
    ]);
    setStreamingAnswer('');
    streamingAnswerRef.current = '';
    setCurrentSources([]);
    setCurrentProgress(null);
    setIsStreaming(false);
  };

  const startQuestionStreaming = (currentQuestion: string, prevChatLog: ChatMessage[]) => {
    currentStreamingIdRef.current += 1;
    const streamId = currentStreamingIdRef.current;
    setErrorMsg('');
    lastCancelledQuestionRef.current = currentQuestion;
    setIsStreaming(true);
    setStreamingAnswer('');
    streamingAnswerRef.current = '';
    setCurrentSources([]);
    setExpandedGroups({});
    setCurrentProgress(null);
    setViewingFileKeys((prev) => {
      const next = { ...prev };
      Object.keys(next).forEach((key) => {
        if (key.startsWith('streaming-')) {
          delete next[key];
        }
      });
      return next;
    });
    setFileViewErrors((prev) => {
      const next = { ...prev };
      Object.keys(next).forEach((key) => {
        if (key.startsWith('streaming-')) {
          delete next[key];
        }
      });
      return next;
    });

    let accumulated = '';
    let lastProgress: AgentProgress | null = null;
    let receivedSources: SourceRef[] = [];

    const handle = askQuestionStream(
      currentQuestion,
      (token) => {
        if (currentStreamingIdRef.current !== streamId) return;
        accumulated += token;
        streamingAnswerRef.current = accumulated;
        setStreamingAnswer(accumulated);
      },
      (finalMeta) => {
        if (currentStreamingIdRef.current !== streamId) return;
        activeStreamCancelRef.current = null;
        const confidence = finalMeta?.confidence !== undefined ? finalMeta.confidence : lastProgress?.confidence;
        const missing = finalMeta?.missing !== undefined ? finalMeta.missing : lastProgress?.missing;
        const iterations = finalMeta?.iterations !== undefined ? finalMeta.iterations : lastProgress?.iteration;
        setChatLog((prev) => [
          ...prev,
          {
            sender: 'ai',
            text: accumulated,
            confidence,
            missing,
            iterations,
            sources: receivedSources,
            refinedQueries: finalMeta?.refinedQueries,
            isBudgetExhausted: finalMeta?.isBudgetExhausted,
            rewrittenQuery: finalMeta?.rewrittenQuery,
          },
        ]);
        setStreamingAnswer('');
        streamingAnswerRef.current = '';
        setCurrentSources([]);
        setCurrentProgress(null);
        setIsStreaming(false);
        if (userId) fetchSessions();
      },
      (error?: unknown) => {
        if (currentStreamingIdRef.current !== streamId) return;
        activeStreamCancelRef.current = null;
        const errorDetails = getErrorMessage(error);
        setErrorMsg(errorDetails);
        lastFailedQuestionRef.current = currentQuestion;
        setChatLog((prev) => [
          ...prev,
          {
            sender: 'ai',
            text: accumulated || '답변을 생성하지 못했습니다.',
            isError: true,
            errorMessage: errorDetails,
          },
        ]);
        setStreamingAnswer('');
        streamingAnswerRef.current = '';
        setCurrentSources([]);
        setCurrentProgress(null);
        setIsStreaming(false);
      },
      userId,
      prevChatLog,
      (sources) => {
        if (currentStreamingIdRef.current !== streamId) return;
        receivedSources = sources;
        setCurrentSources(sources);
      },
      sessionId,
      (newId) => {
        if (currentStreamingIdRef.current !== streamId) return;
        setSessionId(newId);
        setIsCurrentSessionBookmarked(false);
      },
      (progress) => {
        if (currentStreamingIdRef.current !== streamId) return;
        lastProgress = progress;
        setCurrentProgress(progress);
      },
    );

    activeStreamCancelRef.current = handle?.cancel ?? null;
  };

  const handleSendQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!question.trim() || isStreaming) return;

    setErrorMsg('');
    const currentQuestion = question.trim();
    const prevChatLog = sessionId ? [] : chatLog;
    setQuestion('');
    setChatLog((prev) => [...prev, { sender: 'user', text: currentQuestion }]);
    startQuestionStreaming(currentQuestion, prevChatLog);
  };

  const handleRetryQuestion = (questionText: string, errorMsgIndex?: number) => {
    if (isStreaming || !questionText.trim()) return;

    setErrorMsg('');
    if (errorMsgIndex !== undefined) {
      const filteredLog = chatLog.filter((_, idx) => idx !== errorMsgIndex);
      const userMsgIndex =
        errorMsgIndex > 0 && chatLog[errorMsgIndex - 1]?.sender === 'user'
          ? errorMsgIndex - 1
          : -1;
      const nextLog =
        userMsgIndex >= 0
          ? filteredLog
          : [...filteredLog, { sender: 'user' as const, text: questionText }];
      const prevChatLogForApi: ChatMessage[] =
        userMsgIndex >= 0
          ? (sessionId ? [] : chatLog.slice(0, userMsgIndex))
          : (sessionId ? [] : filteredLog);

      setChatLog(nextLog);
      startQuestionStreaming(questionText, prevChatLogForApi);
      return;
    }

    const prevChatLog = sessionId ? [] : chatLog;
    setChatLog((prev) => [...prev, { sender: 'user', text: questionText.trim() }]);
    startQuestionStreaming(questionText.trim(), prevChatLog);
  };

  const handleRestoreQuestion = (questionText: string) => {
    setQuestion(questionText);
    chatInputRef.current?.focus();
  };

  const handleRefineQuestion = (questionText: string) => {
    setQuestion(questionText);
    chatInputRef.current?.focus();
    chatInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const handleRefineFeedbackQuestion = (msgIndex: number, turnIndex?: number) => {
    const previousUserMsg = chatLog
      .slice(0, msgIndex)
      .reverse()
      .find((m) => m.sender === 'user');
    const questionText = previousUserMsg?.text || '';
    if (!questionText) return;

    const actualTurnIndex =
      turnIndex !== undefined ? turnIndex : getSessionTurnIndex(chatLog, msgIndex);
    const feedback = feedbackByTurn[actualTurnIndex];
    const rawComment = (feedback?.comment || '').trim();

    let extractedReason = '';
    if (rawComment) {
      const reasons = parseReasonsFromComment(rawComment);
      const customComment = stripReasonTags(rawComment);
      const tagText = reasons.map((r) => `[${r}]`).join(' ');
      if (tagText && customComment) {
        extractedReason = `${tagText} ${customComment}`;
      } else if (tagText) {
        extractedReason = tagText;
      } else if (customComment) {
        extractedReason = customComment;
      }
    }

    if (extractedReason) {
      setQuestion(`${questionText} (보완 요청: ${extractedReason})`);
    } else {
      setQuestion(questionText);
    }
    chatInputRef.current?.focus();
    chatInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    showBookmarkToast('불만족 피드백이 질문 입력창에 반영되었습니다.');
  };

  const handleAskMissingItem = (itemText: string) => {
    if (!itemText || !itemText.trim()) {
      return;
    }
    const trimmed = itemText.trim();
    if (SYSTEM_STATUS_PATTERNS.some((pattern) => trimmed.includes(pattern))) {
      return;
    }
    setQuestion(`"${trimmed}"에 대해 자세히 설명해 줘`);
    chatInputRef.current?.focus();
  };

  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as unknown as { __testHandleAskMissingItem?: typeof handleAskMissingItem }).__testHandleAskMissingItem = handleAskMissingItem;
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as unknown as { __testHandleAskMissingItem?: unknown }).__testHandleAskMissingItem;
      }
    };
  });

  const lastAiMsg = chatLog.filter((m) => m.sender === 'ai').at(-1);

  const completedDocsCount = documents.filter((d) => d.status === 'processed' || d.status === 'completed').length;
  const processingDocsCount = documents.filter((d) => d.status === 'processing' || d.status === 'pending' || d.status === 'queued').length;
  const failedDocsCount = documents.filter((d) => d.status === 'failed' || d.status === 'error').length;
  const activeSessionsCount = sessions.length;

  return (
    <div className="ai-service-container" data-testid="ai-work-hub">
      <div className="ai-hub-header">
        <h3 className="section-title">AI 작업 허브</h3>
        <p className="ai-hub-subtitle">
          지식베이스 문서 관리, 실시간 AI Q&A 대화 및 프롬프트 설정을 한눈에 확인하고 제어합니다.
        </p>
      </div>

      {/* 최근 작업 및 상태 요약 대시보드 (SPEC-028) */}
      <div className="ai-hub-dashboard glass-panel" data-testid="ai-hub-dashboard">
        <div className="ai-hub-dashboard-header">
          <h4 className="ai-hub-dashboard-title">작업 상태 요약</h4>
          <div className="ai-hub-actions">
            <button
              type="button"
              onClick={openChat}
              className="hub-nav-btn hub-nav-btn--primary"
            >
              새 질문 시작
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="hub-nav-btn"
              disabled={uploading}
            >
              새 문서 업로드
            </button>
            <button
              type="button"
              onClick={handleOpenPromptSettings}
              className="hub-nav-btn"
            >
              프롬프트 설정 ⚙
            </button>
          </div>
        </div>

        <div className="ai-hub-metrics-grid">
          <div className="hub-metric-card" data-testid="metric-docs">
            <span className="hub-metric-label">완료된 문서</span>
            <span className="hub-metric-value">{completedDocsCount}</span>
            <span className="hub-metric-desc">색인 완료 문서</span>
          </div>
          <div className="hub-metric-card" data-testid="metric-processing">
            <span className="hub-metric-label">진행 중인 작업</span>
            <span className={`hub-metric-value ${processingDocsCount > 0 ? 'text-highlight' : ''}`}>
              {processingDocsCount + (isStreaming ? 1 : 0)}
            </span>
            <span className="hub-metric-desc">
              {isStreaming ? '답변 스트리밍 중' : processingDocsCount > 0 ? '인제스트 처리 중' : '대기 중인 작업 없음'}
            </span>
          </div>
          <div className="hub-metric-card" data-testid="metric-failed">
            <span className="hub-metric-label">실패 / 오류</span>
            <span className={`hub-metric-value ${failedDocsCount > 0 ? 'text-error' : ''}`}>
              {failedDocsCount}
            </span>
            <span className="hub-metric-desc">재시도 필요</span>
          </div>
          <div className="hub-metric-card" data-testid="metric-sessions">
            <span className="hub-metric-label">대화 세션</span>
            <span className="hub-metric-value">{activeSessionsCount}</span>
            <span className="hub-metric-desc">저장된 Q&A 이력</span>
          </div>
        </div>
      </div>

      {errorMsg && <div className="error-banner">{errorMsg}</div>}

      <div className="ai-layout">
        <div className="kb-section glass-panel">
          <div className="kb-header">
            <h4>문서 관리</h4>
            <div className="file-upload-wrapper">
              <label htmlFor="file-upload" className={`upload-btn${uploading ? ' uploading' : ''}`}>
                {uploading ? (uploadProgressText || '업로드 중...') : '문서 업로드'}
              </label>
              <input
                id="file-upload"
                ref={fileInputRef}
                aria-label="file-upload-input"
                type="file"
                accept=".txt,.pdf,.md,application/pdf"
                onChange={handleFileUpload}
                disabled={uploading}
                style={{ display: 'none' }}
              />
              <span className="upload-hint">TXT · PDF · MD (최대 50MB)</span>
            </div>
          </div>

          <div className="doc-search-wrapper">
            <input
              type="text"
              value={documentSearchQuery}
              onChange={(e) => setDocumentSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setDocumentSearchQuery('');
                }
              }}
              placeholder="문서 검색..."
              className="doc-search-input"
            />
            {documentSearchQuery && (
              <button
                type="button"
                className="doc-search-clear"
                onClick={() => setDocumentSearchQuery('')}
                aria-label="문서 검색어 초기화"
              >
                ✕
              </button>
            )}
          </div>

          <div className="document-list-container">
            {loadingDocs ? (
              <div className="loading-spinner">문서 로딩 중...</div>
            ) : documents.length === 0 ? (
              <div className="empty-message">업로드된 문서가 없습니다.</div>
            ) : (() => {
              const filteredDocs = documentSearchQuery.trim()
                ? documents.filter((doc) =>
                    doc.fileName.toLowerCase().includes(documentSearchQuery.trim().toLowerCase())
                  )
                : documents;

              if (filteredDocs.length === 0) {
                return <div className="empty-message">검색된 문서가 없습니다.</div>;
              }

              return (
                <table className="doc-table">
                  <thead>
                    <tr>
                      <th>파일명</th>
                      <th>상태</th>
                      <th>청크 수</th>
                      <th>업로드 일시</th>
                      <th>작업</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDocs.map((doc) => {
                      const isCompleted = doc.status === 'processed' || doc.status === 'completed';
                      const isProcessing = doc.status === 'processing' || doc.status === 'pending' || doc.status === 'queued';
                      const isFailed = doc.status === 'failed' || doc.status === 'error';
                      const stepLabel = doc.step ? (STEP_LABELS[doc.step] || doc.step) : null;
                      const progressText = doc.progress !== undefined ? `${doc.progress}%` : null;

                      let statusContent = doc.status;
                      if (isProcessing && (stepLabel || progressText)) {
                        statusContent = [stepLabel, progressText].filter(Boolean).join(' ');
                      }

                      const formattedCreatedAt = doc.createdAt ? formatDateTime(doc.createdAt) || '-' : '-';

                      return (
                        <tr key={doc.id}>
                          <td className="doc-name">{doc.fileName}</td>
                          <td>
                            <span
                              className={`status-badge ${doc.status}`}
                              title={isFailed ? (doc.errorMessage || '문서 인제스트 처리에 실패했습니다.') : undefined}
                            >
                              {statusContent}
                            </span>
                            {isFailed && retryingDocId !== doc.id && (
                              <span
                                className="doc-error-hint"
                                title={doc.errorMessage || '문서 인제스트 처리에 실패했습니다.'}
                              >
                                {doc.errorMessage || '문서 인제스트 처리에 실패했습니다.'}
                              </span>
                            )}
                          </td>
                          <td>
                            {isCompleted ? (
                              <button
                                type="button"
                                // eslint-disable-next-line react-hooks/refs
                                onClick={() => handleOpenChunks(doc)}
                                className="btn-chunk-count"
                                title="청크 목록 보기"
                              >
                                {doc.chunkCount}
                              </button>
                            ) : (
                              doc.chunkCount
                            )}
                          </td>
                          <td className="doc-created-at">{formattedCreatedAt}</td>
                          <td>
                            <div className="doc-actions">
                              {isFailed && (
                                <button
                                  type="button"
                                  onClick={() => handleRetryDocument(doc)}
                                  className="btn-retry"
                                  disabled={retryingDocId === doc.id}
                                  title={retryingDocId === doc.id ? '재시도 중...' : '재시도'}
                                >
                                  {retryingDocId === doc.id ? '재시도 중...' : '재시도'}
                                </button>
                              )}
                              {isCompleted && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenChunks(doc)}
                                    className="btn-view-chunks"
                                    title="청크 보기"
                                  >
                                    청크 보기
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDownloadDocument(doc)}
                                    className="btn-download"
                                    disabled={downloadingDocId === doc.id}
                                    title="문서 다운로드"
                                  >
                                    {downloadingDocId === doc.id ? '다운로드 중...' : '다운로드'}
                                  </button>
                                </>
                              )}
                              <button onClick={() => handleDeleteClick(doc)} className="btn-delete">삭제</button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              );
            })()}
          </div>
        </div>

        <div className="qa-section glass-panel">
          <div className="qa-section-header">
            <h4>문서 기반 AI Q&A</h4>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                onClick={handleOpenPromptSettings}
                className="btn-open-chat"
                style={{ background: 'rgba(255,255,255,0.08)', boxShadow: 'none' }}
                title="AI 답변 시스템 프롬프트를 내 취향에 맞게 바꿀 수 있습니다"
              >
                AI 설정 ⚙
              </button>
              <button onClick={openChat} className="btn-open-chat">
                채팅 열기 ↗
              </button>
            </div>
          </div>

          <div className="qa-preview">
            {chatLog.length === 0 ? (
              <div className="qa-preview-empty">
                <div className="qa-preview-icon" aria-hidden="true">🤖</div>
                <p>등록된 문서를 기반으로 AI와 대화할 수 있습니다</p>
                <button onClick={openChat} className="btn-start-chat">
                  채팅 시작하기
                </button>
              </div>
            ) : (
              <div className="qa-preview-history">
                <div className="qa-preview-count">대화 {chatLog.length}개</div>
                {lastAiMsg && (
                  <div className="qa-preview-last-msg">
                    <span className="qa-preview-label">마지막 AI 답변</span>
                    <span className="qa-preview-text">
                      {lastAiMsg.text.length > 100 ? lastAiMsg.text.slice(0, 100) + '…' : lastAiMsg.text}
                    </span>
                  </div>
                )}
                <button onClick={openChat} className="btn-continue-chat">
                  대화 계속하기 →
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {isChatOpen && (
        <div
          className="chat-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsChatOpen(false);
          }}
          role="presentation"
        >
          <div
            className="chat-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="chat-modal-title"
          >
            {userId && (
              <aside className="chat-session-sidebar" aria-label="대화 이력">
                <div className="session-sidebar-header">
                  <div className="session-sidebar-tabs" role="tablist">
                    <button
                      role="tab"
                      aria-selected={sidebarTab === 'sessions'}
                      className={`sidebar-tab-btn${sidebarTab === 'sessions' ? ' active' : ''}`}
                      onClick={() => {
                        setSidebarTab('sessions');
                        fetchSessions();
                      }}
                    >
                      대화 목록
                    </button>
                    <button
                      role="tab"
                      aria-selected={sidebarTab === 'bookmarks'}
                      className={`sidebar-tab-btn${sidebarTab === 'bookmarks' ? ' active' : ''}`}
                      onClick={() => {
                        setSidebarTab('bookmarks');
                        fetchBookmarks();
                      }}
                    >
                      보관함
                    </button>
                  </div>
                  <button
                    className="btn-new-chat"
                    onClick={handleNewChat}
                    disabled={isStreaming}
                    title="새 대화 시작"
                    aria-label="새 대화 시작"
                  >
                    +
                  </button>
                </div>

                {/* 검색 폼 */}
                <form onSubmit={handleSearchSubmit} className="session-search-form">
                  <input
                    type="text"
                    value={sessionSearchQuery}
                    onChange={(e) => setSessionSearchQuery(e.target.value)}
                    placeholder={sidebarTab === 'sessions' ? '대화 검색...' : '보관 검색...'}
                    className="session-search-input"
                  />
                  <button
                    type="submit"
                    className="session-search-btn"
                    aria-label="검색 실행"
                  >
                    🔍
                  </button>
                  {sessionSearchQuery && (
                    <button
                      type="button"
                      className="session-search-clear"
                      onClick={() => {
                        setSessionSearchQuery('');
                        if (sidebarTab === 'sessions') fetchSessions('');
                        else fetchBookmarks('');
                      }}
                      aria-label="검색어 초기화"
                    >
                      ✕
                    </button>
                  )}
                </form>

                {bookmarkSuccessMsg && (
                  <div className="session-toast-msg">{bookmarkSuccessMsg}</div>
                )}

                {sidebarTab === 'sessions' ? (
                  loadingSessions ? (
                    <div className="session-loading">로딩 중...</div>
                  ) : sessions.length === 0 ? (
                    <div className="session-empty">
                      {sessionSearchQuery ? '검색 결과가 없습니다' : '저장된 대화가 없습니다'}
                    </div>
                  ) : (
                    <ul className="session-list">
                      {sessions.map((s) => (
                        <li
                          key={s.sessionId}
                          className={`session-item${sessionId === s.sessionId ? ' active' : ''}${isStreaming ? ' disabled' : ''}`}
                          onClick={() => {
                            if (isStreaming || editingSessionId === s.sessionId) return;
                            handleLoadSession(s.sessionId);
                          }}
                        >
                          {editingSessionId === s.sessionId ? (
                            <form
                              className="session-rename-form"
                              onSubmit={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                handleSaveRenameSession(s.sessionId, e);
                              }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="text"
                                className="session-rename-input"
                                aria-label="세션 제목 수정"
                                value={editingTitle}
                                onChange={(e) => setEditingTitle(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    e.stopPropagation();
                                    handleCancelRenameSession(e);
                                  }
                                }}
                                autoFocus
                              />
                              <div className="session-rename-actions">
                                <button
                                  type="submit"
                                  className="btn-confirm-rename"
                                  aria-label="제목 저장"
                                  title="저장"
                                >
                                  ✓
                                </button>
                                <button
                                  type="button"
                                  className="btn-cancel-rename"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleCancelRenameSession(e);
                                  }}
                                  aria-label="제목 수정 취소"
                                  title="취소"
                                >
                                  ✕
                                </button>
                              </div>
                            </form>
                          ) : (
                            <>
                              <div className="session-item-content">
                                <span className="session-item-title">{s.title}</span>
                                {s.snippet && (
                                  <span className="session-item-snippet">{s.snippet}</span>
                                )}
                              </div>
                              <div className="session-item-actions">
                                <button
                                  type="button"
                                  className={`btn-bookmark-session${s.isBookmarked ? ' bookmarked' : ''}`}
                                  onClick={(e) => handleToggleSessionBookmark(s.sessionId, Boolean(s.isBookmarked), e)}
                                  aria-label={s.isBookmarked ? `${s.title} 보관 해제` : `${s.title} 보관`}
                                  title={s.isBookmarked ? '보관 해제' : '세션 보관'}
                                >
                                  {s.isBookmarked ? '★' : '☆'}
                                </button>
                                <button
                                  type="button"
                                  className="btn-rename-session"
                                  disabled={isStreaming}
                                  onClick={(e) => handleStartRenameSession(s, e)}
                                  aria-label={s.title ? `${s.title} 제목 수정` : '세션 제목 수정'}
                                  title="제목 수정"
                                >
                                  ✎
                                </button>
                                <button
                                  type="button"
                                  className="btn-delete-session"
                                  disabled={isStreaming}
                                  onClick={(e) => handleDeleteSessionClick(s, e)}
                                  aria-label={s.title ? `${s.title} 삭제` : '세션 삭제'}
                                  title="삭제"
                                >
                                  ✕
                                </button>
                              </div>
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  )
                ) : (
                  loadingBookmarks ? (
                    <div className="session-loading">로딩 중...</div>
                  ) : bookmarks.length === 0 ? (
                    <div className="session-empty">
                      {sessionSearchQuery ? '검색된 보관 항목이 없습니다' : '보관된 항목이 없습니다'}
                    </div>
                  ) : (
                    <ul className="session-list">
                      {bookmarks.map((b) => (
                        <li
                          key={b.id}
                          className={`session-item bookmark-item${sessionId === b.sessionId ? ' active' : ''}${isStreaming ? ' disabled' : ''}`}
                          onClick={() => {
                            if (isStreaming) return;
                            handleLoadSession(b.sessionId, b.turnIndex, true);
                          }}
                        >
                          <div className="session-item-content">
                            <span
                              className={`bookmark-type-badge ${
                                typeof b.turnIndex === 'number' ? 'badge-answer-bookmark' : 'badge-session-bookmark'
                              }`}
                            >
                              {typeof b.turnIndex === 'number' ? '답변 보관' : '대화 전체'}
                            </span>
                            {b.title && <span className="session-item-title">{b.title}</span>}
                            {b.content && (
                              <span className="session-item-snippet">{b.content}</span>
                            )}
                            {b.note && (
                              <span className="session-item-note" title={b.note}>
                                {b.note}
                              </span>
                            )}
                          </div>
                          <div className="session-item-actions">
                            <button
                              className="btn-delete-session"
                              disabled={isStreaming}
                              onClick={(e) => handleDeleteBookmarkClick(b, e)}
                              aria-label="보관 항목 삭제"
                              title="보관 삭제"
                            >
                              ✕
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )
                )}
              </aside>
            )}

            <div className="chat-modal-main">
              <div className="chat-modal-header">
                <div className="chat-modal-title-row">
                  <span className="chat-modal-icon" aria-hidden="true">🤖</span>
                  {sessionId && editingSessionId === sessionId ? (
                    <form
                      className="header-rename-form session-rename-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleSaveRenameSession(sessionId, e);
                      }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="text"
                        className="header-rename-input session-rename-input"
                        aria-label="헤더 세션 제목 수정"
                        value={editingTitle}
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.stopPropagation();
                            handleCancelRenameSession(e);
                          }
                        }}
                        autoFocus
                      />
                      <div className="session-rename-actions">
                        <button
                          type="submit"
                          className="btn-confirm-rename"
                          aria-label="제목 저장"
                          title="저장"
                        >
                          ✓
                        </button>
                        <button
                          type="button"
                          className="btn-cancel-rename"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleCancelRenameSession(e);
                          }}
                          aria-label="제목 수정 취소"
                          title="취소"
                        >
                          ✕
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <h3 id="chat-modal-title">{currentSessionTitle || '문서 기반 AI Q&A'}</h3>
                      {sessionId && (
                        <>
                          <button
                            type="button"
                            className="btn-rename-session-header"
                            disabled={isStreaming}
                            onClick={(e) => handleStartRenameSession({ sessionId, title: currentSessionTitle }, e)}
                            aria-label="세션 제목 수정"
                            title="세션 제목 수정"
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            className={`btn-session-bookmark-header${isCurrentSessionBookmarked ? ' bookmarked' : ''}`}
                            onClick={(e) => handleToggleSessionBookmark(sessionId, isCurrentSessionBookmarked, e)}
                            aria-label={
                              isCurrentSessionBookmarked
                                ? (currentSessionTitle ? `${currentSessionTitle} 보관 해제` : '세션 보관 해제')
                                : (currentSessionTitle ? `${currentSessionTitle} 보관` : '세션 보관')
                            }
                            title={isCurrentSessionBookmarked ? '보관 해제' : '세션 보관'}
                          >
                            {isCurrentSessionBookmarked ? '★' : '☆'}
                          </button>
                        </>
                      )}
                    </>
                  )}
                </div>
                <button
                  onClick={() => setIsChatOpen(false)}
                  className="btn-close-chat"
                  aria-label="채팅 닫기"
                >
                  ✕
                </button>
              </div>

              <div className="chat-modal-messages">
                {chatLog.length === 0 && !isStreaming && (
                  <div className="chat-welcome">
                    질문을 입력하면 등록된 지식베이스 문서를 바탕으로 AI가 답변합니다.
                  </div>
                )}
                {chatLog.map((msg, idx) => {
                  const turnIndex = getSessionTurnIndex(chatLog, idx);
                  const isAi = msg.sender === 'ai';
                  const isNoSources = !msg.sources || msg.sources.length === 0;
                  const isUngrounded = isAi && isNoSources;
                  const isLowConfidence =
                    isAi &&
                    !isNoSources &&
                    msg.confidence !== undefined &&
                    msg.confidence < 0.6;
                  const displayMissing = getSanitizedMissing(msg.missing);
                  const hasMissing = isAi && !isUngrounded && displayMissing.length > 0;
                  const currentFeedback = feedbackByTurn[turnIndex];
                  const hasNegativeFeedback =
                    isAi &&
                    !msg.isError &&
                    !msg.isCancelled &&
                    currentFeedback?.accuracy !== undefined &&
                    currentFeedback.accuracy !== null &&
                    currentFeedback.accuracy <= 2;
                  const isGroundedVerified =
                    isAi &&
                    !isNoSources &&
                    !isUngrounded &&
                    !hasMissing &&
                    !msg.isCancelled &&
                    !msg.isError &&
                    !msg.isBudgetExhausted &&
                    !hasNegativeFeedback &&
                    msg.confidence !== undefined &&
                    msg.confidence >= 0.8;
                  const feedbackReasons = currentFeedback?.comment
                    ? parseReasonsFromComment(currentFeedback.comment)
                    : [];
                  const previousUserQuestion = chatLog
                    .slice(0, idx)
                    .reverse()
                    .find((m) => m.sender === 'user')?.text;

                  return (
                    <div
                      key={idx}
                      className={`chat-message ${msg.sender}${msg.isError ? ' error' : ''}${msg.isCancelled ? ' cancelled' : ''}`}
                      data-turn-index={turnIndex}
                    >
                      <div
                        className={`message-bubble${hasMissing ? ' has-missing' : ''}${isLowConfidence ? ' has-low-confidence' : ''}${isUngrounded ? ' has-ungrounded' : ''}${msg.isBudgetExhausted ? ' has-budget-exhausted' : ''}${isGroundedVerified ? ' is-grounded-verified' : ''}${hasNegativeFeedback ? ' has-negative-feedback' : ''}${turnIndex === highlightedTurnIndex ? ' highlighted-turn' : ''}`}
                        data-turn-index={turnIndex}
                      >
                        {msg.sender === 'ai' && msg.rewrittenQuery && msg.rewrittenQuery !== previousUserQuestion && (
                          <div className="rewritten-query-badge" data-testid="rewritten-query-badge">
                            문맥 반영 검색: &quot;{msg.rewrittenQuery}&quot;
                          </div>
                        )}
                        {hasMissing && (
                          <div className="missing-warning-badge" data-testid="missing-warning-badge">
                            추가 확인 필요
                          </div>
                        )}
                        {isLowConfidence && (
                          <div className="low-confidence-badge" data-testid="low-confidence-badge">
                            [답변 신뢰도 낮음]
                          </div>
                        )}
                        {msg.isBudgetExhausted && (
                          <div className="budget-exhausted-badge" data-testid="budget-exhausted-badge">
                            [답변 검증 미완료 (예산 소진)]
                          </div>
                        )}
                        {isGroundedVerified && (
                          <div className="grounded-verified-badge" data-testid="grounded-verified-badge">
                            ✓ 지식베이스 근거 검증 완료
                          </div>
                        )}
                        {hasNegativeFeedback && (
                          <div className="negative-feedback-badge" data-testid="negative-feedback-badge">
                            [사용자 평가: 부정확]
                          </div>
                        )}
                        {msg.sender === 'ai' ? (
                        msg.isCancelled ? (
                          <div className="cancelled-message-content">
                            <div className="cancelled-banner">
                              <span className="cancelled-badge" data-testid="cancelled-badge">
                                [생성 중단됨]
                              </span>
                            </div>
                            {msg.text && (
                              <ReactMarkdown
                                remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                              >
                                {msg.text}
                              </ReactMarkdown>
                            )}
                            <div className="message-actions cancelled-actions">
                              <button
                                type="button"
                                className="btn-retry-question"
                                onClick={() => {
                                  const relatedQuestion =
                                    chatLog
                                      .slice(0, idx)
                                      .reverse()
                                      .find((m) => m.sender === 'user')?.text ||
                                    lastCancelledQuestionRef.current ||
                                    '';
                                  handleRetryQuestion(relatedQuestion);
                                }}
                                disabled={isStreaming}
                              >
                                다시 질문
                              </button>
                              <button
                                type="button"
                                className="btn-restore-question"
                                onClick={() => {
                                  const relatedQuestion =
                                    chatLog
                                      .slice(0, idx)
                                      .reverse()
                                      .find((m) => m.sender === 'user')?.text ||
                                    lastCancelledQuestionRef.current ||
                                    '';
                                  handleRestoreQuestion(relatedQuestion);
                                }}
                                disabled={isStreaming}
                              >
                                질문 복원
                              </button>
                            </div>
                          </div>
                        ) : msg.isError ? (
                          <div className="error-message-content">
                            {msg.text && (
                              <ReactMarkdown
                                remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                              >
                                {msg.text}
                              </ReactMarkdown>
                            )}
                            <div className="error-banner" role="alert">
                              <span className="error-icon" aria-hidden="true">
                                ⚠
                              </span>
                              <span className="error-text">
                                {msg.errorMessage || '답변 수신 도중 에러가 발생했습니다.'}
                              </span>
                            </div>
                            <div className="message-actions error-actions">
                              <button
                                type="button"
                                className="btn-retry-answer"
                                onClick={() => {
                                  const relatedQuestion =
                                    chatLog
                                      .slice(0, idx)
                                      .reverse()
                                      .find((m) => m.sender === 'user')?.text ||
                                    lastFailedQuestionRef.current ||
                                    '';
                                  handleRetryQuestion(relatedQuestion, idx);
                                }}
                                disabled={isStreaming}
                              >
                                다시 시도
                              </button>
                              <button
                                type="button"
                                className="btn-restore-question"
                                onClick={() => {
                                  const relatedQuestion =
                                    chatLog
                                      .slice(0, idx)
                                      .reverse()
                                      .find((m) => m.sender === 'user')?.text ||
                                    lastFailedQuestionRef.current ||
                                    '';
                                  handleRestoreQuestion(relatedQuestion);
                                }}
                              >
                                질문 복원
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                          {msg.isBudgetExhausted && (
                            <div className="budget-exhausted-warning" data-testid="budget-exhausted-warning">
                              <div className="budget-exhausted-warning-content">
                                <span className="budget-exhausted-warning-icon" aria-hidden="true">
                                  ⚠
                                </span>
                                <span className="budget-exhausted-warning-text">
                                  답변 검증 예산(시간/토큰)이 소진되어 근거 일치성 검증이 완료되지 못했습니다.
                                </span>
                              </div>
                              <div className="budget-exhausted-warning-actions">
                                <button
                                  type="button"
                                  className="btn-refine-budget-question"
                                  data-testid="btn-refine-budget-question"
                                  onClick={() => {
                                    const relatedQuestion =
                                      chatLog
                                        .slice(0, idx)
                                        .reverse()
                                        .find((m) => m.sender === 'user')?.text || '';
                                    handleRefineQuestion(relatedQuestion);
                                  }}
                                  disabled={isStreaming}
                                >
                                  질문 구체화
                                </button>
                              </div>
                            </div>
                          )}
                          {hasNegativeFeedback && (
                            <div className="negative-feedback-warning" data-testid="negative-feedback-warning">
                              <div className="negative-feedback-warning-content">
                                <span className="negative-feedback-warning-icon" aria-hidden="true">
                                  ⚠
                                </span>
                                <span className="negative-feedback-warning-text">
                                  {feedbackReasons.length > 0
                                    ? `사용자가 부정확한 답변으로 평가했습니다. (사유: ${feedbackReasons.join(', ')})`
                                    : '사용자가 부정확한 답변으로 평가한 내용입니다. 답변 내용을 확인하고 질문을 보완해 보세요.'}
                                </span>
                              </div>
                              <div className="negative-feedback-warning-actions">
                                <button
                                  type="button"
                                  className="btn-refine-negative-question"
                                  data-testid="btn-refine-negative-question"
                                  onClick={() => handleRefineFeedbackQuestion(idx, turnIndex)}
                                  disabled={isStreaming}
                                >
                                  질문 보완
                                </button>
                              </div>
                            </div>
                          )}
                          {isUngrounded ? (
                            <div className="ungrounded-warning" data-testid="ungrounded-warning">
                              <div className="ungrounded-warning-content">
                                <span className="ungrounded-warning-icon" aria-hidden="true">
                                  ⚠
                                </span>
                                <span className="ungrounded-warning-text">
                                  근거 문서 미발견 (모델 일반 지식 기반 답변)
                                </span>
                              </div>
                              <div className="ungrounded-warning-actions">
                                <button
                                  type="button"
                                  className="btn-refine-question"
                                  data-testid="btn-refine-question"
                                  onClick={() => {
                                    const relatedQuestion =
                                      chatLog
                                        .slice(0, idx)
                                        .reverse()
                                        .find((m) => m.sender === 'user')?.text || '';
                                    handleRefineQuestion(relatedQuestion);
                                  }}
                                  disabled={isStreaming}
                                >
                                  질문 구체화
                                </button>
                                <button
                                  type="button"
                                  className="btn-warning-feedback"
                                  data-testid="btn-warning-feedback"
                                  onClick={() => handleOpenFeedbackFromWarning(turnIndex)}
                                  disabled={isStreaming}
                                >
                                  답변 평가
                                </button>
                              </div>
                            </div>
                          ) : isLowConfidence ? (
                            <div className="low-confidence-warning" data-testid="low-confidence-warning">
                              <div className="low-confidence-warning-content">
                                <span className="low-confidence-warning-icon" aria-hidden="true">
                                  ⚠
                                </span>
                                <span className="low-confidence-warning-text">
                                  지식베이스와의 관련도가 낮아 답변이 부정확할 수 있습니다. 질문을 더 구체적으로 작성해 보세요.
                                </span>
                              </div>
                              <div className="low-confidence-warning-actions">
                                <button
                                  type="button"
                                  className="btn-refine-question"
                                  data-testid="btn-refine-question"
                                  onClick={() => {
                                    const relatedQuestion =
                                      chatLog
                                        .slice(0, idx)
                                        .reverse()
                                        .find((m) => m.sender === 'user')?.text || '';
                                    handleRefineQuestion(relatedQuestion);
                                  }}
                                  disabled={isStreaming}
                                >
                                  질문 구체화
                                </button>
                                <button
                                  type="button"
                                  className="btn-warning-feedback"
                                  data-testid="btn-warning-feedback"
                                  onClick={() => handleOpenFeedbackFromWarning(turnIndex)}
                                  disabled={isStreaming}
                                >
                                  답변 평가
                                </button>
                              </div>
                            </div>
                          ) : null}
                          <ReactMarkdown
                            remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                            rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                          >
                            {msg.text}
                          </ReactMarkdown>
                          {((msg.iterations !== undefined && msg.iterations > 1) || msg.confidence !== undefined || (msg.refinedQueries && msg.refinedQueries.length > 0)) && (
                            <div className="message-meta-badges">
                              {msg.iterations !== undefined && msg.iterations > 1 && (
                                <div
                                  className="iteration-badge"
                                  data-testid="iteration-badge"
                                >
                                  [{msg.iterations}회 반복 검증]
                                </div>
                              )}
                              {msg.refinedQueries && msg.refinedQueries.length > 0 && (
                                <div className="refined-queries-badge" data-testid="refined-queries-badge">
                                  <span className="refined-queries-label">보완 검색어:</span>
                                  <div className="refined-queries-tags">
                                    {msg.refinedQueries.map((query, qIdx) => (
                                      <span key={qIdx} className="refined-query-tag" data-testid="refined-query-tag">
                                        "{query}"
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )}
                              {msg.confidence !== undefined && (() => {
                                const confLevel =
                                  msg.confidence >= 0.8
                                    ? 'confidence-high'
                                    : msg.confidence >= 0.6
                                      ? 'confidence-medium'
                                      : 'confidence-low';
                                return (
                                  <div
                                    className={`confidence-badge ${confLevel}`}
                                    data-testid="confidence-badge"
                                  >
                                    <span className="confidence-label">신뢰도:</span>
                                    <span className="confidence-value">{Math.round(msg.confidence * 100)}%</span>
                                  </div>
                                );
                              })()}
                            </div>
                          )}
                          {!isUngrounded && displayMissing.length > 0 && (
                            <div className="missing-info" data-testid="missing-info">
                              <span className="missing-label">확인하지 못한 항목:</span>
                              <ul className="missing-list">
                                {displayMissing.map((item, mIdx) => (
                                  <li key={mIdx} className="missing-item">
                                    <span className="missing-item-text">{item}</span>
                                    <button
                                      type="button"
                                      className="btn-ask-missing"
                                      onClick={() => handleAskMissingItem(item)}
                                      disabled={isStreaming}
                                      aria-label={`${item}에 대해 질문하기`}
                                    >
                                      질문하기
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {msg.sources && msg.sources.length > 0 && (
                            <div className="source-refs">
                              <span className="source-refs-label">참고 문서</span>
                              <ul className="source-refs-list">
                                {groupSourcesByDocument(msg.sources).map((group) => {
                                  const groupKey = `${idx}-${group.documentId}`;
                                  const isExpanded = !!expandedGroups[groupKey];
                                  return (
                                    <li key={group.documentId} className="source-ref-item-container">
                                      <button
                                        type="button"
                                        className={`source-ref-item${isExpanded ? ' expanded' : ''}`}
                                        onClick={() => toggleGroup(groupKey)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            toggleGroup(groupKey);
                                          }
                                        }}
                                        aria-expanded={isExpanded}
                                      >
                                        <span className="source-ref-name">{group.fileName}</span>
                                        <span className="source-ref-chunk">근거 {group.chunks.length}건</span>
                                        {typeof group.maxScore === 'number' && (
                                          <span className={`source-ref-score ${getScoreLevelClass(group.maxScore)}`.trim()}>
                                            최고 관련도 {Math.round(group.maxScore * 100)}%
                                          </span>
                                        )}
                                        <span className="source-ref-toggle-icon" aria-hidden="true">
                                          {isExpanded ? '▲' : '▼'}
                                        </span>
                                      </button>
                                      <button
                                        type="button"
                                        className="source-ref-view-btn"
                                        onClick={() => handleViewSourceFile(group.documentId, group.fileName, groupKey)}
                                        disabled={viewingFileKeys[groupKey]}
                                      >
                                        {viewingFileKeys[groupKey] ? '불러오는 중…' : '원문 보기'}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn-view-doc-chunks"
                                        onClick={() =>
                                          handleOpenChunks(
                                            {
                                              id: group.documentId,
                                              fileName: group.fileName,
                                            },
                                            null,
                                            group.chunks,
                                          )
                                        }
                                      >
                                        청크 목록
                                      </button>
                                      {isExpanded && (
                                        <ul className="source-group-chunks">
                                          {group.chunks.map((chunk) => (
                                            <li key={chunk.chunkIndex} className="source-chunk-item">
                                              <div className="source-chunk-meta">
                                                <span className="source-ref-chunk">
                                                  청크 #{chunk.chunkIndex + 1}
                                                </span>
                                                <button
                                                  type="button"
                                                  className="btn-view-chunk-detail"
                                                  onClick={() =>
                                                    handleOpenChunks(
                                                      {
                                                        id: group.documentId,
                                                        fileName: group.fileName,
                                                      },
                                                      chunk.chunkIndex,
                                                      group.chunks,
                                                    )
                                                  }
                                                >
                                                  전문 보기
                                                </button>
                                                {typeof chunk.score === 'number' && (
                                                  <span className={`source-ref-score ${getScoreLevelClass(chunk.score)}`.trim()}>
                                                    관련도 {Math.round(chunk.score * 100)}%
                                                  </span>
                                                )}
                                              </div>
                                              {chunk.snippet && (
                                                <div
                                                  className="source-ref-snippet"
                                                  data-testid={`source-snippet-${group.documentId}-${chunk.chunkIndex}`}
                                                >
                                                  {chunk.snippet}
                                                </div>
                                              )}
                                            </li>
                                          ))}
                                        </ul>
                                      )}
                                      {fileViewErrors[groupKey] && (
                                        <div className="source-ref-file-error" role="alert">
                                          {fileViewErrors[groupKey]}
                                        </div>
                                      )}
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          )}
                          <div className="message-actions">
                            {sessionId && (
                              <button
                                type="button"
                                className={`btn-bookmark-answer${bookmarksByTurn[turnIndex] ? ' bookmarked' : ''}`}
                                onClick={(e) => handleToggleAnswerBookmark(turnIndex, msg.text || '', e)}
                                aria-label={bookmarksByTurn[turnIndex] ? '답변 보관 해제' : '답변 보관'}
                                title={bookmarksByTurn[turnIndex] ? '보관 해제' : '답변 보관'}
                              >
                                {bookmarksByTurn[turnIndex] ? '★ 보관됨' : '★ 보관'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-copy-answer"
                              onClick={() => handleCopyAnswer(msg.text, idx)}
                              aria-label="답변 복사"
                            >
                              {copiedIndex === idx ? '복사됨' : '복사'}
                            </button>
                          </div>
                          {sessionId && (
                            <AnswerFeedback
                              key={`${sessionId}-${turnIndex}`}
                              existing={feedbackByTurn[turnIndex]}
                              onSubmit={(input) => handleSubmitFeedback(turnIndex, input)}
                              onDelete={() => handleDeleteFeedback(turnIndex)}
                              onClose={() => handleCloseFeedback(turnIndex)}
                              forceOpen={Boolean(activeFeedbackTurns[turnIndex])}
                            />
                          )}
                          {sessionId &&
                            feedbackByTurn[turnIndex]?.accuracy != null &&
                            feedbackByTurn[turnIndex].accuracy <= 2 && (
                              <button
                                type="button"
                                className="btn-feedback-refine"
                                data-testid="btn-feedback-refine"
                                aria-label="불만족 사유를 반영하여 질문 다시 작성"
                                onClick={() => handleRefineFeedbackQuestion(idx, turnIndex)}
                                disabled={isStreaming}
                              >
                                질문 보완하여 다시 질문
                              </button>
                            )}
                        </>
                      )) : (
                        msg.text
                      )}
                    </div>
                  </div>
                );
              })}
                {isStreaming && (
                  <div className="chat-message ai">
                    <div className="message-bubble streaming">
                      {currentProgress && (
                        <div className="agent-progress-indicator" data-testid="agent-progress">
                          <span className="progress-spinner" aria-hidden="true"></span>
                          <span className="progress-iteration">
                            [반복 {currentProgress.iteration}회차]
                          </span>
                          <span className="progress-phase">
                            {PHASE_LABELS[currentProgress.phase] || currentProgress.phase}
                          </span>
                          {(currentProgress.rewrittenQuery || currentProgress.nextQuery) && (() => {
                            const queryText = currentProgress.rewrittenQuery || currentProgress.nextQuery;
                            const isContextRewritten =
                              Boolean(currentProgress.rewrittenQuery) ||
                              (currentProgress.iteration === 1 && currentProgress.phase === 'searching');
                            return (
                              <span className="progress-next-query" data-testid="progress-next-query">
                                [{isContextRewritten ? '문맥 반영 검색' : '보완 검색'}: "{queryText}"]
                              </span>
                            );
                          })()}
                        </div>
                      )}
                      {streamingAnswer ? (
                        <>
                          <ReactMarkdown
                            remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                            rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                          >
                            {streamingAnswer}
                          </ReactMarkdown>
                          <span className="cursor">|</span>
                        </>
                      ) : (
                        !currentProgress && <span className="cursor">|</span>
                      )}
                      {currentSources.length > 0 && (
                        <div className="source-refs">
                          <span className="source-refs-label">참고 문서</span>
                          <ul className="source-refs-list">
                            {groupSourcesByDocument(currentSources).map((group) => {
                              const groupKey = `streaming-${group.documentId}`;
                              const isExpanded = !!expandedGroups[groupKey];
                              return (
                                <li key={group.documentId} className="source-ref-item-container">
                                  <button
                                    type="button"
                                    className={`source-ref-item${isExpanded ? ' expanded' : ''}`}
                                    onClick={() => toggleGroup(groupKey)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        toggleGroup(groupKey);
                                      }
                                    }}
                                    aria-expanded={isExpanded}
                                  >
                                    <span className="source-ref-name">{group.fileName}</span>
                                    <span className="source-ref-chunk">근거 {group.chunks.length}건</span>
                                    {typeof group.maxScore === 'number' && (
                                      <span className={`source-ref-score ${getScoreLevelClass(group.maxScore)}`.trim()}>
                                        최고 관련도 {Math.round(group.maxScore * 100)}%
                                      </span>
                                    )}
                                    <span className="source-ref-toggle-icon" aria-hidden="true">
                                      {isExpanded ? '▲' : '▼'}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="source-ref-view-btn"
                                    onClick={() => handleViewSourceFile(group.documentId, group.fileName, groupKey)}
                                    disabled={viewingFileKeys[groupKey]}
                                  >
                                    {viewingFileKeys[groupKey] ? '불러오는 중…' : '원문 보기'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-view-doc-chunks"
                                    onClick={() =>
                                      handleOpenChunks(
                                        {
                                          id: group.documentId,
                                          fileName: group.fileName,
                                        },
                                        null,
                                        group.chunks,
                                      )
                                    }
                                  >
                                    청크 목록
                                  </button>
                                  {isExpanded && (
                                    <ul className="source-group-chunks">
                                      {group.chunks.map((chunk) => (
                                        <li key={chunk.chunkIndex} className="source-chunk-item">
                                          <div className="source-chunk-meta">
                                            <span className="source-ref-chunk">
                                              청크 #{chunk.chunkIndex + 1}
                                            </span>
                                            <button
                                              type="button"
                                              className="btn-view-chunk-detail"
                                              onClick={() =>
                                                handleOpenChunks(
                                                  {
                                                    id: group.documentId,
                                                    fileName: group.fileName,
                                                  },
                                                  chunk.chunkIndex,
                                                  group.chunks,
                                                )
                                              }
                                            >
                                              전문 보기
                                            </button>
                                            {typeof chunk.score === 'number' && (
                                              <span className={`source-ref-score ${getScoreLevelClass(chunk.score)}`.trim()}>
                                                관련도 {Math.round(chunk.score * 100)}%
                                              </span>
                                            )}
                                          </div>
                                          {chunk.snippet && (
                                            <div
                                              className="source-ref-snippet"
                                              data-testid={`source-snippet-${group.documentId}-${chunk.chunkIndex}`}
                                            >
                                              {chunk.snippet}
                                            </div>
                                          )}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {fileViewErrors[groupKey] && (
                                    <div className="source-ref-file-error" role="alert">
                                      {fileViewErrors[groupKey]}
                                    </div>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* 테스트 검증용 답변 컨테이너 */}
              <div data-testid="chat-answer-content" style={{ display: 'none' }}>
                {chatLog
                  .filter((msg) => msg.sender === 'ai')
                  .map((msg) => msg.text)
                  .join('') + streamingAnswer}
              </div>

              <form onSubmit={handleSendQuestion} className="chat-modal-input-form">
                <input
                  ref={chatInputRef}
                  type="text"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="지식베이스에 대해 질문을 입력하세요..."
                  disabled={isStreaming}
                  className="chat-input"
                />
                {isStreaming ? (
                  <button
                    type="button"
                    onClick={handleCancelStreaming}
                    className="chat-cancel-btn"
                  >
                    중단
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!question.trim()}
                    className="chat-send-btn"
                  >
                    전송
                  </button>
                )}
              </form>
            </div>
          </div>
        </div>
      )}

      {/* 내 시스템 프롬프트 설정 모달 */}
      <PromptSettingsModal
        isOpen={isPromptSettingsOpen}
        onClose={() => setIsPromptSettingsOpen(false)}
      />

      {/* 문서 삭제 확인 모달 */}
      {deletingDoc && (
        <div
          className="chat-modal-overlay"
          data-testid="delete-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleCancelDelete();
          }}
          role="presentation"
        >
          <div
            className="delete-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-confirm-title"
          >
            <h3 id="delete-confirm-title" className="delete-confirm-title">
              문서 삭제 확인
            </h3>
            <p className="delete-confirm-message">
              {deletingDoc.fileName
                ? `"${deletingDoc.fileName}" 문서를 삭제하시겠습니까?`
                : '선택한 문서를 삭제하시겠습니까?'}
            </p>
            <p className="delete-confirm-warning">
              삭제된 문서는 복구할 수 없으며 지식베이스에서 영구히 제거됩니다.
            </p>
            <div className="delete-confirm-actions">
              <button
                type="button"
                className="btn-cancel-delete"
                onClick={handleCancelDelete}
                disabled={isDeleting}
              >
                취소
              </button>
              <button
                type="button"
                className="btn-confirm-delete"
                onClick={confirmDeleteDocument}
                disabled={isDeleting}
              >
                {isDeleting ? '삭제 중...' : '삭제'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 세션 삭제 확인 모달 (SPEC-058) */}
      {deletingSession && (
        <div
          className="chat-modal-overlay"
          data-testid="session-delete-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isDeletingSession) handleCancelDeleteSession();
          }}
          role="presentation"
        >
          <div
            className="delete-confirm-modal session-delete-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="session-delete-confirm-title"
          >
            <h3 id="session-delete-confirm-title" className="delete-confirm-title">
              대화 삭제 확인
            </h3>
            <p className="delete-confirm-message">
              {deletingSession.title
                ? `"${deletingSession.title}" 대화를 삭제하시겠습니까?`
                : '선택한 대화를 삭제하시겠습니까?'}
            </p>
            <p className="delete-confirm-warning">
              삭제된 대화는 복구할 수 없으며 대화 기록에서 영구히 제거됩니다.
            </p>
            <div className="delete-confirm-actions">
              <button
                type="button"
                className="btn-cancel-delete"
                onClick={handleCancelDeleteSession}
                disabled={isDeletingSession}
              >
                취소
              </button>
              <button
                type="button"
                className="btn-confirm-delete"
                onClick={handleConfirmDeleteSession}
                disabled={isDeletingSession}
              >
                {isDeletingSession ? '삭제 중...' : '삭제'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 보관 항목 삭제 확인 모달 (SPEC-102) */}
      {deletingBookmark && (
        <div
          className="chat-modal-overlay modal-overlay"
          data-testid="bookmark-delete-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isDeletingBookmark) handleCancelDeleteBookmark();
          }}
          role="presentation"
        >
          <div
            className="delete-confirm-modal bookmark-delete-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="bookmark-delete-confirm-title"
          >
            <h3 id="bookmark-delete-confirm-title" className="delete-confirm-title">
              보관 항목 삭제
            </h3>
            <p className="delete-confirm-message">
              {(() => {
                const raw = deletingBookmark.title || deletingBookmark.content || '선택한 보관 항목';
                return raw.length > 100 ? `${raw.slice(0, 100)}...` : raw;
              })()}
            </p>
            <p className="delete-confirm-warning">
              이 보관 항목을 삭제하시겠습니까? 삭제 후에는 복구할 수 없습니다.
            </p>
            <div className="delete-confirm-actions">
              <button
                type="button"
                className="btn-cancel-delete"
                onClick={handleCancelDeleteBookmark}
                disabled={isDeletingBookmark}
              >
                취소
              </button>
              <button
                type="button"
                className="btn-confirm-delete"
                onClick={handleConfirmDeleteBookmark}
                disabled={isDeletingBookmark}
              >
                {isDeletingBookmark ? '삭제 중...' : '삭제'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 청크 열람 모달 (SPEC-083) */}
      {viewingChunksDoc && (
        <div
          className="chunks-modal-overlay chat-modal-overlay"
          data-testid="chunks-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleCloseChunksModal();
          }}
          role="presentation"
        >
          <div
            className="chunks-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="chunks-modal-title"
          >
            <div className="chunks-modal-header">
              <div className="chunks-modal-title-row">
                <h3 id="chunks-modal-title" className="chunks-modal-title">
                  "{viewingChunksDoc.fileName}" 청크 목록
                </h3>
                <span className="chunks-modal-count">
                  총 {chunks.length > 0 ? chunks.length : (viewingChunksDoc.chunkCount ?? 0)}개
                </span>
              </div>
              <button
                type="button"
                onClick={handleCloseChunksModal}
                className="btn-close-chunks"
                aria-label="청크 모달 닫기"
              >
                ✕
              </button>
            </div>

            <div className="chunks-modal-body">
              {isLoadingChunks && (
                <div className="chunks-modal-loading">청크 목록을 불러오는 중...</div>
              )}
              {!isLoadingChunks && chunksError && (
                <div className="chunks-modal-error">{chunksError}</div>
              )}
              {!isLoadingChunks && !chunksError && chunks.length === 0 && (
                <div className="chunks-modal-empty">색인된 청크가 없습니다.</div>
              )}
              {!isLoadingChunks && !chunksError && chunks.length > 0 && (
                <div className="chunk-list">
                  {chunks.map((chunk) => {
                    const isCited = modalCitedChunks[chunk.chunkIndex] !== undefined;
                    const citedScore =
                      isCited && modalCitedChunks[chunk.chunkIndex] >= 0
                        ? modalCitedChunks[chunk.chunkIndex]
                        : undefined;

                    return (
                      <div
                        key={chunk.chunkIndex}
                        className={`chunk-item${chunk.chunkIndex === highlightedChunkIndex ? ' highlighted-chunk' : ''}${isCited ? ' cited-chunk' : ''}`}
                        data-chunk-index={chunk.chunkIndex}
                      >
                        <div className="chunk-item-header">
                          <span className="chunk-badge">청크 #{chunk.chunkIndex + 1}</span>
                          {isCited && (
                            <span className="cited-chunk-badge" data-testid="cited-chunk-badge">
                              답변 근거 인용
                            </span>
                          )}
                          {typeof citedScore === 'number' && (
                            <span className={`source-ref-score ${getScoreLevelClass(citedScore)}`.trim()}>
                              관련도 {Math.round(citedScore * 100)}%
                            </span>
                          )}
                        </div>
                        <pre className="chunk-text">{chunk.text}</pre>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="chunks-modal-footer">
              <button
                type="button"
                onClick={handleCloseChunksModal}
                className="btn-close-chunks-footer"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 답변 보관 메모 모달 (SPEC-090) */}
      {bookmarkModalTarget && (
        <div
          className="modal-overlay chat-modal-overlay"
          data-testid="bookmark-note-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isSavingBookmark) handleCloseBookmarkModal();
          }}
          role="presentation"
        >
          <div
            className="bookmark-note-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="bookmark-modal-title"
          >
            <div className="modal-header bookmark-modal-header">
              <div className="bookmark-modal-title-row">
                <h3 id="bookmark-modal-title" className="bookmark-modal-title">
                  답변 보관
                </h3>
              </div>
              <button
                type="button"
                onClick={handleCloseBookmarkModal}
                disabled={isSavingBookmark}
                className="btn-close-bookmark-modal"
                aria-label="보관 모달 닫기"
              >
                ✕
              </button>
            </div>

            <div className="modal-body bookmark-modal-body">
              <div className="bookmark-preview-snippet" data-testid="bookmark-preview-snippet">
                {(bookmarkModalTarget.text || '').length > 150
                  ? `${(bookmarkModalTarget.text || '').slice(0, 150)}...`
                  : bookmarkModalTarget.text || ''}
              </div>
              <div className="bookmark-note-field">
                <label htmlFor="bookmark-note-input" className="bookmark-note-label">
                  메모
                </label>
                <textarea
                  id="bookmark-note-input"
                  className="bookmark-note-textarea"
                  value={bookmarkNote}
                  onChange={handleBookmarkNoteChange}
                  placeholder="보관 사유나 참고 메모를 입력하세요 (선택 사항)"
                  maxLength={200}
                  rows={4}
                  disabled={isSavingBookmark}
                />
                <div className="bookmark-char-count" data-testid="bookmark-char-count">
                  {bookmarkNote.length} / 200자
                </div>
              </div>
            </div>

            <div className="modal-footer bookmark-modal-footer">
              <button
                type="button"
                onClick={handleCloseBookmarkModal}
                disabled={isSavingBookmark}
                className="btn-cancel-bookmark"
              >
                취소
              </button>
              <button
                type="button"
                onClick={handleConfirmBookmarkAnswer}
                disabled={isSavingBookmark}
                className="btn-confirm-bookmark"
              >
                {isSavingBookmark ? '저장 중...' : '보관하기'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
export default AiService;

